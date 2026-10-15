// usage: node run_one_http.mjs DB.duckdb QUERY_FILE OUT_JSON   (env: EXT_DIR = json extension mirror, Q_TIMEOUT seconds)
// Like run_one.mjs, but the database is read by DuckDB-Wasm over HTTP range requests (a worker thread, a local range
// server) and the record carries the range requests made: count and bytes, for the whole file and per query.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { StaticRdfEngine as Core } from '../../src/engine.mjs';
import { openWasmThread } from './wasm-thread.mjs';

const [database, file, outFile] = process.argv.slice(2);
const servers = [];
const start = async (script, args) => {
  const server = fork(new URL(script, import.meta.url), args, {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  servers.push(server);
  return (await once(server, 'message'))[0].port;
};
const port = await start('../../test/range-server.mjs', [resolve(database)]);
const extPort = process.env.EXT_DIR
  ? await start('../../test/static-dir-server.mjs', [resolve(process.env.EXT_DIR)])
  : null;
const executor = await openWasmThread(
  `http://127.0.0.1:${port}/graph.duckdb`,
  'graph.duckdb',
  extPort ? `http://127.0.0.1:${extPort}` : undefined,
);
const engine = await Core.fromExecutor(executor, {
  timeoutMs: Number(process.env.Q_TIMEOUT ?? 60) * 1000 - 5000,
});
const boot = executor.log.length;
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
const queryLog = executor.log.slice(boot);
Object.assign(rec, {
  ms: Date.now() - started,
  sqlStatements: engine.source.calls.length,
  fileBytes: (await stat(database)).size,
  bootBytes: executor.log.slice(0, boot).reduce((n, r) => n + r.bytes, 0),
  requests: queryLog.length,
  bytes: queryLog.reduce((n, r) => n + r.bytes, 0),
});
await writeFile(outFile, JSON.stringify(rec));
servers.forEach(server => server.kill()); // they share stderr with the driver, which waits for it to close
process.exit(0);
