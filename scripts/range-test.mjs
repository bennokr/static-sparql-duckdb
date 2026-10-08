import { fork } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { stat, writeFile, readFile } from 'node:fs/promises';
import { QueryEngine } from '@comunica/query-sparql';
import { openWasm } from '../src/wasm-node.mjs';
import { DuckDBQuerySource, executeWithComunica } from '../src/query-source.mjs';
import { PREFIXES } from '../src/workloads.mjs';
import { installXhrTestTransport } from '../test/xhr-test-transport.mjs';
import { installRangeCache } from '../src/range-cache.mjs';
import { scoreBag } from '../test/search-oracle.mjs';
const file = process.argv[2] ?? 'build/graph.duckdb';
const server = fork(new URL('../test/range-server.mjs', import.meta.url), [resolve(file)], {
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});
const [{ port }] = await once(server, 'message');
async function run(useCache) {
  const transport = installXhrTestTransport();
  let wasm, cache;
  try {
    const size = (await stat(file)).size;
    if (useCache) cache = installRangeCache(globalThis);
    wasm = await openWasm({ url: `http://127.0.0.1:${port}/graph.duckdb`, browserRuntime: true });
    const metadata = JSON.parse(
      (await wasm.query("SELECT value FROM metadata WHERE key='manifest'"))[0].value,
    );
    const source = new DuckDBQuerySource(wasm, metadata),
      engine = new QueryEngine();
    const bootBytes = transport.requests.reduce((n, r) => n + r.bytes, 0);
    const q =
      PREFIXES +
      'SELECT ?product ?value WHERE {?product bsbm:productPropertyNumeric1 ?value FILTER(?value>=100 && ?value<500)} ORDER BY ?value LIMIT 5';
    const rows = await executeWithComunica(q, source, engine);
    assert.ok(rows.length > 0);
    assert.equal(source.calls.length, 1);
    const typedBytes = transport.requests.reduce((n, r) => n + r.bytes, 0) - bootBytes;
    const validation = JSON.parse(await readFile('results/bsbm-32-validation.json'));
    for (const workload of validation.workloads) {
      const before = source.calls.length;
      const actual = await executeWithComunica(workload.query, source, engine);
      assert.deepEqual(scoreBag(actual), workload.expected, workload.name + ' remote/native parity');
      assert.equal(source.calls.length - before, 1);
    }
    const gets = transport.requests.filter(r => r.method === 'GET');
    assert.ok(gets.length > 0);
    assert.ok(gets.every(r => r.status === 206 && r.range));
    assert.ok(
      gets.every(r => r.bytes < size),
      'no whole-file GET',
    );
    const intervals = gets
      .map(r =>
        r.contentRange
          .match(/bytes (\d+)-(\d+)\//)
          .slice(1)
          .map(Number),
      )
      .sort((a, b) => a[0] - b[0]);
    const union = [];
    for (const interval of intervals) {
      const last = union.at(-1);
      if (last && interval[0] <= last[1] + 1) last[1] = Math.max(last[1], interval[1]);
      else union.push([...interval]);
    }
    const uniqueBytesRead = union.reduce((n, [start, end]) => n + end - start + 1, 0);
    const report = {
      test: 'DuckDB-Wasm browser HTTP runtime in Node with test-only synchronous XHR transport',
      browserCORSVerified: false,
      wasm: wasm.db.getVersion(),
      fileBytes: size,
      cache: useCache ? cache.stats : null,
      typedRows: rows.length,
      bootBytes,
      typedBytes,
      queries: source.calls.map(c => ({ sql: c.sql, rows: c.rows, elapsedMs: c.elapsedMs })),
      requests: transport.requests,
      totalGetBytes: gets.reduce((n, r) => n + r.bytes, 0),
      uniqueBytesRead,
      wholeFileGets: gets.filter(r => r.bytes === size).length,
    };
    return report;
  } finally {
    wasm?.close();
    cache?.restore();
    transport.restore();
  }
}
try {
  const uncached = await run(false),
    cached = await run(true);
  assert.equal(cached.totalGetBytes, cached.uniqueBytesRead, 'cache must never refetch a byte');
  assert.ok(
    cached.requests.length < uncached.requests.length && cached.totalGetBytes <= uncached.totalGetBytes,
  );
  await writeFile('results/range-requests.json', JSON.stringify({ uncached, cached }, null, 2) + '\n');
  const brief = r => ({
    requests: r.requests.length,
    gets: r.requests.filter(x => x.method === 'GET').length,
    bytesRead: r.totalGetBytes,
    uniqueBytes: r.uniqueBytesRead,
    wholeFileGets: r.wholeFileGets,
  });
  console.log(
    JSON.stringify({
      wasm: cached.wasm,
      fileBytes: cached.fileBytes,
      uncached: brief(uncached),
      cached: brief(cached),
    }),
  );
} finally {
  server.send('close');
  await once(server, 'exit');
}
