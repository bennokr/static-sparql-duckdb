import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convert } from '../src/convert.mjs';
import { assertFallback, openGraph, run, storeFromFile, reference, bag } from './helpers.mjs';
test('unsupported native values remain RDF-queryable and incomplete typed materialization falls back to Comunica', async () => {
  const config = {
    search: { keyword: ['http://www.w3.org/2000/01/rdf-schema#label'] },
    filters: { integer: ['urn:ex:bounded'], date: ['urn:ex:when'] },
  };
  await convert({
    input: 'test/data/unsupported-types.ttl',
    output: 'build/unsupported-types.duckdb',
    config,
  });
  const graph = await openGraph('build/unsupported-types.duckdb'),
    store = await storeFromFile('test/data/unsupported-types.ttl');
  try {
    assert.equal(graph.manifest.typedPredicates['urn:ex:bounded'].complete, false);
    assert.equal(graph.manifest.typedPredicates['urn:ex:when'].complete, false);
    const ordinary = 'SELECT ?s ?p ?o WHERE {?s ?p ?o}';
    assert.deepEqual(bag(await run(ordinary, graph.source)), bag(await reference(ordinary, store)));
    const when =
      'PREFIX xsd:<http://www.w3.org/2001/XMLSchema#> SELECT ?s ?v WHERE {?s <urn:ex:when> ?v FILTER(?v>"2007-01-01T00:00:00"^^xsd:dateTime)}';
    for (const query of ['SELECT ?s ?v WHERE {?s <urn:ex:bounded> ?v FILTER(?v>0)}', when]) {
      await assertFallback(graph, store, query, /Incomplete native materialization/);
    }
  } finally {
    graph.db.close();
  }
});
