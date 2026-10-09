import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryEngine } from '@comunica/query-sparql';
import { assertFallback, openGraph, storeFromFile, reference, run, bag } from './helpers.mjs';
import { sourceContext } from '../src/query-source.mjs';
import { exploreQueries } from './bsbm-explore-templates.mjs';

const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const HEAD = `PREFIX bsbm: <${B}>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX dc: <http://purl.org/dc/elements/1.1/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\n`;

// How each BSBM Explore query executes on the 100-product database:
//   pushdown  one DuckDB statement reads all the data (Q9 and Q12 are DESCRIBE/CONSTRUCT shaped by Comunica)
//   partial   Comunica evaluates the query (OPTIONAL) over several pushed-down statements
//   fallback  the compiler declined part of it (REGEX, arithmetic), so Comunica evaluated that part itself
const EXPECTED = {
  1: 'pushdown',
  2: 'pushdown',
  3: 'pushdown',
  4: 'pushdown',
  5: 'fallback',
  6: 'fallback',
  7: 'pushdown',
  8: 'pushdown',
  9: 'pushdown',
  10: 'pushdown',
  11: 'pushdown',
  12: 'pushdown',
};

// Q10 (US vendor, 3-day delivery) can legitimately be empty on 100 products.
const MAY_BE_EMPTY = new Set([10]);

// Single-statement queries must contain these SQL shapes.
const SQL_SHAPE = { 1: /DISTINCT[\s\S]*ORDER BY/, 4: /UNION ALL/, 10: /DISTINCT[\s\S]*ORDER BY/ };

function classify(calls, fallbacks) {
  if (fallbacks > 0) return 'fallback';
  return calls === 1 ? 'pushdown' : 'partial';
}

async function execute(query, form, source) {
  if (form === 'SELECT') return run(query, source);
  const quads = await new QueryEngine().queryQuads(query, sourceContext(source));
  return quads.toArray();
}

test('all twelve BSBM Explore queries run; pushdown vs Comunica fallback is as documented', async () => {
  const graph = await openGraph('build/bsbm-100.duckdb');
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  try {
    for (const { id, form, query } of await exploreQueries(store)) {
      const [calls, fallbacks] = [graph.source.calls.length, graph.source.fallbacks.length];
      const rows = await execute(query, form, graph.source);
      const used = classify(graph.source.calls.length - calls, graph.source.fallbacks.length - fallbacks);
      assert.equal(used, EXPECTED[id], `Q${id} execution path`);
      if (SQL_SHAPE[id]) assert.match(graph.source.calls.at(-1).sql, SQL_SHAPE[id], `Q${id} SQL`);
      if (!MAY_BE_EMPTY.has(id)) assert.ok(rows.length > 0, `Q${id} is non-empty`);
      if (form === 'SELECT') assert.deepEqual(bag(rows), bag(await reference(query, store)), `Q${id} rows`);
    }
  } finally {
    graph.db.close();
  }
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
      [
        HEAD + 'SELECT ?product ?label WHERE {?product rdfs:label ?label} ORDER BY DESC(?label) LIMIT 7',
        [...all].sort(cmp).reverse().slice(0, 7),
      ],
      [
        HEAD + 'SELECT DISTINCT ?label WHERE {?s rdfs:label ?label} ORDER BY ?label',
        [...new Set(all)].sort(cmp),
      ],
    ]) {
      const before = graph.source.calls.length;
      const rows = await run(q, graph.source);
      assert.equal(graph.source.calls.length - before, 1);
      assert.deepEqual(
        rows.map(r => r.get('label').value),
        expected,
      );
    }
    // Outside the compiler's contract: Comunica evaluates it, and the rows are still right.
    await assertFallback(
      graph,
      store,
      HEAD + 'SELECT DISTINCT ?product WHERE {?product rdfs:label ?label} ORDER BY ?label LIMIT 3',
      /non-projected/,
    );
    await assertFallback(
      graph,
      store,
      HEAD + 'SELECT ?feature WHERE {?s bsbm:productFeature ?feature} ORDER BY ?feature',
      /configured predicate/,
    );
  } finally {
    graph.db.close();
  }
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
      const rows = await run(q, source),
        expected = await reference(q, store);
      assert.equal(source.calls.length > 0, true);
      assert.deepEqual(
        rows.map(r => r.get('label').value),
        expected.map(r => r.get('label').value),
      );
    }
    const options = { collation: 'en"; DROP TABLE terms; --' };
    assert.throws(() => new DuckDBQuerySource(graph.db, graph.manifest, options), /collation/);
  } finally {
    graph.db.close();
  }
});

// BSBM Explore Q4 (UNION of two feature/numeric conjunctions, DISTINCT, ORDER BY ?label, OFFSET 5 LIMIT 10).

test('UNION: variables missing from a branch stay unbound; shapes outside the contract fail explicitly', async () => {
  const graph = await openGraph('build/graph.duckdb');
  const store = await storeFromFile('fixtures/bsbm-32.nt');
  try {
    const q =
      HEAD +
      `SELECT ?s ?label ?feature WHERE { { ?s rdfs:label ?label } UNION { ?s bsbm:productFeature ?feature } } LIMIT 100000`;
    const rows = await run(q, graph.source),
      expected = await reference(q, store);
    assert.deepEqual(bag(rows), bag(expected));
    assert.ok(rows.some(r => !r.has('label')) && rows.some(r => !r.has('feature')));
    await assertFallback(
      graph,
      store,
      HEAD +
        `SELECT ?s WHERE { { ?s rdfs:label ?l } UNION { ?s bsbm:productFeature ?f } FILTER(?s != <urn:x>) }`,
      /UNION/,
    );
  } finally {
    graph.db.close();
  }
});
