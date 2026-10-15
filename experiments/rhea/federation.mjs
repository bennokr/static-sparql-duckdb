// Federated Rhea <-> UniProt example queries over two static DuckDB files.
//
// usage: node experiments/rhea/federation.mjs EXAMPLES_DIR RHEA.duckdb UNIPROT.duckdb ORACLE.json OUT.json [--http [--extensions MIRROR_DIR]] [--only 12,13]
//
// Each SERVICE <uniprot> body runs on the UniProt file, the rest on the Rhea file (StaticRdfEngine.attachService).
// ORACLE.json comes from pyvkg/experiments/rhea/federation/oracle.py (one RDF store holding both datasets).
// With --http both files are served over HTTP with Range support and opened with DuckDB-Wasm, so the cost of a query
// is reported in requests and bytes per file (the Node test transport stands in for a browser).
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { StaticRdfEngine as NodeEngine } from '../../src/index.node.mjs';
import { StaticRdfEngine as Core } from '../../src/engine.mjs';
import { openWasmThread } from './wasm-thread.mjs';

const [examples, rheaDb, uniprotDb, oracleFile, outFile, ...flags] = process.argv.slice(2);
const http = flags.includes('--http');
const only = flags.includes('--only')
  ? new Set(flags[flags.lastIndexOf('--only') + 1].split(','))
  : undefined;
const UNIPROT = 'https://sparql.uniprot.org/sparql';

const canon = t =>
  t.termType === 'NamedNode'
    ? ['I', t.value]
    : t.termType === 'BlankNode'
      ? ['B', '_']
      : [
          'L',
          t.value,
          t.datatype?.value === 'http://www.w3.org/2001/XMLSchema#string' || t.language
            ? ''
            : t.datatype.value,
          t.language ?? '',
        ];
const NUMERIC = /#(integer|decimal|double|float|int|long)$/;
const looseCell = c => (c && c[0] === 'L' && NUMERIC.test(c[2]) ? ['N', String(Number(c[1]))] : c);
const bag = rows => rows.map(r => JSON.stringify(r.map(looseCell))).sort();

/** `SERVICE <iri> { ... }` -> `{ ... }` is only needed for the oracle; here the bodies are routed to the other file. */
const serviceIris = text =>
  [...text.replace(/^\s*#.*$/gm, '').matchAll(/SERVICE\s+(?:SILENT\s+)?<([^>]+)>/gi)].map(m => m[1]);

async function openEngines() {
  if (http) return openHttpEngines();
  return {
    rhea: await NodeEngine.create({ database: rheaDb }),
    uniprot: await NodeEngine.create({ database: uniprotDb }),
    close() {},
    requests: () => ({}),
  };
}

async function openHttpEngines() {
  const servers = [];
  // DuckDB-Wasm downloads the json extension on first use; MIRROR_DIR holds v<version>/wasm_<bundle>/json.duckdb_extension.wasm
  let extensionRepository;
  if (flags.includes('--extensions')) {
    const server = fork(new URL('../../test/static-dir-server.mjs', import.meta.url), [
      resolve(flags[flags.indexOf('--extensions') + 1]),
    ]);
    servers.push(server);
    extensionRepository = `http://127.0.0.1:${(await once(server, 'message'))[0].port}`;
  }
  const open = async (file, name) => {
    const server = fork(new URL('../../test/range-server.mjs', import.meta.url), [resolve(file)], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const [{ port }] = await once(server, 'message');
    servers.push(server);
    const executor = await openWasmThread(`http://127.0.0.1:${port}/graph.duckdb`, name, extensionRepository);
    return { engine: await Core.fromExecutor(executor), executor };
  };
  const [a, b] = [await open(rheaDb, 'rhea.duckdb'), await open(uniprotDb, 'uniprot.duckdb')];
  const total = (executor, field) => executor.log.reduce((n, r) => n + (field ? r[field] : 1), 0);
  return {
    rhea: a.engine,
    uniprot: b.engine,
    close: () => {
      servers.forEach(s => s.send('close'));
      return Promise.all([a.executor.close(), b.executor.close()]);
    },
    requests: () => ({
      rheaRequests: total(a.executor),
      rheaBytes: total(a.executor, 'bytes'),
      uniprotRequests: total(b.executor),
      uniprotBytes: total(b.executor, 'bytes'),
    }),
  };
}

const oracle = JSON.parse(await readFile(oracleFile, 'utf8'));

// Each query runs in a fresh process: a query that hit its deadline can leave Comunica joins running in JavaScript
// that no guard can cancel, and they would slow every later query in the same process.
if (!flags.includes('--child')) {
  const deadline = Number(process.env.Q_TIMEOUT ?? 120) * 1000;
  const numbers = Object.keys(oracle)
    .map(name => name.split('_')[0])
    .filter(n => !only || only.has(n));
  const merged = [];
  let boot;
  for (const n of numbers) {
    const part = `${outFile}.${n}.part`;
    const run = spawnSync(
      'node',
      [
        new URL(import.meta.url).pathname,
        examples,
        rheaDb,
        uniprotDb,
        oracleFile,
        part,
        ...flags,
        '--child',
        '--only',
        n,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'], timeout: deadline + 60000 },
    );
    try {
      const record = JSON.parse(await readFile(part, 'utf8'));
      boot ??= record.boot;
      merged.push(...record.results);
    } catch {
      merged.push({ query: n, status: 'crashed', info: `child exit ${run.status ?? run.signal}` });
    }
  }
  await writeFile(outFile, JSON.stringify({ http, boot, results: merged }, null, 1));
  process.exit(0);
}
const engines = await openEngines();
engines.rhea.attachService(UNIPROT, engines.uniprot);
const baseline = engines.requests();
const results = [];
for (const file of (await readdir(examples)).filter(f => f.endsWith('.ttl')).sort()) {
  const name = file.slice(0, -4);
  const expected = oracle[name];
  if (!expected || (only && !only.has(name.split('_')[0]))) continue;
  const text = (await readFile(`${examples}/${file}`, 'utf8')).match(/sh:select\s+"""([\s\S]*?)"""/)[1];
  if (!serviceIris(text).every(iri => iri === UNIPROT)) continue;
  const [r0, u0, before] = [
    engines.rhea.source.calls.length,
    engines.uniprot.source.calls.length,
    engines.requests(),
  ];
  const started = Date.now();
  const record = { query: name, oracleRows: expected.rows?.length ?? null };
  try {
    const stream = await engines.rhea.queryBindings(text);
    const rows = await stream.toArray();
    const vars = expected.vars ?? [];
    const got = rows.map(row => vars.map(v => (row.get(v) ? canon(row.get(v)) : null)));
    record.rows = rows.length;
    record.status = expected.error
      ? 'oracle-error'
      : JSON.stringify(bag(got)) === JSON.stringify(bag(expected.rows))
        ? 'match'
        : 'MISMATCH';
  } catch (e) {
    record.status = e.name === 'QueryTimeoutError' ? 'timeout' : 'error';
    record.info = String(e.message).slice(0, 200);
    const failed = [engines.rhea, engines.uniprot].flatMap(engine =>
      engine.source.calls.filter(call => call.error),
    );
    if (failed.length) record.failedSql = failed.map(call => call.sql.replace(/\s+/g, ' ').slice(0, 300));
  }
  const after = engines.requests();
  Object.assign(record, {
    ms: Date.now() - started,
    rheaStatements: engines.rhea.source.calls.length - r0,
    uniprotStatements: engines.uniprot.source.calls.length - u0,
    ...Object.fromEntries(Object.keys(after).map(k => [k, after[k] - (before[k] ?? 0)])),
  });
  results.push(record);
  console.log(
    name.slice(0, 44),
    record.status,
    record.rows ?? '',
    record.oracleRows ?? '',
    record.ms + 'ms',
    'sql',
    record.rheaStatements,
    record.uniprotStatements,
    record.info ?? '',
  );
}
await writeFile(outFile, JSON.stringify({ http, boot: baseline, results }, null, 1));
await engines.close();
process.exit(0);
