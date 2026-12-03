import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsEngine, claimsViewsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';

const queries = [
  'SELECT ?s ?o WHERE { ?s schema:memberOf ?o }',
  'SELECT ?s ?o ?p WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p }',
  'SELECT ?s WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> . FILTER NOT EXISTS { ?s schema:memberOf ?o } }',
  'SELECT ?r ?t WHERE { ?r rdf:reifies ?t }',
  'SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf wd:Q10 )>> }',
  'SELECT ?r WHERE { <urn:uuid:00000000-0000-0000-0000-000000000002> ed:negates ?t . ?r rdf:reifies ?t }',
  'SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p',
  'SELECT ?s WHERE { ?s schema:memberOf ?o MINUS { ?s schema:memberOf wd:Q10 } }',
  'SELECT ?s ?z WHERE { ?s schema:memberOf ?o BIND(10 + 5 AS ?z) }',
];
const show = v => (v.termType === 'Quad' ? `<<${v.subject.value} ${v.predicate.value} ${v.object.value}>>` : v.value);
const rows = async stream => (await stream.toArray()).map(b => JSON.stringify([...b].map(([k, v]) => [k.value, show(v)]).sort())).sort();

test('the unmaterialized views answer as the materialized projection does', async () => {
  const views = await claimsViewsEngine(await claimDatabase()), tables = await claimsEngine(await claimDatabase());
  for (const query of queries) assert.deepEqual(await rows(await views.queryBindings(PREFIXES + query)), await rows(await tables.queryBindings(PREFIXES + query)), query);
  assert.deepEqual(views.source.fallbacks, []);
});
