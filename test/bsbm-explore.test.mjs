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
