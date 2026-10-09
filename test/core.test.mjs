import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { convert } from '../src/convert.mjs';
import { compile, UnsupportedAlgebraError } from '../src/compiler/index.mjs';
import { translate } from 'sparqlalgebrajs';
import { encodeTerm, decodeTerm, factory, XSD } from '../src/terms.mjs';
import { PREFIXES, workloads } from '../src/workloads.mjs';
import { openGraph, storeFromFile, reference, run, bag, serialized } from './helpers.mjs';
let graph, store, config;
before(async () => {
  config = JSON.parse(await readFile('config/bsbm.json'));
  config.filters.integer.push('urn:ex:big', 'urn:ex:value');
  config.filters.boolean = ['urn:ex:active'];
  config.filters.numeric.push('urn:ex:floatValue', 'urn:ex:doubleValue');
  const report = await convert({
    input: 'test/data/semantics.ttl',
    output: 'build/semantics.duckdb',
    config,
  });
  await writeFile('results/semantics-conversion.json', JSON.stringify(report, null, 2));
  graph = await openGraph('build/semantics.duckdb');
  store = await storeFromFile('test/data/semantics.ttl');
});
after(() => graph?.db.close());
async function equalReference(q, ordered = false) {
  const start = graph.source.calls.length;
  const actual = await run(q, graph.source),
    expected = await reference(q, store);
  assert.deepEqual(
    ordered ? serialized(actual) : bag(actual),
    ordered ? serialized(expected) : bag(expected),
  );
  assert.equal(
    graph.source.calls.length - start,
    1,
    'supported query must execute exactly one DuckDB SQL statement',
  );
  return actual;
}
test('lossless RDF term dictionary round trip', () => {
  for (const term of [
    factory.namedNode('urn:x'),
    factory.blankNode('b1'),
    factory.literal('a"b\\c\nline'),
    factory.literal('', 'en'),
    factory.literal('01', factory.namedNode(XSD + 'integer')),
  ])
    assert.ok(decodeTerm(encodeTerm(term)).equals(term));
});
test('RDF is a set; original lexical forms and languages survive', async () => {
  assert.equal(graph.manifest.duplicateTriples, 1);
  await equalReference(PREFIXES + 'SELECT ?s ?label WHERE {?s rdfs:label ?label}');
  const rows = await equalReference(
    PREFIXES +
      'SELECT ?p ?v WHERE {?p bsbm:productPropertyNumeric1 ?v FILTER(?v>=100 && ?v<500)} ORDER BY ?v',
    true,
  );
  assert.equal(rows[0].get('v').value, '0100');
});
test('all RDF triples round-trip, including blank nodes and escaped literal text', async () => {
  const rows = await equalReference('SELECT ?s ?p ?o WHERE {?s ?p ?o}');
  assert.equal(rows.length, store.size);
});
test('shared variables, repeated variables, constants, and bag multiplicity', async () => {
  await equalReference(
    PREFIXES + 'SELECT ?p ?label WHERE {?p rdfs:label ?label; bsbm:productFeature ?feature}',
  );
  await equalReference(PREFIXES + 'SELECT ?s WHERE {?s ex:link ?s}');
  await equalReference(PREFIXES + 'SELECT ?s WHERE {?s ex:value "01"^^xsd:integer}');
  await equalReference(PREFIXES + 'SELECT ?p WHERE {?p bsbm:productFeature ex:feature1}');
});
test('integer comparisons are exact beyond the JS safe-integer range (independent BigInt oracle)', async () => {
  // Comunica 5.4.1's in-memory evaluator rounds these integers through JS Number.
  // It is not a sound oracle for this case; expected membership is computed with BigInt.
  const rows = await run(
    PREFIXES + 'SELECT ?s ?v WHERE {?s ex:big ?v FILTER(?v>9007199254740992)}',
    graph.source,
  );
  const expected = [...store.match(null, factory.namedNode('urn:ex:big'), null)]
    .filter(q => BigInt(q.object.value) > 9007199254740992n)
    .map(q => q.subject.value);
  assert.deepEqual(
    rows.map(b => b.get('s').value),
    expected,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].get('v').value, '9007199254740993');
});
test('floating values use IEEE precision and SPARQL numeric promotion', async () => {
  assert.equal(Math.fround(16777217), 16777216);
  const rows = await run(
    PREFIXES + 'SELECT ?s ?v WHERE {?s ex:floatValue ?v FILTER(?v=16777216)}',
    graph.source,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].get('v').value, '16777217');
  await equalReference(PREFIXES + 'SELECT ?s ?v WHERE {?s ex:doubleValue ?v FILTER(?v>=0.1 && ?v<0.2)}');
  assert.equal(
    Number((await graph.db.query('SELECT value FROM numeric_values ORDER BY value DESC'))[0].value),
    16777216,
  );
});
test('decimal price, integer delivery, DATE bounds, ordering and LIMIT push down together', async () => {
  const rows = await equalReference(workloads().cheapOffers, true);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].get('price').value, '19.99');
  const call = graph.source.calls.at(-1);
  assert.match(call.sql, /decimal_values/);
  assert.match(call.sql, /integer_values/);
  assert.match(call.sql, /date_values/);
  assert.match(call.sql, /ORDER BY/);
  assert.match(call.sql, /LIMIT 20/);
  const explain = await graph.db.query('EXPLAIN ' + call.sql, call.params);
  assert.match(JSON.stringify(explain), /JOIN/);
});
test('boolean filters and OR / NOT preserve filter semantics', async () => {
  await equalReference(
    PREFIXES + 'SELECT ?s ?active WHERE {?s ex:active ?active FILTER(?active=true || !(?active=false))}',
  );
});
test('language and datatype functions push down', async () => {
  await equalReference(
    PREFIXES + 'SELECT ?s ?label WHERE {?s rdfs:label ?label FILTER(lang(?label)="en")} ORDER BY ?s',
    true,
  );
  await equalReference(
    PREFIXES + 'SELECT ?s WHERE {?s rdfs:label ?label FILTER(langMatches(lang(?label),"EN"))}',
  );
  await equalReference(
    PREFIXES + 'SELECT ?s WHERE {?s rdfs:label ?label FILTER(datatype(?label)=xsd:string)}',
  );
});
test('SQL parameters protect RDF and text constants', async () => {
  await equalReference(PREFIXES + 'SELECT ?s WHERE {?s ex:payload "x\' OR TRUE --"}');
  const call = graph.source.calls.at(-1);
  assert.ok(!call.sql.includes('OR TRUE --'));
  assert.ok(call.params.some(p => p.includes('OR TRUE --')));
  const count = await graph.db.query('SELECT count(*) AS n FROM triples');
  assert.equal(Number(count[0].n), graph.manifest.counts.triples);
});
test('empty results, zero LIMIT, OFFSET, projection and DISTINCT', async () => {
  await equalReference(PREFIXES + 'SELECT ?s WHERE {?s ex:missing ex:none}');
  await equalReference(PREFIXES + 'SELECT ?s WHERE {?s rdfs:label ?v} LIMIT 0');
  await equalReference(
    PREFIXES + 'SELECT ?s ?v WHERE {?s bsbm:productPropertyNumeric1 ?v} ORDER BY ?v LIMIT 2 OFFSET 1',
    true,
  );
  await equalReference(PREFIXES + 'SELECT DISTINCT ?feature WHERE {?s bsbm:productFeature ?feature}');
});
test('prefix search stays local, uses eligible FTS fields, and preserves RDF join multiplicity', async () => {
  const before = graph.source.calls.length;
  const rows = await run(workloads().prefixJoin, graph.source);
  assert.equal(graph.source.calls.length - before, 1);
  assert.equal(rows.length, 5);
  assert.equal(rows.filter(r => r.get('product').value === 'urn:ex:camera').length, 4);
  assert.ok(rows.every(r => r.get('score').datatype.value === XSD + 'double'));
  const call = graph.source.calls.at(-1);
  assert.match(call.sql, /fts_main_search_documents\.terms/);
  assert.match(call.sql, /f\.field='prefix'/);
  assert.match(call.sql, /triples/);
});
test('prefix field eligibility excludes terms that occur only in comments', async () => {
  const q =
    PREFIXES +
    'SELECT ?entity WHERE { SERVICE <https://w3id.org/yourproject/textSearch> {[] ts:query "qual";ts:mode ts:prefix;ts:result ?entity}}';
  assert.equal((await run(q, graph.source)).length, 0);
});
test('BM25 keyword search and numeric restriction share one SQL plan', async () => {
  const before = graph.source.calls.length,
    rows = await run(workloads().textNumeric, graph.source);
  assert.equal(graph.source.calls.length - before, 1);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(b => b.get('value').value).sort(), ['0100', '200']);
  assert.match(graph.source.calls.at(-1).sql, /fts_main_search_documents\.terms/);
  assert.match(graph.source.calls.at(-1).sql, /integer_values/);
});
test('review text, native date, integer rating, score ordering and LIMIT share one SQL plan', async () => {
  const before = graph.source.calls.length,
    rows = await run(workloads().reviews, graph.source);
  assert.equal(graph.source.calls.length - before, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].get('review').value, 'urn:ex:review1');
});
test('fuzzy mode uses configured fields and edit distance <= 1', async () => {
  const q =
    PREFIXES +
    'SELECT ?entity ?score WHERE {SERVICE <https://w3id.org/yourproject/textSearch> {[] ts:query "camra";ts:mode ts:fuzzy;ts:result ?entity;ts:score ?score}} ORDER BY DESC(?score)';
  const rows = await run(q, graph.source);
  assert.ok(rows.some(r => r.get('entity').value === 'urn:ex:camera'));
  assert.ok(!rows.some(r => r.get('entity').value === 'urn:ex:excluded'));
});
test('unsupported outer operations remain with Comunica; supported children still use DuckDB', async () => {
  const q =
    PREFIXES + 'SELECT ?s ?label ?active WHERE {?s rdfs:label ?label OPTIONAL {?s ex:active ?active}}';
  assert.deepEqual(bag(await run(q, graph.source)), bag(await reference(q, store)));
});
test('unsupported algebra and remote SERVICE fail explicitly', async () => {
  assert.throws(
    () =>
      compile(
        translate('SELECT ?s WHERE {SERVICE <https://example.invalid/sparql> {?s ?p ?o}}'),
        graph.manifest,
      ),
    UnsupportedAlgebraError,
  );
  assert.throws(
    () =>
      compile(
        translate(PREFIXES + 'SELECT ?s WHERE {?s rdfs:label ?v FILTER(REGEX(?v,"cam"))}'),
        graph.manifest,
      ),
    UnsupportedAlgebraError,
  );
  await assert.rejects(
    run(
      PREFIXES +
        'SELECT ?s WHERE {SERVICE <https://w3id.org/yourproject/textSearch> {[] ts:query "a b";ts:mode ts:prefix;ts:result ?s}}',
      graph.source,
    ),
    /one alphabetic token/,
  );
});
test('persisted indexes work after closing and reopening read-only', async () => {
  const reopened = await openGraph('build/semantics.duckdb');
  try {
    assert.equal((await run(workloads().reviews, reopened.source)).length, 1);
    await assert.rejects(reopened.db.exec('DELETE FROM triples'), /read-only/i);
  } finally {
    reopened.db.close();
  }
});
