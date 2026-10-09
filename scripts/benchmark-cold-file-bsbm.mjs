// Compares cold direct Turtle queries through Comunica with the converted DuckDB database.
// This intentionally excludes the repository's custom text-search workloads and runs only the twelve
// standard BSBM Explore queries.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Parser, Store, Writer } from 'n3';
import { QueryEngine } from '@comunica/query-sparql';
import { QueryEngine as FileQueryEngine } from '@comunica/query-sparql-file';
import { exploreQueries } from '../test/bsbm-explore-templates.mjs';
import { executeWithComunica, sourceContext } from '../src/query-source.mjs';
import { openGraph } from '../test/helpers.mjs';

const repetitions = Number(process.argv[2] ?? 5);
if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error('Repetitions must be positive');

const input = resolve('fixtures/bsbm-100.nt');
const turtle = resolve('build/benchmark-cold-file/bsbm-100.ttl');
const database = resolve('build/bsbm-100.duckdb');

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    medianMs: sorted[Math.floor(sorted.length / 2)],
    minMs: sorted[0],
    maxMs: sorted.at(-1),
    samplesMs: samples,
  };
}

function markdownReport(results) {
  const lines = [
    '# Cold Turtle BSBM benchmark',
    '',
    '| Query | Form | Rows | Comunica cold (ms) | DuckDB (ms) | DuckDB SQL calls |',
    '| ---: | :--- | ---: | ---: | ---: | ---: |',
  ];
  for (const result of results)
    lines.push(
      `| Q${result.id} | ${result.form} | ${result.rows} | ${Math.round(result.comunicaColdFile.medianMs)} | ${Math.round(result.duckdb.medianMs)} | ${result.duckdbSqlCalls} |`,
    );
  return lines.join('\n') + '\n';
}

async function timed(fn) {
  const started = performance.now();
  const value = await fn();
  return [value, performance.now() - started];
}

async function writeTurtleFixture() {
  const nt = await readFile(input, 'utf8');
  const quads = new Parser({ format: 'N-Triples', blankNodePrefix: '' }).parse(nt);
  const writer = new Writer({ format: 'Turtle' });
  writer.addQuads(quads);
  const output = await new Promise((resolveOutput, reject) =>
    writer.end((error, result) => (error ? reject(error) : resolveOutput(result))),
  );
  await mkdir(resolve('build/benchmark-cold-file'), { recursive: true });
  await writeFile(turtle, output);
}

async function readTurtleStore() {
  return new Store(
    new Parser({ format: 'Turtle', blankNodePrefix: '' }).parse(await readFile(turtle, 'utf8')),
  );
}

async function executeFile(query, form) {
  // A new file engine is created for every sample. File opening and Turtle parsing are part of the timed query.
  const engine = new FileQueryEngine();
  const stream =
    form === 'SELECT'
      ? await engine.queryBindings(query, { sources: [{ type: 'file', value: turtle }] })
      : await engine.queryQuads(query, { sources: [{ type: 'file', value: turtle }] });
  return stream.toArray();
}

async function warmupFileEngine() {
  const engine = new FileQueryEngine();
  const stream = await engine.queryBindings('SELECT * WHERE { ?s ?p ?o } LIMIT 1', {
    sources: [{ type: 'file', value: turtle }],
  });
  await stream.toArray();
}

async function executeDuckDB(query, form, graph) {
  if (form === 'SELECT') return executeWithComunica(query, graph.source);
  return (await new QueryEngine().queryQuads(query, sourceContext(graph.source))).toArray();
}

function termKey(term) {
  return JSON.stringify({
    termType: term.termType,
    value: term.value,
    language: term.language,
    direction: term.direction,
    datatype: term.datatype?.value,
  });
}

function resultBag(rows, form) {
  if (form === 'SELECT')
    return rows
      .map(binding =>
        JSON.stringify(
          [...binding]
            .map(([variable, term]) => [variable.value, termKey(term)])
            .sort((a, b) => a[0].localeCompare(b[0])),
        ),
      )
      .sort();
  return rows
    .map(quad =>
      JSON.stringify([
        termKey(quad.subject),
        termKey(quad.predicate),
        termKey(quad.object),
        termKey(quad.graph),
      ]),
    )
    .sort();
}

async function main() {
  await writeTurtleFixture();
  const parameterStore = await readTurtleStore();
  const queries = await exploreQueries(parameterStore);
  await warmupFileEngine();
  const graph = await openGraph(database);
  const results = [];

  try {
    for (const { id, form, query } of queries) {
      const samples = { comunicaColdFile: [], duckdb: [] };
      let rows;
      let expected;
      let statements = 0;

      for (let i = 0; i < repetitions; i++) {
        const [fileRows, fileMs] = await timed(() => executeFile(query, form));
        const before = graph.source.calls.length;
        const [duckRows, duckMs] = await timed(() => executeDuckDB(query, form, graph));
        const calls = graph.source.calls.slice(before);
        statements += calls.length;
        assert.deepEqual(resultBag(duckRows, form), resultBag(fileRows, form), `Q${id} result`);
        rows = fileRows;
        expected = duckRows;
        samples.comunicaColdFile.push(fileMs);
        samples.duckdb.push(duckMs);
      }

      results.push({
        id,
        form,
        rows: rows.length,
        resultKind: form === 'SELECT' ? 'bindings' : 'quads',
        comunicaColdFile: summarize(samples.comunicaColdFile),
        duckdb: summarize(samples.duckdb),
        duckdbSqlCalls: statements / repetitions,
        resultCheck: resultBag(expected, form).length === resultBag(rows, form).length,
      });
      console.log(
        JSON.stringify({
          id,
          form,
          rows: rows.length,
          comunicaColdFileMedianMs: Math.round(
            samples.comunicaColdFile.sort((a, b) => a - b)[Math.floor(repetitions / 2)],
          ),
          duckdbMedianMs: Math.round(samples.duckdb.sort((a, b) => a - b)[Math.floor(repetitions / 2)]),
          duckdbSqlCalls: statements / repetitions,
        }),
      );
    }

    const header = {
      benchmark: 'BSBM Explore, 100 products, direct Turtle file versus converted DuckDB',
      node: process.version,
      repetitions,
      warmupRuns: 1,
      file: turtle,
      fileBytes: (await stat(turtle)).size,
      database,
      workloads: 'Q1-Q12 only; no custom FTS workloads',
      comunicaColdFile:
        'One untimed file-engine warmup runs first; each sample then creates a fresh engine and rereads/reparses the Turtle file before querying.',
      duckdb: 'Converted database opened once before the measured runs.',
    };
    await mkdir('results', { recursive: true });
    await writeFile(
      'results/benchmark-cold-file-bsbm.json',
      JSON.stringify({ ...header, results }, null, 2) + '\n',
    );
    await writeFile('results/benchmark-cold-file-bsbm.md', markdownReport(results));
  } finally {
    graph.db.close();
  }
}

await main();
