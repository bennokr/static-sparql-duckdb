// usage: node run_one_http.mjs DB.duckdb QUERY_FILE OUT_JSON   (env: EXT_DIR = json extension mirror, Q_TIMEOUT seconds)
// Like run_one.mjs, but the database is read by DuckDB-Wasm over HTTP range requests (a worker thread, a local range
// server) and the record carries the range requests made: count and bytes, for the whole file and per query.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { StaticRdfEngine as Core } from '../../src/engine.mjs';
import { openWasmThread } from './wasm-thread.mjs';

const [database, file, outFile] = process.argv.slice(2);
const servers = [];
/** Starts a helper server and returns its port (printed as {"port":N} on its stdout). */
const start = async (script, args) => {
  const server = spawn('node', [new URL(script, import.meta.url).pathname, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  servers.push(server);
  const [line] = await once(createInterface({ input: server.stdout }), 'line');
  return JSON.parse(line).port;
};
const port = await start('./range-log-server.mjs', [resolve(database)]);
const extPort = process.env.EXT_DIR
  ? await start('../../test/static-dir-server.mjs', [resolve(process.env.EXT_DIR)])
  : null;
const serverStats = async () => (await fetch(`http://127.0.0.1:${port}/__stats`)).json();
const executor = await openWasmThread(
  `http://127.0.0.1:${port}/f`,
  'graph.duckdb',
  extPort ? `http://127.0.0.1:${extPort}` : undefined,
);
const engine = await Core.fromExecutor(executor, {
  timeoutMs: Number(process.env.Q_TIMEOUT ?? 60) * 1000 - 5000,
});
const boot = await serverStats();
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const canon = t =>
  t === undefined
    ? null
    : t.termType === 'NamedNode'
      ? ['I', t.value]
      : t.termType === 'BlankNode'
        ? ['B', '_']
        : [
            'L',
            t.value,
            t.datatype?.value === XSD_STRING || t.language ? '' : (t.datatype?.value ?? ''),
            t.language ?? '',
          ];
const started = Date.now();
let rec;
try {
  const bindings = await (await engine.queryBindings(await readFile(file, 'utf8'))).toArray();
  const vars = [...new Set(bindings.flatMap(b => [...b.keys()].map(k => k.value)))];
  rec = { status: 'ok', vars, rows: bindings.map(b => vars.map(v => canon(b.get(v)))) };
} catch (e) {
  rec = {
    status: e.name === 'QueryTimeoutError' ? 'timeout' : 'error',
    info: String(e.message).slice(0, 300),
  };
}
const after = await serverStats();
Object.assign(rec, {
  ms: Date.now() - started,
  sqlStatements: engine.source.calls.length,
  fileBytes: (await stat(database)).size,
  bootBytes: boot.bytes,
  requests: after.requests - boot.requests,
  bytes: after.bytes - boot.bytes,
  uniqueBytes: after.uniqueBytes - boot.uniqueBytes, // approximate: a range already read while opening counts again
});
await writeFile(outFile, JSON.stringify(rec));
servers.forEach(server => server.kill()); // they share stderr with the driver, which waits for it to close
process.exit(0);
