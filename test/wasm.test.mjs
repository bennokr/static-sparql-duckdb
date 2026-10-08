import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { QueryEngine } from '@comunica/query-sparql';
import { DuckDBQuerySource, executeWithComunica } from '../src/query-source.mjs';
import { openWasm } from '../src/wasm-node.mjs';
import { scoreBag, substituteSearchWithValues } from './search-oracle.mjs';
import { reference, storeFromFile } from './helpers.mjs';
import { deriveQueries } from './bsbm-queries.mjs';
test('DuckDB-Wasm executes all four BSBM workloads from the persisted database without runtime FTS extension', async () => {
  const store = await storeFromFile('fixtures/bsbm-32.nt');
  const wasm = await openWasm({ path: 'build/graph.duckdb' });
  try {
    const manifest = JSON.parse(
      (await wasm.query("SELECT value FROM metadata WHERE key='manifest'"))[0].value,
    );
    const source = new DuckDBQuerySource(wasm, manifest),
      engine = new QueryEngine(),
      results = [];
    for (const [name, query] of Object.entries(deriveQueries(store).queries)) {
      const before = source.calls.length;
      const rows = await executeWithComunica(query, source, engine);
      const expected = await reference(substituteSearchWithValues(query, store, manifest), store);
      assert.deepEqual(scoreBag(rows), scoreBag(expected), name + ' RDF/Wasm parity');
      assert.equal(source.calls.length - before, 1);
      results.push({ name, rows: rows.length, wasmSqlMs: source.calls.at(-1).elapsedMs });
    }
    assert.equal(
      (await wasm.query("SELECT loaded FROM duckdb_extensions() WHERE extension_name='fts'"))[0].loaded,
      false,
    );
    await writeFile(
      'results/wasm-validation.json',
      JSON.stringify(
        { wasm: wasm.db.getVersion(), runtimeFtsExtensionLoaded: false, workloads: results },
        null,
        2,
      ) + '\n',
    );
  } finally {
    wasm.close();
  }
});
