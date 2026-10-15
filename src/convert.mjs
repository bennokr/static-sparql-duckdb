import { Parser } from 'n3';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openNative } from './native.mjs';
import { XSD } from './terms.mjs';
import { Dictionary } from './dictionary.mjs';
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

// Layout 'hash' (default): lookup by md5 hash, not UNIQUE(term) (a string ART index costs ~3x the table). Rows are
// ordered by h, so equality on h prunes via zonemaps; PRIMARY KEY(id) serves id -> term.
// Layout 'lexical': ids follow term order, so the terms of a result sit in neighbouring blocks and id ranges prune via
// zonemaps without an index (config.termIndex keeps PRIMARY KEY(id) for scattered lookups). Constants go through
// term_hash(h, id); a second triple copy is ordered by subject.
const schema = (layout, termIndex) => `
  CREATE TABLE terms(id UINTEGER ${layout === 'lexical' && !termIndex ? 'NOT NULL' : 'PRIMARY KEY'}, term VARCHAR NOT NULL,
    ${layout === 'lexical' ? '' : 'h UBIGINT NOT NULL,'} language VARCHAR, datatype VARCHAR);
  CREATE TEMP TABLE terms_raw(id UINTEGER, term VARCHAR);
  CREATE TABLE triples(s UINTEGER NOT NULL, p UINTEGER NOT NULL, o UINTEGER NOT NULL);
  CREATE TEMP TABLE term_meta(id UINTEGER, lexical VARCHAR, datatype VARCHAR, language VARCHAR);
  CREATE TABLE search_documents(id UINTEGER PRIMARY KEY, keyword VARCHAR, prefix VARCHAR, fuzzy VARCHAR);
  CREATE TABLE metadata(key VARCHAR PRIMARY KEY, value VARCHAR);`;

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

async function sortTables(db, layout) {
  if (layout === 'lexical') {
    await db.exec(
      `INSERT INTO terms SELECT r.id, r.term, m.language, m.datatype FROM terms_raw r JOIN term_meta m ON m.id=r.id ORDER BY r.id;
      DROP TABLE terms_raw;
      CREATE TABLE term_hash AS SELECT md5_number_lower(term) AS h, id FROM terms ORDER BY h;`,
    );
  } else {
    await db.exec(
      `INSERT INTO terms
        SELECT r.id, r.term, md5_number_lower(r.term) AS h, m.language, m.datatype
        FROM terms_raw r JOIN term_meta m ON m.id=r.id ORDER BY h;
        DROP TABLE terms_raw;`,
    );
  }
  await db.exec(
    'CREATE TABLE sorted_triples AS SELECT * FROM triples ORDER BY p,s,o; DROP TABLE triples; ALTER TABLE sorted_triples RENAME TO triples;',
  );
  if (layout === 'lexical')
    await db.exec('CREATE TABLE triples_spo AS SELECT * FROM triples ORDER BY s,p,o;');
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

async function writeDatabase(db, { quads, expanded, inputSha256, layout }) {
  const dictionary = new Dictionary();
  await dictionary.open(db.connection);
  if (layout === 'lexical') dictionary.presort(quads);
  const duplicateTriples = await loadTriples(db, quads, dictionary);
  dictionary.close();
  await sortTables(db, layout);
  await buildSearchDocuments(db, dictionary, expanded.search);
  const typedPredicates = await buildTypedTables(db, dictionary, expanded);
  const tables = [
    'terms',
    'triples',
    'search_documents',
    ...(layout === 'lexical' ? ['term_hash', 'triples_spo'] : []),
    ...typedTableSpecs(expanded).map(s => s.table),
  ];
  const manifest = {
    schemaVersion: 3,
    layout,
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
  // Block size and row-group size are options of ATTACH (they cannot be set on an opened file); the connection works in
  // an in-memory instance, so the temporary tables stay out of the output.
  const db = await openNative();
  const storage = [
    `BLOCK_SIZE ${config.blockSize ?? 65536}`,
    ...(config.rowGroupSize ? [`ROW_GROUP_SIZE ${config.rowGroupSize}`] : []),
    `STORAGE_VERSION '${config.storageVersion ?? 'latest'}'`,
  ];
  await db.exec(`ATTACH '${output.replaceAll("'", "''")}' AS static (${storage.join(', ')}); USE static;`);
  try {
    await db.exec('INSTALL fts; LOAD fts; BEGIN;');
    const layout = config.layout ?? 'hash';
    await db.exec(schema(layout, config.termIndex));
    const manifest = await writeDatabase(db, { quads, expanded: expandConfig(config), inputSha256, layout });
    await db.exec('COMMIT; CHECKPOINT static;');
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
