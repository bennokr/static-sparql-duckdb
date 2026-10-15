// A SQL endpoint over DuckDB-Wasm for other languages: one JSON request per line on stdin, one JSON response per line
// on stdout. Request {sql, params}; response {columns, rows} or {error}. The database is read by DuckDB-Wasm in a worker
// thread over HTTP range requests, as in a browser.
// usage: node wasm-sql-bridge.mjs URL
import { createInterface } from 'node:readline';
import { openWasmThread } from './wasm-thread.mjs';

const executor = await openWasmThread(process.argv[2], 'graph.duckdb');
process.stdout.write(JSON.stringify({ ready: true }) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { sql, params } = JSON.parse(line);
  try {
    process.stdout.write(JSON.stringify(await executor.query(sql, params ?? [], true)) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String(error.message).slice(0, 500) }) + '\n');
  }
}
await executor.close();
