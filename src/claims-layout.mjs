import { sql, param, raw } from './compiler/sql.mjs';
import { StaticRdfEngine } from './engine.mjs';
import { openNative } from './native.mjs';

// Projects the claim tables of a Pocket Knowledge release (claim, annotation, term) into the layout the compiler reads, as RDF 1.2:
//   triples(s, p, o)       the base graph (every positive asserted or derived claim, once), and for every claim its reifier
//                          `rdf:reifies` (or `ed:negates`, when its polarity is -1) a triple term, and the claim's annotations
//   triple_terms(id,s,p,o) a triple term, by id; a pattern `?r rdf:reifies <<( ?s ?p ?o )>>` joins it and binds the components
//   terms                  the dictionary (entities as wd:Qn, the release's own terms) and, computed, the reifiers (urn:uuid:KEY)
//                          and triple terms: ids from 3 * 2^30 up, which no entity or term id reaches
// Everything is derived from the claim tables and can be rebuilt; nothing is stored for a term the claims already say.
export const REIFIES = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies', NEGATES = 'urn:pc:ed:negates';
const REIFIES_ID = 4294967290, NEGATES_ID = 4294967291, REIFIER_BASE = 3221225472, TRIPLE_TERM_BASE = 3758096384;
const UUID = 'urn:uuid:';

const INDEXES = '';  // none: the ART indexes were 60 of the file's 87 MB, and the engine's lookups are scans of a few hundred thousand rows
const TERMS_VIEW = `CREATE VIEW terms AS
      SELECT id, term, h, language, datatype FROM term_dict
      UNION ALL SELECT rid, to_json(['N', '${UUID}' || claim::VARCHAR])::VARCHAR, NULL::UBIGINT, '', '' FROM reifier
      UNION ALL SELECT q.id, to_json(['Q', ds.term, dp.term, d.term])::VARCHAR, NULL::UBIGINT, '', ''
        FROM triple_terms q JOIN term_dict ds ON ds.id = q.s JOIN term_dict dp ON dp.id = q.p JOIN term_dict d ON d.id = q.o`;

/** A claim's reifier or a triple term, named in a query, as the id it has here (the dictionary resolves the rest). */
export function claimsTermId(term, ctx) {
  if (term.termType === 'NamedNode' && term.value.startsWith(UUID)) return sql`(SELECT rid FROM reifier WHERE claim = ${param(term.value.slice(UUID.length))}::UUID)`;
  if (term.termType === 'NamedNode' && term.value === REIFIES) return raw(String(REIFIES_ID));
  if (term.termType === 'NamedNode' && term.value === NEGATES) return raw(String(NEGATES_ID));
  if (term.termType === 'Quad') return sql`(SELECT id FROM triple_terms WHERE s=${ctx.termId(term.subject)} AND p=${ctx.termId(term.predicate)} AND o=${ctx.termId(term.object)})`;
}

/** Builds the tables in `executor`'s database (a connection with the three tables or views) and returns the manifest. */
export async function projectClaims(executor, tables = {}, { reifiers = true } = {}) {
  const t = { claim: 'claim', annotation: 'annotation', term: 'term', ...tables }, x = q => executor.exec(q);
  const entity = id => `CASE WHEN ${id} >= 1073741824 THEN 'urn:pc:local:' || (${id} - 1073741824)::VARCHAR ELSE 'http://www.wikidata.org/entity/Q' || ${id}::VARCHAR END`;
  await x(`
    CREATE TABLE reifier AS SELECT (${REIFIER_BASE} + row_number() OVER (ORDER BY id) - 1)::UINTEGER AS rid, id AS claim, polarity FROM ${t.claim};
    CREATE TABLE triple_terms AS SELECT (${TRIPLE_TERM_BASE} + row_number() OVER (ORDER BY s, p, o) - 1)::UINTEGER AS id, s::UINTEGER AS s, p::UINTEGER AS p, o::UINTEGER AS o
      FROM (SELECT DISTINCT s, p, o FROM ${t.claim});
    CREATE TABLE triples AS SELECT s::UINTEGER AS s, p::UINTEGER AS p, o::UINTEGER AS o FROM (
        SELECT DISTINCT s, p, o FROM ${t.claim} WHERE polarity = 1 AND kind IN ('asserted', 'derived')
        ${reifiers ? `UNION ALL SELECT r.rid, CASE WHEN r.polarity < 0 THEN ${NEGATES_ID} ELSE ${REIFIES_ID} END, q.id
          FROM ${t.claim} c JOIN reifier r ON r.claim = c.id JOIN triple_terms q ON q.s = c.s AND q.p = c.p AND q.o = c.o
        UNION ALL SELECT r.rid, a.p, a.o FROM ${t.annotation} a JOIN reifier r ON r.claim = a.claim` : ''}) ORDER BY p, s, o;
    CREATE TABLE term_dict AS
      SELECT id::UINTEGER AS id, term, md5_number_lower(term) AS h, language, datatype FROM (
        SELECT e AS id, to_json(['N', ${entity('e')}])::VARCHAR AS term, '' AS language, '' AS datatype
          FROM (SELECT DISTINCT x AS e FROM (SELECT s AS x FROM ${t.claim} UNION SELECT o FROM ${t.claim} UNION SELECT o FROM ${t.annotation}) WHERE x < 2147483648)
        UNION ALL SELECT id, CASE kind WHEN 'iri' THEN to_json(['N', lex])::VARCHAR ELSE to_json(['L', lex, '', datatype])::VARCHAR END, '', coalesce(datatype, '') FROM ${t.term}
        UNION ALL SELECT ${REIFIES_ID}, to_json(['N', '${REIFIES}'])::VARCHAR, '', ''
        UNION ALL SELECT ${NEGATES_ID}, to_json(['N', '${NEGATES}'])::VARCHAR, '', '');
    ${INDEXES}
    ${TERMS_VIEW};
    CREATE TABLE metadata(key VARCHAR PRIMARY KEY, value VARCHAR);`);
  const count = async table => Number((await executor.query(`SELECT count(*) AS n FROM ${table}`))[0].n);
  const manifest = { schemaVersion: 3, config: { search: { keyword: [], prefix: [], fuzzy: [] }, filters: { numeric: [], integer: [], date: [], boolean: [] }, datatypeMappings: {} },
    typedPredicates: {}, stringPredicates: [], counts: { triples: await count('triples'), terms: await count('term_dict') } };
  await executor.query('INSERT INTO metadata VALUES (?, ?)', ['manifest', JSON.stringify(manifest)]);
  return manifest;
}

/**
 * The projection as a DuckDB file (a cache, built once per release): the tables of `projectClaims` and the same `terms` view, for
 * `StaticRdfEngine.create({ database, backend, engineOptions: { termId: claimsTermId } })`, natively or in DuckDB-Wasm (range reads on
 * the file in a browser). `executor` is the connection holding the claim tables; it runs the projection in its own database.
 */
export async function writeClaimsDatabase(executor, path, tables, options) {
  await projectClaims(executor, tables, options);
  await executor.exec(`ATTACH '${path.replaceAll("'", "''")}' AS out`);
  for (const table of ['triples', 'triple_terms', 'term_dict', 'reifier', 'metadata']) await executor.exec(`CREATE TABLE out.${table} AS SELECT * FROM ${table}`);
  await executor.exec('DETACH out');
  const file = await openNative(path);
  await file.exec(`${INDEXES} ${TERMS_VIEW}; CHECKPOINT;`);
  file.close();
}

/**
 * A StaticRdfEngine over the claim tables of `executor`: SPARQL is compiled to SQL over the projected layout. `reifiers: false` leaves the
 * reifiers and annotations out of the graph, for claim tables that only carry plain triples (foreign RDF, the W3C tests).
 */
export async function claimsEngine(executor, tables, options) {
  const manifest = await projectClaims(executor, tables, options);
  return new StaticRdfEngine(executor, manifest, { termId: claimsTermId });
}

// ---- Views: no tables at all ------------------------------------------------------------------------------------------------
// The same graph as views over the release's own tables (claim, annotation, term, which may be Parquet files read by range requests):
// nothing is copied. A reifier's id is a hash of its claim key and a triple term's a hash of its triple (60 bits, in ranges above every
// entity and term id), so no table maps them back: a constant in a query hashes to its id, and a result is decoded by a CASE on the
// id's range. DuckDB's hash is stable within one database session, which is all an id has to be.
const REIFIER_RANGE = 2n ** 61n, TRIPLE_TERM_RANGE = 2n ** 62n, TERM_RANGE = 2n ** 31n, LOCAL_RANGE = 2n ** 30n;
const hashId = (expression, base) => `(${base}::BIGINT + (hash(${expression}) >> 4)::BIGINT)`;

/** Creates the views `reifier`, `triple_terms`, `triples` and `terms` over the claim tables and returns the manifest. */
export async function projectClaimsViews(executor, tables = {}, { reifiers = true } = {}) {
  const t = { claim: 'claim', annotation: 'annotation', term: 'term', ...tables }, x = q => executor.exec(q);
  const rid = hashId('c.id', REIFIER_RANGE), tid = hashId('c.s, c.p, c.o', TRIPLE_TERM_RANGE);
  await x(`
    CREATE VIEW reifier AS SELECT ${rid} AS rid, c.id AS claim, c.polarity FROM ${t.claim} c;
    CREATE VIEW triple_terms AS SELECT DISTINCT ${tid} AS id, c.s, c.p, c.o FROM ${t.claim} c;
    CREATE VIEW triples AS SELECT s, p, o FROM (
        SELECT DISTINCT s, p, o FROM ${t.claim} WHERE polarity = 1 AND kind IN ('asserted', 'derived')
        ${reifiers ? `UNION ALL SELECT ${rid}, CASE WHEN c.polarity < 0 THEN ${NEGATES_ID} ELSE ${REIFIES_ID} END, ${tid} FROM ${t.claim} c
        UNION ALL SELECT ${hashId('a.claim', REIFIER_RANGE)}, a.p, a.o FROM ${t.annotation} a` : ''});
    CREATE VIEW terms AS  -- the release's own terms (no hash: a constant is found by its lexical form, see claimsViewsTermId)
      SELECT id::BIGINT AS id, CASE kind WHEN 'iri' THEN to_json(['N', lex])::VARCHAR ELSE to_json(['L', lex, '', datatype])::VARCHAR END AS term,
        NULL::UBIGINT AS h, '' AS language, coalesce(datatype, '') AS datatype FROM ${t.term}
      UNION ALL SELECT ${REIFIES_ID}, to_json(['N', '${REIFIES}'])::VARCHAR, NULL::UBIGINT, '', ''
      UNION ALL SELECT ${NEGATES_ID}, to_json(['N', '${NEGATES}'])::VARCHAR, NULL::UBIGINT, '', '';
    CREATE TABLE metadata(key VARCHAR PRIMARY KEY, value VARCHAR);`);
  const manifest = { schemaVersion: 3, config: { search: { keyword: [], prefix: [], fuzzy: [] }, filters: { numeric: [], integer: [], date: [], boolean: [] }, datatypeMappings: {} },
    typedPredicates: {}, stringPredicates: [], counts: { triples: 0, terms: 0 } };
  // An estimate from the row counts (free for Parquet): Comunica plans, and answers a zero-length path, by it; an empty graph must say 0.
  const [{ n }] = await executor.query(`SELECT (SELECT count(*) FROM ${t.claim}) * ${reifiers ? 2 : 1} + (SELECT count(*) FROM ${t.annotation}) AS n`);
  manifest.counts.triples = Number(n);
  await executor.query('INSERT INTO metadata VALUES (?, ?)', ['manifest', JSON.stringify(manifest)]);
  return { manifest, tables: t };
}

/** The id of a constant of a query in the view layout. */
export function claimsViewsTermId(tables) {
  return (term, ctx) => {
    if (term.termType === 'NamedNode') {
      if (term.value.startsWith(UUID)) return sql`${raw(REIFIER_RANGE)}::BIGINT + (hash(${param(term.value.slice(UUID.length))}::UUID) >> 4)::BIGINT`;
      if (term.value === REIFIES) return raw(String(REIFIES_ID));
      if (term.value === NEGATES) return raw(String(NEGATES_ID));
      const entity = /^http:\/\/www\.wikidata\.org\/entity\/Q(\d+)$/.exec(term.value);
      if (entity) return raw(entity[1]);
      const local = /^urn:pc:local:(\d+)$/.exec(term.value);
      if (local) return raw(String(LOCAL_RANGE + BigInt(local[1])));
      return sql`(SELECT id FROM ${raw(tables.term)} WHERE kind='iri' AND lex=${param(term.value)})`;
    }
    if (term.termType === 'Literal') return sql`(SELECT id FROM ${raw(tables.term)} WHERE kind='literal' AND lex=${param(term.value)} AND datatype=${param(term.datatype.value)})`;
    if (term.termType === 'Quad') return sql`${raw(TRIPLE_TERM_RANGE)}::BIGINT + (hash(${ctx.termId(term.subject)}, ${ctx.termId(term.predicate)}, ${ctx.termId(term.object)}) >> 4)::BIGINT`;
  };
}

/**
 * Turns the ids of a result into encoded terms (JSON), with at most three queries: entities and local entities by arithmetic, the
 * release's terms by id, a reifier or a triple term by the hash of the claim or triple, which also gives the ids of a triple term's parts.
 */
export function claimsViewsResolve(tables) {
  const entity = id => JSON.stringify(['N', id < LOCAL_RANGE ? `http://www.wikidata.org/entity/Q${id}` : `urn:pc:local:${id - LOCAL_RANGE}`]);
  return async function resolveIds(executor, ids) {
    const found = new Map(), list = [...ids].map(BigInt);
    const lookup = async (sql, wanted) => (wanted.length ? executor.query(sql(wanted.join(',')), []) : []);
    let parts = [], dictionary = list.filter(i => i >= TERM_RANGE && i < REIFIER_RANGE);
    for (const i of list.filter(i => i < TERM_RANGE)) found.set(String(i), entity(i));
    const reifiers = list.filter(i => i >= REIFIER_RANGE && i < TRIPLE_TERM_RANGE), triples = list.filter(i => i >= TRIPLE_TERM_RANGE);
    for (const r of await lookup(w => `SELECT ${hashId('c.id', REIFIER_RANGE)} AS id, c.id::VARCHAR AS claim FROM ${tables.claim} c WHERE ${hashId('c.id', REIFIER_RANGE)} IN (${w})`, reifiers))
      found.set(String(r.id), JSON.stringify(['N', UUID + r.claim]));
    const tripleRows = await lookup(w => `SELECT DISTINCT ${hashId('c.s, c.p, c.o', TRIPLE_TERM_RANGE)} AS id, c.s, c.p, c.o FROM ${tables.claim} c WHERE ${hashId('c.s, c.p, c.o', TRIPLE_TERM_RANGE)} IN (${w})`, triples);
    for (const r of tripleRows) parts.push(r.s, r.p, r.o);
    dictionary = [...new Set([...dictionary, ...parts.map(BigInt).filter(i => i >= TERM_RANGE)])];
    const reifies = [REIFIES_ID, NEGATES_ID].map(BigInt);
    for (const r of await lookup(w => `SELECT id::VARCHAR AS id, term FROM terms WHERE id IN (${w})`, dictionary)) found.set(r.id, r.term);
    found.set(String(REIFIES_ID), JSON.stringify(['N', REIFIES])); found.set(String(NEGATES_ID), JSON.stringify(['N', NEGATES]));
    const part = id => (BigInt(id) < TERM_RANGE ? entity(BigInt(id)) : found.get(String(id)));
    for (const r of tripleRows) found.set(String(r.id), JSON.stringify(['Q', part(r.s), part(r.p), part(r.o)]));
    return found;
  };
}

/** A StaticRdfEngine over the claim tables of `executor` (tables or views over Parquet) with nothing copied. */
export async function claimsViewsEngine(executor, tables, options) {
  const { manifest, tables: t } = await projectClaimsViews(executor, tables, options);
  return new StaticRdfEngine(executor, manifest, { termId: claimsViewsTermId(t), resolveIds: claimsViewsResolve(t) });
}
