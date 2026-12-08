// Real-browser run of the claims engine on the site claims-site.mjs wrote: DuckDB-Wasm in a worker reads the release's Parquet files by
// HTTP Range requests and answers SPARQL 1.2 queries.   node scripts/claims-browser-test.mjs SITE_DIR
import { writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { staticServer } from './static-server.mjs';
import { openNative } from '../src/native.mjs';

const site = process.argv[2];
if (!site) throw new Error('Usage: node scripts/claims-browser-test.mjs SITE_DIR');
await writeFile(`${site}/probe.html`, `<!doctype html><meta charset=utf-8><script type=module>
  import { openClaims } from './claims.js';
  const manifest = await (await fetch('claims.json')).json();
  const started = performance.now(), claims = await openClaims({ base: location.href, ...manifest });
  window.opened = performance.now() - started;
  window.run = async sparql => {
    const t = performance.now(), result = await claims.comunica.query(sparql, claims.context);
    const rows = result.resultType === 'bindings' ? (await (await result.execute()).toArray()).map(b => Object.fromEntries([...b].map(([k, v]) => [k.value, v.termType === 'Quad' ? '<<' + v.subject.value + ' ' + v.predicate.value + ' ' + v.object.value + '>>' : v.value]))) : result.resultType;
    return { rows, ms: performance.now() - t, fallbacks: claims.source.fallbacks.length, statements: claims.source.calls.length };
  };
  window.ready = true;
</script>`);
// What the site's own files say, by SQL, for the queries to be compared with.
const db = await openNative(':memory:');
const estimates = String((await db.query(`SELECT count(*) AS n FROM read_parquet('${site}/kb/claim-*.parquet') c JOIN read_parquet('${site}/kb/term.parquet') t ON t.id = c.p
  WHERE t.lex = 'http://schema.org/memberOf' AND c.probability < 0.5`))[0].n);
db.close();
assert.ok(Number(estimates) > 2000, `the release has ${estimates} estimates of memberOf under one half`);
const server = staticServer(site);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const { chromium } = await import('playwright');
const executable = process.env.CHROMIUM_EXECUTABLE_PATH;
const browser = await chromium.launch({ ...(executable ? { executablePath: executable } : { channel: 'chrome' }), args: ['--no-sandbox'], headless: true });
const context = await browser.newContext(), page = await context.newPage();
const ranges = [];
context.on('response', r => { if (r.url().includes('.parquet')) ranges.push({ range: r.request().headers().range, bytes: Number(r.headers()['content-length'] ?? 0) }); });
page.on('pageerror', e => console.log('page error', e.message));
await page.goto(`${origin}/probe.html`);
await page.waitForFunction('window.ready', null, { timeout: 120000 });
console.log(`opened in ${Math.round(await page.evaluate('window.opened'))} ms`);
const P = 'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX ed: <urn:pc:ed:> PREFIX schema: <http://schema.org/> ';
const ESTIMATE = '?r rdf:reifies <<( ?s schema:memberOf ?o )>> ; ed:tripleProbability ?p . FILTER(?p < 0.5)';  // a peer negation
const queries = [
  ['peer negations, with labels', `SELECT ?sl ?ol ?p WHERE { ${ESTIMATE} ?s rdfs:label ?sl . ?o rdfs:label ?ol } LIMIT 3`, rows => rows.length === 3],
  ['a label', `SELECT ?s WHERE { ?s rdfs:label "Paris"@en }`, rows => rows.some(r => r.s.endsWith('/Q90'))],
  ['count of the peer negations', `SELECT (COUNT(*) AS ?n) WHERE { ${ESTIMATE} }`, rows => rows[0].n === estimates],
  ['average probability, typed', `SELECT (AVG(?p) AS ?a) WHERE { ${ESTIMATE} }`, rows => Number(rows[0].a) > 0 && Number(rows[0].a) < 0.5],
  ['not in the base graph', `SELECT ?s WHERE { ${ESTIMATE} FILTER NOT EXISTS { ?s schema:memberOf ?o } } LIMIT 2000`, rows => rows.length === 2000],
];
for (const [name, query, ok] of queries) {
  const { rows, ms, fallbacks, statements } = await page.evaluate(q => window.run(q), P + query);
  assert.ok(ok(rows), `${name}: ${JSON.stringify(rows).slice(0, 300)}`);
  console.log(`ok   ${name}: ${rows.length} rows in ${Math.round(ms)} ms, ${statements} statements so far, ${fallbacks} fallbacks`);
}
const bytes = ranges.reduce((n, r) => n + r.bytes, 0);
console.log(`${ranges.length} requests for Parquet (${ranges.filter(r => r.range).length} ranged), ${(bytes / 1e6).toFixed(1)} MB read`);
await browser.close();
server.close();
process.exit(0);
