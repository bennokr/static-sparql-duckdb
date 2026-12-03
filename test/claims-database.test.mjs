import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StaticRdfEngine } from '../src/index.node.mjs';
import { claimsEngine, claimsTermId } from '../src/claims-layout.mjs';
import { writeClaimsDatabase } from '../src/claims-database.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';

const queries = [
  'SELECT ?s ?o WHERE { ?s schema:memberOf ?o }',
  'SELECT ?s ?o ?p WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p }',
  'SELECT ?s WHERE { ?r ed:negates <<( ?s schema:memberOf ?o )>> . FILTER NOT EXISTS { ?s schema:memberOf ?o } }',
  'SELECT ?r ?t WHERE { ?r rdf:reifies ?t }',
  'SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf wd:Q10 )>> }',
  'SELECT ?p (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p',
  'SELECT ?s WHERE { ?s schema:memberOf ?o MINUS { ?s schema:memberOf wd:Q10 } }',
];
const show = v => (v.termType === 'Quad' ? `<<${v.subject.value} ${v.predicate.value} ${v.object.value}>>` : v.value);
const rows = async stream => (await stream.toArray()).map(b => JSON.stringify([...b].map(([k, v]) => [k.value, show(v)]).sort())).sort();

test('the projection written as a database answers the same in native DuckDB and in DuckDB-Wasm', async () => {
  const db = await claimDatabase(), memory = await claimsEngine(await claimDatabase()), file = join(await mkdtemp(join(tmpdir(), 'claims-')), 'rdf12.duckdb');
  await writeClaimsDatabase(db, file);
  db.close();
  for (const backend of ['native', 'wasm']) {
    const engine = await StaticRdfEngine.create({ database: file, backend, engineOptions: { termId: claimsTermId } });
    for (const query of queries) assert.deepEqual(await rows(await engine.queryBindings(PREFIXES + query)), await rows(await memory.queryBindings(PREFIXES + query)), `${backend}: ${query}`);
    assert.deepEqual(engine.source.fallbacks, [], backend);
    await engine.close();
  }
});
