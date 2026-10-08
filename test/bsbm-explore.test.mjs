import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph, storeFromFile, reference, run, bag } from './helpers.mjs';

const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const HEAD = `PREFIX bsbm: <${B}>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX dc: <http://purl.org/dc/elements/1.1/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\n`;

// Real BSBM Explore queries (bsbmtools v0.2, queries/explore/query1.txt and query10.txt) with substituted parameters.
function q1(store) {
  const objects = (s, p) => store.getObjects(s, p, null);
  const product = store.getSubjects(B + 'productFeature', null, null).find(s => objects(s, B + 'productFeature').length >= 2 && objects(s, B + 'productPropertyNumeric1').length);
  const [f1, f2] = objects(product, B + 'productFeature'), type = objects(product, RDF_TYPE)[0];
  const x = Number(objects(product, B + 'productPropertyNumeric1')[0].value) - 1;
  return HEAD + `SELECT DISTINCT ?product ?label WHERE {
    ?product rdfs:label ?label . ?product a <${type.value}> .
    ?product bsbm:productFeature <${f1.value}> . ?product bsbm:productFeature <${f2.value}> .
    ?product bsbm:productPropertyNumeric1 ?value1 . FILTER (?value1 > ${x})
  } ORDER BY ?label LIMIT 10`;
}
function q10(store) {
  const offer = store.getSubjects(B + 'product', null, null).find(o => store.getObjects(o, B + 'validTo', null).length);
  const product = store.getObjects(offer, B + 'product', null)[0];
  const vendor = store.getObjects(offer, B + 'vendor', null)[0];
  const country = store.getObjects(vendor, B + 'country', null)[0];
  return HEAD + `SELECT DISTINCT ?offer ?price WHERE {
    ?offer bsbm:product <${product.value}> . ?offer bsbm:vendor ?vendor . ?offer dc:publisher ?vendor .
    ?vendor bsbm:country <${country.value}> . ?offer bsbm:deliveryDays ?deliveryDays . FILTER (?deliveryDays <= 10)
    ?offer bsbm:price ?price . ?offer bsbm:validTo ?date . FILTER (?date > "2000-01-01T00:00:00"^^xsd:dateTime)
  } ORDER BY xsd:double(str(?price)) LIMIT 10`;
}

for (const products of [32, 100]) test(`BSBM ${products}: Explore Q1 and Q10 are fully pushed down and match the RDF reference`, async () => {
  const graph = await openGraph(products === 32 ? 'build/graph.duckdb' : `build/bsbm-${products}.duckdb`);
  const store = await storeFromFile(`fixtures/bsbm-${products}.nt`);
  try {
    for (const [name, query, key] of [['Q1', q1(store), 'label'], ['Q10', q10(store), 'price']]) {
      const before = graph.source.calls.length;
      const rows = await run(query, graph.source), expected = await reference(query, store);
      assert.ok(rows.length > 0, `${name} must be nonempty`);
      assert.equal(graph.source.calls.length - before, 1, `${name} must be one DuckDB statement`);
      assert.match(graph.source.calls.at(-1).sql, /DISTINCT[\s\S]*ORDER BY/);
      // Ties may be broken differently under LIMIT, so compare the ordered sort keys, and the whole bag when untied.
      assert.deepEqual(rows.map(r => r.get(key).value), expected.map(r => r.get(key).value), `${name} order`);
      const keys = rows.map(r => r.get(key).value);
      if (new Set(keys).size === keys.length) assert.deepEqual(bag(rows), bag(expected), `${name} rows`);
    }
  } finally { graph.db.close(); }
});

test('ORDER BY plain literal, DISTINCT + ORDER BY, and the guards around them', async () => {
  const graph = await openGraph('build/graph.duckdb');
  const store = await storeFromFile('fixtures/bsbm-32.nt');
  try {
    // Comunica's in-memory ORDER BY uses locale collation (localeCompare); the pushed-down order is Unicode codepoint
    // order (SQL binary collation). The oracle below is explicit codepoint order over the unordered reference rows.
    const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    const labels = async q => (await reference(q, store)).map(r => r.get('label').value);
    const all = await labels(HEAD + 'SELECT ?label WHERE {?product rdfs:label ?label}');
    for (const [q, expected] of [
      [HEAD + 'SELECT ?product ?label WHERE {?product rdfs:label ?label} ORDER BY DESC(?label) LIMIT 7', [...all].sort(cmp).reverse().slice(0, 7)],
      [HEAD + 'SELECT DISTINCT ?label WHERE {?s rdfs:label ?label} ORDER BY ?label', [...new Set(all)].sort(cmp)],
    ]) {
      const before = graph.source.calls.length;
      const rows = await run(q, graph.source);
      assert.equal(graph.source.calls.length - before, 1);
      assert.deepEqual(rows.map(r => r.get('label').value), expected);
    }
    // Unsupported inside the advertised operations: fail explicitly instead of returning wrong rows.
    await assert.rejects(run(HEAD + 'SELECT DISTINCT ?product WHERE {?product rdfs:label ?label} ORDER BY ?label LIMIT 3', graph.source), /non-projected/);
    await assert.rejects(run(HEAD + 'SELECT ?feature WHERE {?s bsbm:productFeature ?feature} ORDER BY ?feature', graph.source), /configured predicate/);
  } finally { graph.db.close(); }
});

test('collation option: ORDER BY matches Comunica locale order; invalid names are rejected', async () => {
  const { DuckDBQuerySource } = await import('../src/query-source.mjs');
  const graph = await openGraph('build/graph.duckdb');
  const store = await storeFromFile('fixtures/bsbm-32.nt');
  try {
    const source = new DuckDBQuerySource(graph.db, graph.manifest, { collation: 'en' });
    for (const q of [
      HEAD + 'SELECT ?label WHERE {?product rdfs:label ?label} ORDER BY DESC(?label) LIMIT 9',
      HEAD + 'SELECT DISTINCT ?label WHERE {?s rdfs:label ?label} ORDER BY ?label',
    ]) {
      const rows = await run(q, source), expected = await reference(q, store);
      assert.equal(source.calls.length > 0, true);
      assert.deepEqual(rows.map(r => r.get('label').value), expected.map(r => r.get('label').value));
    }
    const bad = new DuckDBQuerySource(graph.db, graph.manifest, { collation: 'en"; DROP TABLE terms; --' });
    await assert.rejects(run(HEAD + 'SELECT ?label WHERE {?s rdfs:label ?label} ORDER BY ?label', bad), /collation/);
  } finally { graph.db.close(); }
});

// BSBM Explore Q4 (UNION of two feature/numeric conjunctions, DISTINCT, ORDER BY ?label, OFFSET 5 LIMIT 10).
function q4(store) {
  const typeOf = p => store.getObjects(p, RDF_TYPE, null)[0].value;
  const products = store.getSubjects(B + 'productPropertyNumeric1', null, null);
  const byType = new Map();
  for (const p of products) byType.set(typeOf(p), (byType.get(typeOf(p)) ?? 0) + 1);
  const type = [...byType].sort((a, b) => b[1] - a[1])[0][0]; // most populated product type, so OFFSET 5 still leaves rows
  const ofType = products.filter(p => typeOf(p) === type);
  const counts = new Map();
  for (const p of ofType) for (const f of store.getObjects(p, B + 'productFeature', null)) counts.set(f.value, (counts.get(f.value) ?? 0) + 1);
  const [f1, f2] = [...counts].sort((a, b) => b[1] - a[1]).map(([f]) => f);
  const branch = (fa, fb, prop, bound, op) => `{ ?product rdfs:label ?label . ?product rdf:type <${type}> .
      ?product bsbm:productFeature <${fa}> . ?product bsbm:productFeature <${fb}> .
      ?product bsbm:productPropertyTextual1 ?propertyTextual . ?product bsbm:${prop} ?p . FILTER (?p ${op} ${bound}) }`;
  return HEAD + `SELECT DISTINCT ?product ?label ?propertyTextual WHERE {
    ${branch(f1, f1, 'productPropertyNumeric1', 0, '>')} UNION ${branch(f1, f2, 'productPropertyNumeric2', 0, '>')}
  } ORDER BY ?label OFFSET 5 LIMIT 10`;
}

for (const products of [32, 100]) test(`BSBM ${products}: Explore Q4 (UNION) is one DuckDB statement and matches the RDF reference`, async () => {
  const graph = await openGraph(products === 32 ? 'build/graph.duckdb' : `build/bsbm-${products}.duckdb`);
  const store = await storeFromFile(`fixtures/bsbm-${products}.nt`);
  try {
    const query = q4(store), before = graph.source.calls.length;
    const rows = await run(query, graph.source), expected = await reference(query, store);
    assert.ok(rows.length > 0, 'Q4 must be nonempty');
    assert.equal(graph.source.calls.length - before, 1);
    assert.match(graph.source.calls.at(-1).sql, /UNION ALL/);
    assert.deepEqual(rows.map(r => r.get('label').value), expected.map(r => r.get('label').value));
    const labels = rows.map(r => r.get('label').value);
    if (new Set(labels).size === labels.length) assert.deepEqual(bag(rows), bag(expected));
  } finally { graph.db.close(); }
});

test('UNION: variables missing from a branch stay unbound; shapes outside the contract fail explicitly', async () => {
  const graph = await openGraph('build/graph.duckdb');
  const store = await storeFromFile('fixtures/bsbm-32.nt');
  try {
    const q = HEAD + `SELECT ?s ?label ?feature WHERE { { ?s rdfs:label ?label } UNION { ?s bsbm:productFeature ?feature } } LIMIT 100000`;
    const rows = await run(q, graph.source), expected = await reference(q, store);
    assert.deepEqual(bag(rows), bag(expected));
    assert.ok(rows.some(r => !r.has('label')) && rows.some(r => !r.has('feature')));
    await assert.rejects(run(HEAD + `SELECT ?s WHERE { { ?s rdfs:label ?l } UNION { ?s bsbm:productFeature ?f } FILTER(?s != <urn:x>) }`, graph.source), /UNION/);
  } finally { graph.db.close(); }
});
