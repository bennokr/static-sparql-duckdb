// Runs the W3C SPARQL evaluation tests (query + data + expected SELECT/ASK results) through the claims engine, with the test's
// data loaded as claims. Only what the claim tables can say is run: default graph, no blank nodes, no triple
// terms (the claim tables name a reifier by its claim and have no triple term as an ordinary object); the rest is a counted skip.
//   node scripts/w3c.mjs [manifest ...]       default: sparql11 query manifest and the sparql12 manifest
// Needs test/w3c/rdf-tests (git clone --depth 1 --filter=blob:none --sparse https://github.com/w3c/rdf-tests; sparse-checkout sparql).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Parser, Store } from 'n3';
import { QueryEngine } from '@comunica/query-sparql';
import { KeysInitQuery } from '@comunica/context-entries';
import { openNative } from '../src/native.mjs';
import { claimsEngine, claimsViewsEngine } from '../src/claims-layout.mjs';
import { SparqlXmlParser } from 'sparqlxml-parse';
import { Readable } from 'node:stream';

const root = new URL('../test/w3c/rdf-tests/sparql/', import.meta.url);
const MF = 'http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#', QT = 'http://www.w3.org/2001/sw/DataAccess/tests/test-query#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const TIMEOUT = Number(process.env.W3C_TIMEOUT_MS ?? 10000);

const parse = async (url, format) => new Parser({ baseIRI: url.href, format }).parse(await readFile(url, 'utf8'));
const list = (store, head) => { const out = []; for (let n = head; n && n.value !== RDF + 'nil'; n = store.getObjects(n, RDF + 'rest')[0]) out.push(store.getObjects(n, RDF + 'first')[0]); return out; };
const object = (store, s, p) => store.getObjects(s, p)[0];

// Every evaluation test of a manifest and the manifests it includes.
async function* tests(url, seen = new Set()) {
  if (seen.has(url.href)) return; seen.add(url.href);
  const store = new Store(await parse(url, 'text/turtle')), manifest = store.getSubjects(RDF + 'type', MF + 'Manifest')[0];
  for (const inc of list(store, object(store, manifest, MF + 'include'))) yield* tests(new URL(inc.value), seen);
  for (const entry of list(store, object(store, manifest, MF + 'entries'))) {
    if (object(store, entry, RDF + 'type')?.value !== MF + 'QueryEvaluationTest') continue;
    const action = object(store, entry, MF + 'action'), result = object(store, entry, MF + 'result');
    yield { id: entry.value, dir: url.pathname.split('/').slice(-2, -1)[0], name: object(store, entry, MF + 'name')?.value,
      query: object(store, action, QT + 'query')?.value, data: object(store, action, QT + 'data')?.value,
      graphData: store.getObjects(action, QT + 'graphData').length > 0, result: result?.value };
  }
}

// Expected results: SPARQL JSON or XML, as canonical strings, or null when a blank node makes them incomparable.
const canon = (type, value, datatype, lang) => type === 'uri' ? 'U:' + value : type === 'bnode' ? null : lang ? `L:${value}@${lang.toLowerCase()}` : `L:${value}|${datatype ?? XSD_STRING}`;
async function expected(url) {
  const text = await readFile(url, 'utf8');
  if (url.pathname.endsWith('.srj')) {
    const j = JSON.parse(text);
    if ('boolean' in j) return { boolean: j.boolean };
    return { rows: j.results.bindings.map(b => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, canon(v.type, v.value, v.datatype, v['xml:lang'])]))) };
  }
  const parser = new SparqlXmlParser();
  try { return { boolean: await parser.parseXmlBooleanStream(Readable.from([text])) }; }
  catch {
    const rows = [];
    for await (const binding of parser.parseXmlResultsStream(Readable.from([text]))) rows.push(binding);
    return { rows: rows.map(b => Object.fromEntries(Object.entries(b).map(([name, term]) => [name, term.termType === 'NamedNode' ? 'U:' + term.value : term.termType === 'Literal' ? canon('literal', term.value, term.datatype.value, term.language) : null]))) }; }
}
const actual = (b) => Object.fromEntries([...b].map(([k, v]) => [k.value, v.termType === 'NamedNode' ? 'U:' + v.value : v.termType === 'Literal' ? (v.language ? `L:${v.value}@${v.language.toLowerCase()}` : `L:${v.value}|${v.datatype.value}`) : null]));
const key = row => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));

// The test's data as claims: terms from 2^31, one asserted claim per triple (source 1), a language-tagged literal a term with its language.
async function load(quads) {
  const db = await openNative(':memory:'), ids = new Map(), terms = [], q = s => `'${s.replaceAll("'", "''")}'`;
  const id = t => {
    const k = t.termType + t.value + (t.datatype?.value ?? '') + (t.language ?? '');
    if (!ids.has(k)) {
      ids.set(k, 2147483649 + ids.size);
      terms.push(t.termType === 'NamedNode' ? `(${ids.get(k)}, 'iri', ${q(t.value)}, NULL, NULL)`
        : `(${ids.get(k)}, 'literal', ${q(t.value)}, ${q(t.datatype.value)}, ${t.language ? q(t.language) : 'NULL'})`);
    }
    return ids.get(k);
  };
  const claims = quads.map(t => `(${id(t.subject)}, ${id(t.predicate)}, ${id(t.object)}, 1, 0, 'asserted', 1, NULL)`);
  await db.exec(`CREATE TABLE term(id BIGINT, kind VARCHAR, lex VARCHAR, datatype VARCHAR, language VARCHAR);
    CREATE TABLE claim(s BIGINT, p BIGINT, o BIGINT, source INTEGER, k INTEGER, kind VARCHAR, polarity TINYINT, probability DOUBLE);
    CREATE TABLE annotation(s BIGINT, p BIGINT, o BIGINT, source INTEGER, k INTEGER, ap BIGINT, ao BIGINT);${terms.length ? `INSERT INTO term VALUES ${terms.join(',')};` : ''}${claims.length ? `INSERT INTO claim VALUES ${claims.join(',')};` : ''}`);
  return db;
}

const withTimeout = (promise, ms) => { let timer; return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer)); };

async function run(test) {
  const skip = reason => ({ status: 'skip', reason });
  if (!test.query || !test.result) return skip('no query or result');
  if (test.graphData) return skip('named graphs');
  if (!/\.(srx|srj)$/.test(test.result)) return skip('result is not SELECT/ASK');
  let quads = [];
  if (test.data) {
    try { quads = await parse(new URL(test.data), test.data.endsWith('.nt') ? 'N-Triples' : 'text/turtle'); } catch { return skip('data does not parse as RDF 1.1'); }
    if (quads.some(t => t.graph.termType !== 'DefaultGraph')) return skip('named graphs');
    if (quads.some(t => [t.subject, t.object].some(x => x.termType === 'BlankNode'))) return skip('blank nodes in the data');
    if (quads.some(t => t.object.termType === 'Quad')) return skip('triple terms in the data');
  }
  const want = await expected(new URL(test.result));
  if (want.rows?.some(r => Object.values(r).includes(null))) return skip('blank nodes in the result');
  const sparql = await readFile(new URL(test.query), 'utf8'), db = await load(quads);
  try {
    const engine = await (process.env.LAYOUT === 'views' ? claimsViewsEngine : claimsEngine)(db, {}, { reifiers: false });
    const context = engine.context.set(KeysInitQuery.baseIRI, test.query);
    if ('boolean' in want) {
      const got = await withTimeout(engine.comunica.queryBoolean(sparql, context), TIMEOUT);
      return got === want.boolean ? { status: 'pass' } : { status: 'fail', reason: `ASK gave ${got}` };
    }
    const stream = await withTimeout(engine.comunica.queryBindings(sparql, context), TIMEOUT);
    const got = (await withTimeout(stream.toArray(), TIMEOUT)).map(actual);
    if (got.some(r => Object.values(r).includes(null))) return { status: 'fail', reason: 'unexpected blank node in the answer' };
    const ordered = /order\s+by/i.test(sparql), a = got.map(key), w = want.rows.map(key);
    const same = rows => ordered ? rows.join('\n') === w.join('\n') : rows.slice().sort().join('\n') === w.slice().sort().join('\n');
    if (same(a)) return { status: 'pass', fallbacks: engine.source.fallbacks.length };
    // Comunica over a plain in-memory store, as a reference: if it differs from the expected result too, the difference is not the compiler's
    const reference = (await (await new QueryEngine().queryBindings(sparql, { sources: [new Store(quads)], baseIRI: test.query })).toArray()).map(actual).map(key);
    return { status: 'fail', reason: `${a.length} rows, expected ${w.length}`, reference: same(reference) ? 'pass' : 'fail', fallbacks: engine.source.fallbacks.map(f => f.reason) };
  } catch (e) {
    return { status: e.message === 'timeout' ? 'timeout' : 'error', reason: e.message.slice(0, 120), at: e.stack?.split('\n').slice(1, 3).map(s => s.trim()).join(' <- ') };
  } finally { db.close(); }
}

const args = process.argv.slice(2), regression = args.includes('--regression');
const expectations = JSON.parse(await readFile(new URL('../test/w3c/expectations.json', import.meta.url)));
const manifests = regression ? expectations.groups.map(g => new URL(`sparql11/${g}/manifest.ttl`, root)) :
  args.length ? args.map(m => new URL(m, pathToFileURL(process.cwd() + '/'))) :
  [new URL('sparql11/manifest-sparql11-query.ttl', root), new URL('sparql12/manifest.ttl', root)];
const results = {}, summary = {};
for (const m of manifests) for await (const test of tests(m)) {
  let outcome = await run(test);
  if (regression && expectations.errors[test.id]) {
    outcome = outcome.status === 'error' && outcome.reason === expectations.errors[test.id]
      ? { ...outcome, status: 'xfail' } : { ...outcome, status: 'fail', reason: 'known parser failure changed; review its expectation' };
  }
  if (regression && outcome.status === 'skip' && expectations.skips[test.id] !== outcome.reason)
    outcome = { status: 'fail', reason: `unregistered skip: ${outcome.reason}` };
  const r = results[test.id] = { dir: test.dir, ...outcome };
  const s = summary[test.dir] ??= { pass: 0, fail: 0, error: 0, timeout: 0, skip: 0, xfail: 0 };
  s[r.status]++;
}
const total = Object.values(summary).reduce((a, s) => { for (const k in s) a[k] = (a[k] ?? 0) + s[k]; return a; }, {});
for (const [dir, s] of Object.entries(summary)) console.log(`${dir.padEnd(22)} ${Object.entries(s).map(([k, v]) => `${k} ${v}`).join('  ')}`);
console.log(`TOTAL ${Object.entries(total).map(([k, v]) => `${k} ${v}`).join('  ')}`);
await mkdir(fileURLToPath(new URL('../results/', import.meta.url)), { recursive: true });
await writeFile(fileURLToPath(new URL('../results/w3c.json', import.meta.url)), JSON.stringify({ revision: expectations.revision, summary, results }, null, 1));
const missingCases = regression && Object.keys(results).length !== expectations.caseCount;
process.exitCode = missingCases || total.fail || total.error || total.timeout ? 1 : 0;
