import { Parser } from 'n3';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openNative } from './native.mjs';
import { encodeTerm, XSD } from './terms.mjs';
import { typedTableSpecs } from './typed-tables.mjs';

const SEARCH_MODES = ['keyword', 'prefix', 'fuzzy'];
const FILTER_KINDS = ['numeric', 'integer', 'date', 'boolean'];
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';

/** Expands prefixed names in a conversion config into full IRIs. */
export function expandConfig(config) {
  const expand = name => {
    if (name.startsWith('xsd:')) return XSD + name.slice(4);
    const [prefix, ...rest] = name.split(':');
    return config.prefixes?.[prefix] ? config.prefixes[prefix] + rest.join(':') : name;
  };
  const expandAll = (group, kinds) =>
    Object.fromEntries(kinds.map(kind => [kind, (group?.[kind] ?? []).map(expand)]));
  return {
    search: expandAll(config.search, SEARCH_MODES),
    filters: expandAll(config.filters, FILTER_KINDS),
    datatypeMappings: Object.fromEntries(
      Object.entries(config.datatypeMappings ?? {}).map(([from, to]) => [expand(from), expand(to)]),
    ),
  };
}

// Lookup is by md5 hash instead of UNIQUE(term): a string ART index costs ~3x the table itself. Rows are written
// ordered by h, so equality on h prunes via zonemaps; PRIMARY KEY(id) serves id -> term decoding.
const SCHEMA = `
  CREATE TABLE terms(id UINTEGER PRIMARY KEY, term VARCHAR NOT NULL, h UBIGINT NOT NULL,
    language VARCHAR, datatype VARCHAR);
  CREATE TEMP TABLE terms_raw(id UINTEGER, term VARCHAR);
  CREATE TABLE triples(s UINTEGER NOT NULL, p UINTEGER NOT NULL, o UINTEGER NOT NULL);
  CREATE TEMP TABLE term_meta(id UINTEGER, lexical VARCHAR, datatype VARCHAR, language VARCHAR);
  CREATE TABLE search_documents(id UINTEGER PRIMARY KEY, keyword VARCHAR, prefix VARCHAR, fuzzy VARCHAR);
  CREATE TABLE metadata(key VARCHAR PRIMARY KEY, value VARCHAR);`;

/** Assigns dictionary ids to terms while streaming them into the raw tables. */
class Dictionary {
  constructor() {
    this.ids = new Map();
    this.terms = new Map();
  }

  async open(connection) {
    this.raw = await connection.createAppender('terms_raw');
    this.meta = await connection.createAppender('term_meta');
  }

  idOf(term) {
    const key = encodeTerm(term);
    if (!this.ids.has(key)) this.add(key, term);
    return this.ids.get(key);
  }

  add(key, term) {
    const id = this.ids.size + 1;
    this.ids.set(key, id);
    this.terms.set(id, term);
    this.raw.appendUInteger(id);
    this.raw.appendVarchar(key);
    this.raw.endRow();
    this.meta.appendUInteger(id);
    this.meta.appendVarchar(term.value);
    this.meta.appendVarchar(term.datatype?.value ?? '');
    this.meta.appendVarchar(term.language ?? '');
    this.meta.endRow();
  }

  predicateIds(iris) {
    return iris.map(iri => this.ids.get(encodeTerm({ termType: 'NamedNode', value: iri }))).filter(Boolean);
  }

  close() {
    this.raw.closeSync();
    this.meta.closeSync();
  }
}

/** Streams the quads into `triples` (as a set) and returns the number of duplicates dropped. */
async function loadTriples(db, quads, dictionary) {
  const appender = await db.connection.createAppender('triples');
  const seen = new Set();
  let duplicates = 0;
  for (const q of quads) {
    if (q.graph.termType !== 'DefaultGraph') throw new Error('Only the default graph is supported');
    const row = [dictionary.idOf(q.subject), dictionary.idOf(q.predicate), dictionary.idOf(q.object)];
    const key = row.join(',');
    if (seen.has(key)) duplicates++;
    else {
      seen.add(key);
      row.forEach(n => appender.appendUInteger(n));
      appender.endRow();
    }
  }
  appender.closeSync();
  return duplicates;
}

async function sortTables(db) {
  await db.exec(
    `INSERT INTO terms
      SELECT r.id, r.term, md5_number_lower(r.term) AS h, m.language, m.datatype
      FROM terms_raw r JOIN term_meta m ON m.id=r.id ORDER BY h;
      DROP TABLE terms_raw;`,
  );
  await db.exec(
    'CREATE TABLE sorted_triples AS SELECT * FROM triples ORDER BY p,s,o; DROP TABLE triples; ALTER TABLE sorted_triples RENAME TO triples;',
  );
}

async function buildSearchDocuments(db, dictionary, search) {
  const ids = iris => dictionary.predicateIds(iris).join(',') || '0';
  const field = iris => `string_agg(m.lexical, ' ' ORDER BY t.p,t.o) FILTER(WHERE p IN (${ids(iris)}))`;
  const all = SEARCH_MODES.flatMap(mode => search[mode]);
  await db.exec(`INSERT INTO search_documents SELECT s,
    ${SEARCH_MODES.map(mode => field(search[mode])).join(',\n    ')}
    FROM triples t JOIN term_meta m ON m.id=t.o
    WHERE m.datatype<>'' AND p IN (${ids(all)}) GROUP BY s;`);
  // One FTS schema for all fields; per-mode eligibility stays in the manifest.
  await db.exec(
    "PRAGMA create_fts_index('search_documents','id','keyword','prefix','fuzzy',stemmer='none',stopwords='none');",
  );
}

/** Describes one predicate's typed table: its datatypes and whether every object made it in. */
async function describePredicate(db, spec, row) {
  const datatypes = await db.query(
    `SELECT DISTINCT m.datatype FROM ${spec.table} v JOIN term_meta m ON m.id=v.o WHERE v.p=?`,
    [row.p],
  );
  const total = await db.query('SELECT count(*) AS n FROM triples WHERE p=?', [row.p]);
  const totalObjects = Number(total[0].n);
  const count = Number(row.count);
  return {
    table: spec.table,
    sqlType: spec.type,
    datatypes: datatypes.map(r => r.datatype),
    count,
    totalObjects,
    complete: count === totalObjects,
  };
}

async function buildTypedTables(db, dictionary, expanded) {
  const ids = iris => dictionary.predicateIds(iris).join(',') || '0';
  const typedPredicates = {};
  for (const spec of typedTableSpecs(expanded)) {
    await db.exec(`CREATE TABLE ${spec.table}(s UINTEGER, p UINTEGER, o UINTEGER, value ${spec.type});
      INSERT INTO ${spec.table} SELECT t.s,t.p,t.o,${spec.value} FROM triples t JOIN term_meta m ON m.id=t.o
      WHERE p IN (${ids(spec.predicates)}) AND (${spec.valid}) AND ${spec.value} IS NOT NULL ORDER BY t.p,${spec.value},t.s;`);
    for (const row of await db.query(`SELECT p,count(*) AS count FROM ${spec.table} GROUP BY p`)) {
      const iri = dictionary.terms.get(row.p).value;
      if (typedPredicates[iri]) throw new Error(`Mixed native types for ${iri}`);
      typedPredicates[iri] = await describePredicate(db, spec, row);
    }
  }
  return typedPredicates;
}

/** Predicates whose objects are all xsd:string / rdf:langString literals: the compiler may ORDER BY their text. */
async function findStringPredicates(db, dictionary) {
  const rows = await db.query(`SELECT t.p FROM triples t JOIN term_meta m ON m.id=t.o GROUP BY t.p
    HAVING bool_and(m.datatype IN ('${XSD}string','${RDF_LANG_STRING}'))`);
  return rows.map(r => dictionary.terms.get(r.p).value).sort();
}

async function countRows(db, tables) {
  const counts = {};
  for (const table of tables)
    counts[table] = Number((await db.query(`SELECT count(*) AS n FROM ${table}`))[0].n);
  return counts;
}

async function prepareOutput(output) {
  await mkdir(dirname(resolve(output)), { recursive: true });
  await unlink(output).catch(e => {
    if (e.code !== 'ENOENT') throw e;
  });
}

async function writeDatabase(db, { quads, expanded, inputSha256 }) {
  const dictionary = new Dictionary();
  await dictionary.open(db.connection);
  const duplicateTriples = await loadTriples(db, quads, dictionary);
  dictionary.close();
  await sortTables(db);
  await buildSearchDocuments(db, dictionary, expanded.search);
  const typedPredicates = await buildTypedTables(db, dictionary, expanded);
  const tables = ['terms', 'triples', 'search_documents', ...typedTableSpecs(expanded).map(s => s.table)];
  const manifest = {
    schemaVersion: 3,
    config: expanded,
    typedPredicates,
    stringPredicates: await findStringPredicates(db, dictionary),
    counts: await countRows(db, tables),
    duplicateTriples,
    inputSha256,
    searchSemantics: {
      keyword: 'BM25 OR tokens; no stemming/stopwords',
      prefix: 'single normalized token prefix',
      fuzzy: 'single normalized token; Levenshtein distance <= 1',
    },
    nativeDuckdb: (await db.query('SELECT version() AS v'))[0].v,
  };
  await db.connection.run('INSERT INTO metadata VALUES (?,?)', ['manifest', JSON.stringify(manifest)]);
  return manifest;
}

/** Streams the input through the parser, so files larger than a JS string (~512 MB) convert too. */
function readQuads(input, format) {
  const hash = createHash('sha256');
  const stream = createReadStream(input);
  stream.on('data', chunk => hash.update(chunk));
  const quads = [];
  return new Promise((resolvePromise, reject) => {
    stream.on('error', reject);
    new Parser({ format, blankNodePrefix: '' }).parse(stream, (error, quad) => {
      if (error) reject(error);
      else if (quad) quads.push(quad);
      else resolvePromise({ quads, inputSha256: hash.digest('hex') });
    });
  });
}

/**
 * Converts an N-Triples/Turtle file into a static, read-only DuckDB database.
 * `config` selects the predicates that get search indexes and typed value tables (see config/bsbm.json).
 */
export async function convert({ input, output, config }) {
  const started = performance.now();
  const format = input.endsWith('.ttl') ? 'Turtle' : 'N-Triples';
  const { quads, inputSha256 } = await readQuads(input, format);
  await prepareOutput(output);
  const db = await openNative(output, false, {
    default_block_size: String(config.blockSize ?? 65536),
    storage_compatibility_version: config.storageVersion ?? 'latest',
  });
  try {
    await db.exec('INSTALL fts; LOAD fts; BEGIN;');
    await db.exec(SCHEMA);
    const manifest = await writeDatabase(db, { quads, expanded: expandConfig(config), inputSha256 });
    await db.exec('COMMIT; CHECKPOINT;');
    db.close();
    return {
      ...manifest,
      bytes: (await stat(output)).size,
      conversionMs: Math.round(performance.now() - started),
    };
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {});
    db.close();
    await unlink(output).catch(() => {});
    throw e;
  }
}
