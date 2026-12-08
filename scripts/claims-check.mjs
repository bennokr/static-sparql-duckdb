// Run SPARQL 1.2 queries over a Pocket Knowledge release (its tree of Parquet tables) through Comunica and compare each count with
// SQL over the same tables:  node scripts/claims-check.mjs ../dist/kb
import { existsSync } from 'node:fs';
import { openNative } from '../src/native.mjs';
import { claimsEngine, claimsViewsEngine } from '../src/claims-layout.mjs';

const tree = process.argv[2];
if (!tree) throw new Error('Usage: node scripts/claims-check.mjs KB_TREE');
const db = await openNative(':memory:');
await db.exec(`CREATE VIEW term AS SELECT * FROM read_parquet('${tree}/shared/term.parquet');
  CREATE VIEW claim AS SELECT * FROM read_parquet('${tree}/*/claim.parquet');
  CREATE VIEW annotation AS SELECT * FROM read_parquet('${tree}/*/annotation.parquet');`);
const TEXT = `${tree}/lexical/en/text.parquet`;
if (existsSync(TEXT)) await db.exec(`CREATE VIEW text AS SELECT * FROM read_parquet('${TEXT}')`);  // the strings of language-tagged terms
const tables = existsSync(TEXT) ? { text: 'text' } : {};
const one = async (sql, params) => Number((await db.query(sql, params))[0].n);
const termId = async lex => (await db.query('SELECT id FROM term WHERE lex = ?', [lex]))[0]?.id ?? -1;  // -1: the release has no such term
const [MEMBER, BIRTH, COMPLETE] = await Promise.all(['http://schema.org/memberOf', 'http://schema.org/birthPlace', 'urn:pc:ed:completeFor'].map(termId));
const top = (await db.query("SELECT o FROM claim WHERE p = ? AND polarity = 1 AND kind IN ('asserted', 'derived') GROUP BY o ORDER BY count(*) DESC LIMIT 1", [BIRTH]))[0].o;
const HOLDS = "polarity = 1 AND kind IN ('asserted', 'derived')";
  // the match-based source: a reference
const projected = performance.now(), compiled = process.env.LAYOUT === 'views' ? await claimsViewsEngine(db, tables) : await claimsEngine(db, tables);  // LAYOUT=views: nothing copied
console.log(`projected the claim tables into triples and a dictionary in ${Math.round(performance.now() - projected)} ms`);
const PREFIX = 'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX ed: <urn:pc:ed:> PREFIX schema: <http://schema.org/> PREFIX wd: <http://www.wikidata.org/entity/> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ';
// A count, or the number of rows of a query with no ?n (an aggregate over a filter the compiler cannot express hangs: see todo)
const count = rows => rows[0]?.has('n') ? Number(rows[0].get('n').value) : rows.length;
const sparql = async q => count(await (await compiled.queryBindings(PREFIX + q)).toArray());

// A denial is a source's own (`polarity` -1, `ed:negates`). A rule's estimate, a peer negation among them, is a reifier with a probability
// and no triple. Completeness in the tables is only what a source declares (the rest is a view of the release): there may be none.
const ABSENT = (x, b = 'b') => `NOT EXISTS (SELECT 1 FROM claim ${b} WHERE ${b}.${HOLDS.replaceAll(' AND ', ` AND ${b}.`)} AND ${b}.p = ${x}.p AND ${b}.s = ${x}.s AND ${b}.o = ${x}.o)`;
const checks = [
  ['denials of memberOf', `SELECT (COUNT(*) AS ?n) WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> }`,
    one('SELECT count(*) AS n FROM claim WHERE polarity = -1 AND p = ?', [MEMBER])],
  ['estimates of memberOf under one half (peer negations)', `SELECT ?s WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p . FILTER(xsd:double(?p) < 0.5) }`,
    one('SELECT count(*) AS n FROM claim x WHERE x.probability IS NOT NULL AND x.p = ? AND round(x.probability * 1e6) / 1e6 < 0.5', [MEMBER])],
  ['estimates of memberOf absent from the base graph', `SELECT ?s WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p . FILTER NOT EXISTS { ?s schema:memberOf ?o } }`,
    one(`SELECT count(*) AS n FROM claim x WHERE x.probability IS NOT NULL AND x.p = ? AND ${ABSENT('x')}`, [MEMBER])],
  ['people with a birth place but not the commonest one', `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?s schema:birthPlace ?v . FILTER NOT EXISTS { ?s schema:birthPlace wd:Q${top} } }`,
    one(`SELECT count(DISTINCT k.s) AS n FROM claim k WHERE k.p = ? AND k.${HOLDS.replaceAll(' AND ', ' AND k.')}
      AND NOT EXISTS (SELECT 1 FROM claim b WHERE b.s = k.s AND b.p = ? AND b.o = ? AND b.${HOLDS.replaceAll(' AND ', ' AND b.')})`, [BIRTH, BIRTH, top])],
  ['declared completeness', `SELECT ?s ?v WHERE { ?s ed:completeFor ?v }`,
    one(`SELECT count(*) AS n FROM (SELECT DISTINCT s, o FROM claim WHERE p = ? AND ${HOLDS})`, [COMPLETE])],
  ['reifiers that both reify and negate a triple', `SELECT (COUNT(*) AS ?n) WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> . ?r ed:negates <<( ?s schema:memberOf ?o )>> }`, Promise.resolve(0)],
];
let failed = 0;
for (const [label, query, expected] of checks) {
  const started = performance.now(), got = await sparql(query), want = await expected, ok = got === want, ms = Math.round(performance.now() - started);
  failed += !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: SPARQL ${got}, SQL ${want} (${ms} ms, ${compiled.source.calls.length} statements so far)`);
}
console.log('fallbacks:', JSON.stringify(compiled.source.fallbacks));
db.close();
process.exit(failed ? 1 : 0);
