import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StaticRdfEngine } from '../src/index.node.mjs';
import { openGraph, storeFromFile, reference, bag } from './helpers.mjs';

const OTHER = 'urn:test:other-database';
const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const HEAD = `PREFIX bsbm: <${B}> PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n`;

test('SERVICE answered from another static database; the rest runs on this one', async () => {
  const main = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  const other = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  main.attachService(OTHER, other);
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  try {
    // the SERVICE body (features of products with a high numeric property) is evaluated on `other`, then joined with labels here
    const federated =
      HEAD +
      `SELECT ?p ?label ?n WHERE { SERVICE <${OTHER}> { SELECT ?p (COUNT(?f) AS ?n) { ?p bsbm:productFeature ?f } GROUP BY ?p } ?p rdfs:label ?label }`;
    const single =
      HEAD +
      'SELECT ?p ?label ?n WHERE { { SELECT ?p (COUNT(?f) AS ?n) { ?p bsbm:productFeature ?f } GROUP BY ?p } ?p rdfs:label ?label }';
    const rows = await (await main.queryBindings(federated)).toArray();
    assert.ok(rows.length > 50);
    assert.deepEqual(bag(rows), bag(await reference(single, store)));
    assert.equal(other.source.calls.length, 1, 'the SERVICE body is one statement on the other database');
    assert.equal(
      main.source.calls.length,
      1,
      'the VALUES from the other database are joined inside one statement here',
    );
  } finally {
    await main.close();
    await other.close();
  }
});

test('a SERVICE body with a property path joins as one statement (its intermediate variables are not columns)', async () => {
  const main = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  const other = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  main.attachService(OTHER, other);
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  try {
    const body =
      '{ ?p bsbm:producer/rdfs:label ?producerLabel } UNION { ?p bsbm:producer/bsbm:country ?producerLabel }';
    const federated =
      HEAD + `SELECT ?p ?producerLabel ?label WHERE { SERVICE <${OTHER}> { ${body} } ?p rdfs:label ?label }`;
    const single = HEAD + `SELECT ?p ?producerLabel ?label WHERE { ${body} . ?p rdfs:label ?label }`;
    const rows = await (await main.queryBindings(federated)).toArray();
    assert.ok(rows.length > 50);
    assert.deepEqual(bag(rows), bag(await reference(single, store)));
    assert.equal(main.source.calls.length, 1, 'the materialised table is joined inside one statement');
  } finally {
    await main.close();
    await other.close();
  }
});

test('a SERVICE without a mapped database fails instead of reaching the network', async () => {
  const graph = await openGraph('build/bsbm-100.duckdb');
  const engine = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  try {
    const query =
      HEAD + 'SELECT ?p WHERE { SERVICE <https://sparql.uniprot.org/sparql> { ?p rdf:type bsbm:Product } }';
    await assert.rejects(async () => (await engine.queryBindings(query)).toArray(), /SERVICE/);
    // also when the surrounding algebra is something the compiler declines (BIND)
    const bound =
      HEAD +
      'SELECT ?p ?x WHERE { BIND(1 AS ?x) SERVICE <https://sparql.uniprot.org/sparql> { ?p rdf:type bsbm:Product } }';
    await assert.rejects(async () => (await engine.queryBindings(bound)).toArray(), /SERVICE/);
  } finally {
    await engine.close();
    await graph.db.close?.();
  }
});

test('the deadline of the calling query also stops the other database', async () => {
  const main = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb', timeoutMs: 400 });
  const other = await StaticRdfEngine.create({ database: 'build/bsbm-100.duckdb' });
  main.attachService(OTHER, other);
  try {
    // a cross product on the other database: far more work than the deadline allows
    const query = `SELECT ?a ?b WHERE { SERVICE <${OTHER}> { ?s1 ?p1 ?a . ?s2 ?p2 ?b } }`;
    await assert.rejects(async () => (await main.queryBindings(query)).toArray(), /deadline/);
    const settled = other.source.calls.length;
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(other.source.calls.length, settled, 'no further statements after the deadline');
  } finally {
    await main.close();
    await other.close();
  }
});
