// Real-browser test: bundles browser/entry.mjs, serves the database cross-origin with HTTP Range, and checks that
// DuckDB-Wasm in a worker answers the BSBM workloads with partial reads (with and without the block cache).
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';

const DATABASE = 'build/graph.duckdb';
const BUNDLE = 'build/browser/entry.js';

/** Total distinct bytes covered by a set of ranged GETs. */
function uniqueBytes(gets) {
  const intervals = gets
    .map(r =>
      r.range
        .match(/(\d+)-(\d*)/)
        .slice(1)
        .map(Number),
    )
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -1;
  for (const [a, b] of intervals) {
    if (b <= end) continue;
    total += b - Math.max(a, end + 1) + 1;
    end = b;
  }
  return total;
}

function byteRange(header, size) {
  const match = header?.match(/^bytes=(\d+)-(\d*)$/);
  return {
    ranged: Boolean(match),
    start: match ? Number(match[1]) : 0,
    end: match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1,
  };
}

/** CORS-enabled static file server with Range support that records every request. */
function dataServer(file, requests) {
  return http.createServer((req, res) => {
    if (req.url !== '/graph.duckdb') return res.writeHead(404).end();
    const { ranged, start, end } = byteRange(req.headers.range, file.length);
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Length,Content-Range,Accept-Ranges',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Last-Modified': 'Thu, 08 Oct 2026 00:00:00 GMT',
    };
    if (ranged) headers['Content-Range'] = `bytes ${start}-${end}/${file.length}`;
    const status = ranged ? 206 : 200;
    const head = req.method === 'HEAD';
    requests.push({
      method: req.method,
      range: req.headers.range ?? null,
      bytes: head ? 0 : end - start + 1,
      status,
    });
    res.writeHead(status, headers);
    res.end(head ? undefined : file.subarray(start, end + 1));
  });
}

/** Serves the test page, the bundle, and DuckDB-Wasm's dist files. */
function pageServer() {
  const html = '<!doctype html><title>Browser test</title><script type="module" src="/entry.js"></script>';
  const fileFor = url => {
    if (url === '/entry.js') return BUNDLE;
    return url.startsWith('/dist/') ? 'node_modules/@duckdb/duckdb-wasm' + url : null;
  };
  return http.createServer(async (req, res) => {
    const path = fileFor(req.url);
    if (req.url === '/') return res.setHeader('Content-Type', 'text/html').end(html);
    if (!path) return res.writeHead(404).end();
    res.setHeader('Content-Type', extname(path) === '.wasm' ? 'application/wasm' : 'text/javascript');
    res.end(await readFile(path));
  });
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function launchBrowser() {
  const { chromium } = await import('playwright');
  const executable = process.env.CHROMIUM_EXECUTABLE_PATH;
  return chromium.launch({
    ...(executable ? { executablePath: executable } : { channel: 'chrome' }),
    args: ['--no-sandbox'],
    headless: true,
  });
}

async function runWorkloads(page, { origin, workloads, cache, requests }) {
  requests.length = 0;
  const { results } = await page.evaluate(
    args => window.runWorkloads(args.origin, args.workloads, args.cache),
    {
      origin,
      workloads,
      cache,
    },
  );
  results.forEach((result, i) => {
    assert.deepEqual(result.bag, workloads[i].expected);
    assert.equal(result.sqlCalls, 1);
  });
  const gets = requests.filter(r => r.method === 'GET');
  assert.ok(gets.length > 0 && gets.every(r => r.status === 206 && r.range));
  return {
    results,
    requests: requests.length,
    gets: gets.length,
    heads: requests.length - gets.length,
    bytes: gets.reduce((n, r) => n + r.bytes, 0),
    uniqueBytes: uniqueBytes(gets),
  };
}

async function main() {
  process.env.TMPDIR = resolve('build/browser-tmp');
  await mkdir(process.env.TMPDIR, { recursive: true });
  await build({
    entryPoints: ['browser/entry.mjs'],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outfile: BUNDLE,
  });
  const file = await readFile(DATABASE);
  const requests = [];
  const servers = [dataServer(file, requests), pageServer()];
  const [dataOrigin, pageOrigin] = [await listen(servers[0]), await listen(servers[1])];
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(pageOrigin);
    await page.waitForFunction(() => typeof window.runWorkloads === 'function');
    const { workloads } = JSON.parse(await readFile('results/bsbm-32-validation.json'));
    const runs = {};
    for (const [name, cache] of [
      ['uncached', false],
      ['cached', {}],
    ]) {
      runs[name] = await runWorkloads(page, {
        origin: dataOrigin + '/graph.duckdb',
        workloads,
        cache,
        requests,
      });
    }
    assert.equal(runs.cached.bytes, runs.cached.uniqueBytes, 'cache must never refetch a byte');
    assert.ok(runs.cached.requests < runs.uncached.requests && runs.cached.bytes <= runs.uncached.bytes);
    const summary = Object.fromEntries(Object.entries(runs).map(([k, { results: _, ...rest }]) => [k, rest]));
    console.log(JSON.stringify(summary));
    await writeFile(
      'results/browser.json',
      JSON.stringify({ status: 'passed', browser: browser.version(), runs }, null, 2) + '\n',
    );
    console.log('PASS: browser workers, Wasm, four workloads, and partial HTTP reads.');
  } finally {
    await browser.close();
    servers.forEach(s => s.close());
  }
}

await main();
