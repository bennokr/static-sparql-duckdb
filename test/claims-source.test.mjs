import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryEngine } from '@comunica/query-sparql';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';
import { ClaimsSource } from '../src/claims-source.mjs';

const bindings = async stream => (await stream.toArray()).map(b => Object.fromEntries([...b].map(([k, v]) => [k.value, v.value])));
const engine = new QueryEngine();  // one for the file: each holds Comunica's actors and timers
async function fixture() {
  const db = await claimDatabase(), source = new ClaimsSource(db, { text: 'text' });
  return { db, rows: async sparql => bindings(await engine.queryBindings(PREFIXES + sparql, { sources: [source] })) };
}

test('the base graph holds the positive asserted or derived claims once, and no mined claim', async () => {
  const { db, rows } = await fixture();
  assert.deepEqual(await rows('SELECT ?s ?o WHERE { ?s schema:memberOf ?o }'), [{ s: 'http://www.wikidata.org/entity/Q1', o: 'http://www.wikidata.org/entity/Q10' }]);
  assert.deepEqual(await rows('SELECT ?o WHERE { wd:Q1 ed:completeFor ?o }'), []);
  db.close();
});

test('a denial is a reifier that negates its triple and is not in the base graph; an estimate reifies its triple with a probability', async () => {
  const { db, rows } = await fixture();
  assert.deepEqual(await rows('SELECT ?s ?o WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> }'),
    [{ s: 'http://www.wikidata.org/entity/Q2', o: 'http://www.wikidata.org/entity/Q10' }]);
  assert.deepEqual(await rows('SELECT ?s ?o ?p WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p }'),
    [{ s: 'http://www.wikidata.org/entity/Q3', o: 'http://www.wikidata.org/entity/Q10', p: '0.2' }]);
  assert.deepEqual(await rows('SELECT ?s WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> . FILTER NOT EXISTS { ?s schema:memberOf ?o } }'),
    [{ s: 'http://www.wikidata.org/entity/Q2' }]);
  db.close();
});

test('a rule claim has its probability, and a language-tagged annotation its string and language', async () => {
  const { db, rows } = await fixture();
  assert.deepEqual((await rows('SELECT ?p WHERE { ?r ed:tripleProbability ?p }')).map(r => r.p).sort(), ['0.2', '0.95']);
  assert.deepEqual(await rows('SELECT ?n WHERE { ?r ed:note ?n }'), [{ n: 'hello' }]);
  assert.deepEqual(await rows('SELECT ?n WHERE { ?r ed:note ?n FILTER(LANG(?n) = "en") }'), [{ n: 'hello' }]);
  db.close();
});

test('rdf:reifies finds what holds and ed:negates what is denied: they are disjoint', async () => {
  const { db, rows } = await fixture();
  assert.equal((await rows('SELECT ?r WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> }')).length, 3);  // both voices of claim 1 and the estimate, not the denial
  assert.equal((await rows('SELECT ?r WHERE { ?r rdf:reifies|ed:negates <<( ?s schema:memberOf ?o )>> }')).length, 4);
  assert.equal((await rows('SELECT ?r WHERE { ?r rdf:reifies <<( ?s ?p ?o )>> . ?r ed:negates <<( ?s ?p ?o )>> }')).length, 0);
  db.close();
});

test('a mined completeness claim is read through its reifier', async () => {
  const { db, rows } = await fixture();
  assert.deepEqual(await rows('SELECT ?s WHERE { ?r rdf:reifies <<( ?s ed:completeFor schema:birthPlace )>> }'), [{ s: 'http://www.wikidata.org/entity/Q1' }]);
  db.close();
});
