import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mixedWorkloads } from '../src/workloads.mjs';
import { openGraph, storeFromFile, reference, run } from './helpers.mjs';
import { substituteSearchWithValues, scoreBag } from './search-oracle.mjs';
import { deriveQueries } from './bsbm-queries.mjs';

function execution(calls, fallbacks) {
  if (fallbacks > 0) return 'fallback';
  return calls === 1 ? 'pushdown' : 'partial';
}

test('text search mixed with OPTIONAL, UNION, REGEX and DISTINCT matches the oracle and runs as documented', async () => {
  const graph = await openGraph('build/bsbm-100.duckdb');
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  const { params } = deriveQueries(store);
  try {
    for (const [name, { expected, query }] of Object.entries(mixedWorkloads(params))) {
      const [calls, fallbacks] = [graph.source.calls.length, graph.source.fallbacks.length];
      const rows = await run(query, graph.source);
      const used = execution(graph.source.calls.length - calls, graph.source.fallbacks.length - fallbacks);
      assert.ok(rows.length > 0, `${name} is non-empty`);
      assert.equal(used, expected, `${name} execution path`);
      const oracle = await reference(substituteSearchWithValues(query, store, graph.manifest), store);
      assert.deepEqual(scoreBag(rows), scoreBag(oracle), `${name} rows`);
    }
  } finally {
    graph.db.close();
  }
});
