import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convert } from '../src/convert.mjs';
import { openGraph,run,storeFromFile,reference,bag } from './helpers.mjs';
test('unsupported native values remain RDF-queryable and typed pushdown rejects incomplete materialization',async()=> {
  const config={search:{keyword:['http://www.w3.org/2000/01/rdf-schema#label']},filters:{integer:['urn:poc:bounded'],date:['urn:poc:when']}};
  await convert({input:'fixtures/unsupported-types.ttl',output:'build/unsupported-types.duckdb',config});
  const graph=await openGraph('build/unsupported-types.duckdb'),store=await storeFromFile('fixtures/unsupported-types.ttl');
  try {
    assert.equal(graph.manifest.typedPredicates['urn:poc:bounded'].complete,false);
    assert.equal(graph.manifest.typedPredicates['urn:poc:when'].complete,false);
    const ordinary='SELECT ?s ?p ?o WHERE {?s ?p ?o}';
    assert.deepEqual(bag(await run(ordinary,graph.source)),bag(await reference(ordinary,store)));
    await assert.rejects(run('SELECT ?s ?v WHERE {?s <urn:poc:bounded> ?v FILTER(?v>0)}',graph.source),/Incomplete native materialization/);
    await assert.rejects(run('PREFIX xsd:<http://www.w3.org/2001/XMLSchema#> SELECT ?s ?v WHERE {?s <urn:poc:when> ?v FILTER(?v>"2007-01-01T00:00:00"^^xsd:dateTime)}',graph.source),/Incomplete native materialization/);
  } finally {graph.db.close();}
});
