import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { convert } from '../src/convert.mjs';
import { StaticRdfEngine } from '../src/index.node.mjs';
import { openGraph, storeFromFile, reference, run, bag } from './helpers.mjs';

const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/';
const HEAD = `PREFIX bsbm: <${B}vocabulary/> PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n`;
let graph, store;
before(async () => {
  const config = { ...JSON.parse(await readFile('config/bsbm.json')), layout: 'lexical' };
  await convert({ input: 'fixtures/bsbm-100.nt', output: 'build/bsbm-100-lexical.duckdb', config });
  graph = await openGraph('build/bsbm-100-lexical.duckdb');
  store = await storeFromFile('fixtures/bsbm-100.nt');
});
after(() => graph?.db.close());

test('lexical layout: ids follow term order, constants resolve through term_hash', async () => {
  assert.equal(graph.manifest.layout, 'lexical');
  const unordered = await graph.db.query(
    'SELECT count(*) AS n FROM (SELECT term, lag(term) OVER (ORDER BY id) AS before FROM terms) WHERE before IS NOT NULL AND term < before',
  );
  assert.equal(Number(unordered[0].n), 0, 'terms are stored in id order, ids in term order');
  const counts = graph.manifest.counts;
  assert.equal(counts.term_hash, counts.terms);
  assert.equal(counts.triples_spo, counts.triples);
});

const QUERIES = {
  'constant subject, open predicate (subject-ordered copy)': `SELECT ?p ?o WHERE { <${B}instances/ProductType1> ?p ?o }`,
  'constant object': `SELECT ?s WHERE { ?s rdf:type bsbm:ProductType }`,
  aggregate: 'SELECT (COUNT(*) AS ?n) WHERE { ?s rdf:type bsbm:Product }',
};
for (const [name, body] of Object.entries(QUERIES)) {
  test(`lexical layout answers like the reference: ${name}`, async () => {
    const query = HEAD + body;
    const before = graph.source.calls.length;
    const rows = await run(query, graph.source);
    assert.ok(rows.length > 0);
    assert.deepEqual(bag(rows), bag(await reference(query, store)));
    assert.equal(graph.source.calls.length - before, 1, 'one SQL statement');
  });
}

test('lexical layout: a materialised SERVICE table joins through term_hash in one statement', async () => {
  const main = await StaticRdfEngine.create({ database: 'build/bsbm-100-lexical.duckdb' });
  const other = await StaticRdfEngine.create({ database: 'build/bsbm-100-lexical.duckdb' });
  main.attachService('urn:test:other', other);
  try {
    const body = '{ SELECT ?p (COUNT(?f) AS ?n) { ?p bsbm:productFeature ?f } GROUP BY ?p }';
    const rows = await (
      await main.queryBindings(
        `${HEAD}SELECT ?p ?label ?n WHERE { SERVICE <urn:test:other> ${body} ?p rdfs:label ?label }`,
      )
    ).toArray();
    const single = `${HEAD}SELECT ?p ?label ?n WHERE { ${body} ?p rdfs:label ?label }`;
    assert.ok(rows.length > 50);
    assert.deepEqual(bag(rows), bag(await reference(single, store)));
    assert.equal(main.source.calls.length, 1);
  } finally {
    await main.close();
    await other.close();
  }
});
