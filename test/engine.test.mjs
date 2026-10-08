import test from 'node:test';
import assert from 'node:assert/strict';
import { StaticRdfEngine } from '../src/index.node.mjs';
import { PREFIXES } from '../src/workloads.mjs';

const query =
  PREFIXES +
  'SELECT ?product ?value WHERE {?product bsbm:productPropertyNumeric1 ?value FILTER(?value>=100 && ?value<500)} ORDER BY ?value LIMIT 5';
for (const backend of ['native', 'wasm']) {
  test(`StaticRdfEngine.create (${backend}) answers a query with one DuckDB statement`, async () => {
    const engine = await StaticRdfEngine.create({ database: 'build/graph.duckdb', backend });
    try {
      const rows = await (await engine.queryBindings(query)).toArray();
      assert.equal(rows.length, 5);
      assert.equal(engine.source.calls.length, 1);
      const values = rows.map(r => Number(r.get('value').value));
      assert.deepEqual(
        values,
        [...values].sort((a, b) => a - b),
      );
      assert.ok(values.every(v => v >= 100 && v < 500));
    } finally {
      await engine.close();
    }
  });
}
test('rejects a file that is not a static RDF database', async () => {
  await assert.rejects(StaticRdfEngine.create({ database: 'fixtures/bsbm-32.nt' }));
});
