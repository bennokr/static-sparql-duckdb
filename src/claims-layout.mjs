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

const INDEXES = `CREATE UNIQUE INDEX reifier_rid ON reifier(rid); CREATE UNIQUE INDEX reifier_claim ON reifier(claim);
  CREATE UNIQUE INDEX triple_terms_id ON triple_terms(id); CREATE INDEX triple_terms_spo ON triple_terms(s, p, o); CREATE UNIQUE INDEX term_dict_id ON term_dict(id);`;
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
