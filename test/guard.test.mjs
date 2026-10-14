import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StaticRdfEngine } from '../src/index.node.mjs';
import { QueryTimeoutError } from '../src/guard.mjs';

// ~40k triples crossed with themselves: far more work than the deadline allows
const CROSS_PRODUCT = 'SELECT ?a ?b WHERE { ?s1 ?p1 ?a . ?s2 ?p2 ?b }';

test('a query past its deadline fails with QueryTimeoutError instead of running on', async () => {
  const engine = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb', timeoutMs: 300 });
  const started = Date.now();
  try {
    await assert.rejects(
      async () => (await engine.queryBindings(CROSS_PRODUCT)).toArray(),
      QueryTimeoutError,
    );
    assert.ok(Date.now() - started < 5000, 'the deadline stops the statement');
    // the engine is still usable afterwards
    const rows = await (await engine.queryBindings('SELECT ?s WHERE { ?s ?p ?o } LIMIT 3')).toArray();
    assert.equal(rows.length, 3);
  } finally {
    await engine.close();
  }
});

test('timeoutMs: 0 disables the deadline', async () => {
  const engine = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb', timeoutMs: 0 });
  try {
    const rows = await (await engine.queryBindings('SELECT ?s WHERE { ?s ?p ?o } LIMIT 3')).toArray();
    assert.equal(rows.length, 3);
  } finally {
    await engine.close();
  }
});
