import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph, storeFromFile, reference, run } from './helpers.mjs';

const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const HEAD = `PREFIX bsbm: <${B}>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>\n`;

/** Rows as sorted strings; numbers are compared to 9 significant digits (the engines round differently). */
const table = rows =>
  rows
    .map(row =>
      [...row]
        .map(([variable, term]) => {
          const number = /#(integer|decimal|double|float)$/.test(term.datatype?.value ?? '')
            ? Number(term.value).toPrecision(9)
            : term.value;
          return `${variable.value}=${number}^${term.datatype?.value.split('#')[1] ?? term.termType}`;
        })
        .sort()
        .join(' '),
    )
    .sort();

const QUERIES = {
  count: 'SELECT (COUNT(?p) AS ?n) WHERE { ?p rdf:type bsbm:Product }',
  'count star': 'SELECT (COUNT(*) AS ?n) WHERE { ?p bsbm:productFeature ?f }',
  'count distinct': 'SELECT (COUNT(DISTINCT ?f) AS ?n) WHERE { ?p bsbm:productFeature ?f }',
  'group by with count': 'SELECT ?f (COUNT(?p) AS ?n) WHERE { ?p bsbm:productFeature ?f } GROUP BY ?f',
  'group by ordered by the aggregate':
    'SELECT ?f (COUNT(?p) AS ?n) WHERE { ?p bsbm:productFeature ?f } GROUP BY ?f ORDER BY DESC(?n)',
  having:
    'SELECT ?f (COUNT(?p) AS ?n) WHERE { ?p bsbm:productFeature ?f } GROUP BY ?f HAVING (COUNT(?p) > 5)',
  'sum, avg, min and max':
    'SELECT (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) (MIN(?v) AS ?lo) (MAX(?v) AS ?hi) WHERE { ?p bsbm:productPropertyNumeric1 ?v }',
  'sum per group':
    'SELECT ?f (SUM(?v) AS ?sum) WHERE { ?p bsbm:productFeature ?f . ?p bsbm:productPropertyNumeric1 ?v } GROUP BY ?f',
  'aggregate over an empty pattern': 'SELECT (COUNT(?p) AS ?n) WHERE { ?p bsbm:noSuchPredicate ?v }',
  'not exists':
    'SELECT ?p WHERE { ?p rdf:type bsbm:Product FILTER NOT EXISTS { ?p bsbm:productFeature ?f } }',
  exists:
    'SELECT ?p WHERE { ?p rdf:type bsbm:Product FILTER EXISTS { ?p bsbm:productPropertyNumeric1 ?v FILTER(?v > 100) } }',
  'count over not exists':
    'SELECT (COUNT(?p) AS ?n) WHERE { ?p rdf:type bsbm:Product FILTER NOT EXISTS { ?p bsbm:productPropertyNumeric2 ?v FILTER(?v > 400) } }',
};

test('aggregates and (NOT) EXISTS run as one DuckDB statement and match the RDF reference', async () => {
  const graph = await openGraph('build/bsbm-100.duckdb');
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  try {
    for (const [name, body] of Object.entries(QUERIES)) {
      const query = HEAD + body;
      const [calls, fallbacks] = [graph.source.calls.length, graph.source.fallbacks.length];
      const rows = await run(query, graph.source);
      assert.equal(graph.source.fallbacks.length, fallbacks, `${name}: no fallback`);
      assert.equal(graph.source.calls.length - calls, 1, `${name}: one SQL statement`);
      assert.deepEqual(table(rows), table(await reference(query, store)), name);
      if (name.includes('ordered')) {
        const counts = rows.map(r => Number(r.get('n').value));
        assert.deepEqual(
          counts,
          [...counts].sort((a, b) => b - a),
        );
      }
    }
  } finally {
    await graph.db.close?.();
  }
});

test('aggregates over a variable that may be unbound are left to Comunica instead of skipping the rows', async () => {
  const graph = await openGraph('build/bsbm-100.duckdb');
  const store = await storeFromFile('fixtures/bsbm-100.nt');
  try {
    const query =
      HEAD +
      'SELECT (SUM(?v) AS ?sum) WHERE { ?p rdf:type bsbm:Product OPTIONAL { ?p bsbm:productPropertyNumeric1 ?v } }';
    const fallbacks = graph.source.fallbacks.length;
    const rows = await run(query, graph.source);
    assert.equal(graph.source.fallbacks.length, fallbacks + 1);
    assert.deepEqual(table(rows), table(await reference(query, store)));
  } finally {
    await graph.db.close?.();
  }
});
