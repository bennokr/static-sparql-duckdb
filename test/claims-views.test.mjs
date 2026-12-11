import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsEngine, claimsViewsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, claimName, PREFIXES } from './claims-fixture.mjs';

const MEMBER = 2147483649;
const queries = denial => [
  'SELECT ?s ?o WHERE { ?s schema:memberOf ?o }',
  'SELECT ?s ?o ?p WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p }',
  'SELECT ?s WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> . FILTER NOT EXISTS { ?s schema:memberOf ?o } }',
  'SELECT ?r ?t WHERE { ?r rdf:reifies ?t }',
  'SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf wd:Q10 )>> }',
  `SELECT ?r WHERE { <urn:uuid:${denial}> ed:negates ?t . ?r rdf:reifies ?t }`,
  'SELECT ?r ?p WHERE { ?r ed:tripleProbability ?p }',  // an estimate only: a source's claim has none
  'SELECT ?r ?n WHERE { ?r ed:note ?n }',  // the string of a language-tagged term is in the text file
  'SELECT ?r WHERE { ?r ed:note "hello"@en }',
  'SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p',
  'SELECT ?s WHERE { ?s schema:memberOf ?o MINUS { ?s schema:memberOf wd:Q10 } }',
  'SELECT ?s ?z WHERE { ?s schema:memberOf ?o BIND(10 + 5 AS ?z) }',
];
const show = v => (v.termType === 'Quad' ? `<<${v.subject.value} ${v.predicate.value} ${v.object.value}>>` : v.value);
const rows = async stream => (await stream.toArray()).map(b => JSON.stringify([...b].map(([k, v]) => [k.value, show(v)]).sort())).sort();

test('the unmaterialized views answer as the materialized projection does', async () => {
  const text = { text: 'text' }, denial = await claimName(await claimDatabase(), { source: 3, s: 2, p: MEMBER, o: 10 });
  const views = await claimsViewsEngine(await claimDatabase(), text), tables = await claimsEngine(await claimDatabase(), text);
  for (const query of queries(denial)) assert.deepEqual(await rows(await views.queryBindings(PREFIXES + query)), await rows(await tables.queryBindings(PREFIXES + query)), query);
  assert.deepEqual(views.source.fallbacks, []);
});

test('an estimate has its probability, and a source\'s claim has none', async () => {
  const engine = await claimsViewsEngine(await claimDatabase(), { text: 'text' });
  const rows = (await (await engine.queryBindings(PREFIXES + 'SELECT ?p WHERE { ?r ed:tripleProbability ?p }')).toArray()).map(b => `${b.get('p').value}^${b.get('p').datatype.value.split('#')[1]}`).sort();
  assert.deepEqual(rows, ['0.2^double', '0.95^double']);
});

test('a language-tagged term has the language and string of its text row', async () => {
  const engine = await claimsViewsEngine(await claimDatabase(), { text: 'text' });
  const [row] = await (await engine.queryBindings(PREFIXES + 'SELECT ?n WHERE { ?r ed:note ?n }')).toArray();
  assert.deepEqual([row.get('n').value, row.get('n').language], ['hello', 'en']);
});

test('the text file is read as language-tagged literals: labels, aliases, descriptions and definitions', async () => {
  const db = await claimDatabase();
  await db.exec(`INSERT INTO text VALUES (1, 'en', 'Alpha', 'label', NULL), (1, 'en', 'Alpha', 'label', NULL), (1, 'en', 'A', 'alias', NULL), (10, 'en', 'Beta', 'label', NULL), (1, 'en', 'a trait', 'trait_label', 'k')`);
  const engine = await claimsViewsEngine(db, { text: 'text' });
  const rows = async q => (await (await engine.queryBindings(PREFIXES + 'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> ' + q)).toArray()).map(b => [...b].map(([k, v]) => `${k.value}=${v.value}@${v.language ?? ''}`).sort().join(' ')).sort();
  assert.deepEqual(await rows('SELECT ?s ?l WHERE { ?s schema:memberOf ?o . ?o rdfs:label ?l }'), ['l=Beta@en s=http://www.wikidata.org/entity/Q1@']);
  assert.deepEqual(await rows('SELECT ?s WHERE { ?s rdfs:label "Alpha"@en }'), ['s=http://www.wikidata.org/entity/Q1@']);
  assert.deepEqual(await rows('SELECT ?a WHERE { wd:Q1 skos:altLabel ?a }'), ['a=A@en']);
  assert.deepEqual(await rows('SELECT ?l WHERE { wd:Q1 rdfs:label ?l FILTER(LANG(?l) = "en") }'), ['l=Alpha@en']);  // LANG of a text term
  assert.equal((await rows('SELECT ?l WHERE { wd:Q1 rdfs:label ?l }')).length, 1);  // a label of two sources is one triple
  assert.deepEqual(engine.source.fallbacks, []);
});
