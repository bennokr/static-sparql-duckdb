import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryEngine } from '@comunica/query-sparql';
import { ClaimsSource } from '../src/claims-source.mjs';
import { claimsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';

const queries = [
  'SELECT ?s ?o WHERE { ?s schema:memberOf ?o }',
  'SELECT ?s ?o ?p WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p }',
  'SELECT ?s ?o WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> }',
  'SELECT ?s WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> . FILTER NOT EXISTS { ?s schema:memberOf ?o } }',
  'SELECT ?r WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> }',
  'SELECT ?r WHERE { ?r rdf:reifies|ed:negates <<( ?s schema:memberOf ?o )>> }',
  'SELECT ?s WHERE { ?r rdf:reifies <<( ?s ed:completeFor schema:birthPlace )>> }',
  'SELECT ?r ?t WHERE { ?r rdf:reifies ?t }',
  'SELECT ?s ?p ?o WHERE { ?s ?p ?o }',
  'SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf wd:Q10 )>> }',
  'SELECT (COUNT(*) AS ?n) WHERE { ?r rdf:reifies <<( ?s schema:memberOf ?o )>> }',
];
const rows = async stream => (await stream.toArray()).map(b => JSON.stringify([...b].map(([k, v]) => [k.value, v.termType === 'Quad' ? `<<${v.subject.value} ${v.predicate.value} ${v.object.value}>>` : v.value]).sort())).sort();

test('compiled SPARQL gives the rows the match-based source gives, in few statements', async () => {
  const db = await claimDatabase(), compiled = await claimsEngine(db), reference = new ClaimsSource(db), engine = new QueryEngine();
  for (const query of queries) {
    const want = await rows(await engine.queryBindings(PREFIXES + query, { sources: [reference] }));
    const got = await rows(await compiled.queryBindings(PREFIXES + query));
    assert.deepEqual(got, want, query);
    assert.ok(want.length > 0, query);
  }
  assert.deepEqual(compiled.source.fallbacks, []);
  db.close();
});
