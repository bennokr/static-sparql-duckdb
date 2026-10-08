// Times each BSBM workload on native DuckDB, DuckDB-Wasm and a plain Comunica RDF/JS reference.
import { readFile, writeFile } from 'node:fs/promises';
import { QueryEngine } from '@comunica/query-sparql';
import assert from 'node:assert/strict';
import { openGraph, storeFromFile } from '../test/helpers.mjs';
import { substituteSearchWithValues, scoreBag } from '../test/search-oracle.mjs';
import { executeWithComunica, DuckDBQuerySource } from '../src/query-source.mjs';
import { openWasm } from '../src/wasm-node.mjs';

const repetitions = Number(process.argv[2] ?? 5);
if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error('Repetitions must be positive');

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    medianMs: sorted[Math.floor(sorted.length / 2)],
    minMs: sorted[0],
    maxMs: sorted.at(-1),
    samplesMs: samples,
  };
}

async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return [value, performance.now() - start];
}

/** One timed round of a workload on all three engines; every answer is checked against the expected bag. */
async function round(workload, referenceQuery, env) {
  const { graph, wasmSource, store, engines } = env;
  const [native, nativeMs] = await timed(() =>
    executeWithComunica(workload.query, graph.source, engines.native),
  );
  const [wasm, wasmMs] = await timed(() => executeWithComunica(workload.query, wasmSource, engines.wasm));
  const [reference, referenceMs] = await timed(async () =>
    (await engines.reference.queryBindings(referenceQuery, { sources: [store] })).toArray(),
  );
  for (const rows of [native, wasm, reference]) assert.deepEqual(scoreBag(rows), workload.expected);
  return {
    native: nativeMs,
    wasm: wasmMs,
    comunicaReference: referenceMs,
    nativeSQL: graph.source.calls.at(-1).elapsedMs,
    wasmSQL: wasmSource.calls.at(-1).elapsedMs,
  };
}

async function benchmark(workload, env) {
  const referenceQuery = substituteSearchWithValues(workload.query, env.store, env.graph.manifest);
  await round(workload, referenceQuery, env); // warm-up
  const samples = {};
  for (let i = 0; i < repetitions; i++) {
    for (const [name, ms] of Object.entries(await round(workload, referenceQuery, env))) {
      (samples[name] ??= []).push(ms);
    }
  }
  return Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, summarize(v)]));
}

async function main() {
  const validation = JSON.parse(await readFile('results/bsbm-32-validation.json'));
  const graph = await openGraph('build/graph.duckdb');
  const wasm = await openWasm({ path: 'build/graph.duckdb' });
  const env = {
    graph,
    store: await storeFromFile('fixtures/bsbm-32.nt'),
    wasmSource: new DuckDBQuerySource(wasm, graph.manifest),
    engines: { native: new QueryEngine(), wasm: new QueryEngine(), reference: new QueryEngine() },
  };
  const results = [];
  const plans = [];
  try {
    for (const workload of validation.workloads) {
      const timings = await benchmark(workload, env);
      results.push({ name: workload.name, rows: workload.rows, ...timings });
      const call = graph.source.calls.at(-1);
      const explain = await graph.db.query('EXPLAIN ' + call.sql, call.params);
      plans.push({ name: workload.name, query: workload.query, sql: call.sql, params: call.params, explain });
      console.log(
        JSON.stringify({
          name: workload.name,
          rows: workload.rows,
          nativeMs: timings.native.medianMs,
          wasmMs: timings.wasm.medianMs,
          referenceMs: timings.comunicaReference.medianMs,
        }),
      );
    }
    const header = {
      node: process.version,
      wasm: wasm.db.getVersion(),
      repetitions,
      warmupRuns: 1,
      wasmInput: 'local file buffer; no HTTP latency',
      reference:
        'Comunica RDF/JS source; text candidates and scores precomputed by an independent RDF oracle (search time excluded)',
    };
    await writeFile('results/benchmark.json', JSON.stringify({ ...header, results }, null, 2) + '\n');
    await writeFile('results/sql-plans.json', JSON.stringify(plans, null, 2) + '\n');
  } finally {
    wasm.close();
    graph.db.close();
  }
}

await main();
