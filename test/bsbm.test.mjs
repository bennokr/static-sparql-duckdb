import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { PREFIXES } from '../src/workloads.mjs';
import { openGraph, storeFromFile, reference, run, bag } from './helpers.mjs';
import { substituteSearchWithValues, scoreBag, searchOracle } from './search-oracle.mjs';
import { deriveQueries } from './bsbm-queries.mjs';
for (const products of [32, 100])
  test(`BSBM ${products}: four workloads match independent RDF/text oracles with one SQL each`, async () => {
    const graph = await openGraph(products === 32 ? 'build/graph.duckdb' : `build/bsbm-${products}.duckdb`);
    const store = await storeFromFile(`fixtures/bsbm-${products}.nt`);
    const { params, queries } = deriveQueries(store);
    const report = [];
    try {
      assert.equal(graph.manifest.counts.triples, store.size);
      for (const [name, query] of Object.entries(queries)) {
        const before = graph.source.calls.length;
        const rows = await run(query, graph.source);
        const oracleQuery = substituteSearchWithValues(query, store, graph.manifest);
        const expected = await reference(oracleQuery, store);
        assert.ok(rows.length > 0, `${name} must exercise a nonempty result`);
        assert.deepEqual(scoreBag(rows), scoreBag(expected), `${name} independent oracle`);
        assert.equal(graph.source.calls.length - before, 1, `${name} must push down the complete subtree`);
        const plan = graph.source.calls.at(-1);
        assert.match(plan.sql, /LIMIT/);
        assert.match(plan.sql, /ORDER BY/);
        report.push({
          name,
          query,
          rows: rows.length,
          expected: scoreBag(expected),
          sql: plan.sql,
          params: plan.params,
          duckdbMs: plan.elapsedMs,
          oracleRows: expected.length,
        });
      }
      // Check the BM25 scores independently before joins, filters, ranking or LIMIT.
      const q =
        PREFIXES +
        `SELECT ?product ?score WHERE {SERVICE <https://w3id.org/yourproject/textSearch> {[] ts:query "${params.keyword}";ts:result ?product;ts:score ?score}}`;
      const actual = await run(q, graph.source);
      const gold = searchOracle(store, graph.manifest, params.keyword);
      assert.equal(actual.length, gold.length);
      const scores = new Map(gold.map(r => [r.term.value, r.score]));
      for (const b of actual)
        assert.ok(
          Math.abs(Number(b.get('score').value) - scores.get(b.get('product').value)) < 1e-10,
          'BM25 score parity',
        );
      const official = await graph.db.query(
        "SELECT t.term,fts_main_search_documents.match_bm25(d.id,?,fields := 'keyword') AS score FROM search_documents d JOIN terms t ON t.id=d.id",
        [params.keyword],
      );
      const officialScores = new Map(
        official.filter(r => r.score !== null).map(r => [JSON.parse(r.term)[1], r.score]),
      );
      assert.equal(actual.length, officialScores.size);
      for (const b of actual)
        assert.ok(
          Math.abs(Number(b.get('score').value) - officialScores.get(b.get('product').value)) < 1e-10,
          'official DuckDB BM25 parity',
        );
      // Raw BSBM USD and dateTime/date mismatch must never be silently treated as XSD numerics/dates.
      const rawPrice = PREFIXES + 'SELECT ?offer ?price WHERE {?offer bsbm:price ?price FILTER(?price<100)}';
      assert.deepEqual(bag(await run(rawPrice, graph.source)), bag(await reference(rawPrice, store)));
      const rawDates =
        PREFIXES +
        'SELECT ?offer ?from WHERE {?offer bsbm:validFrom ?from FILTER(?from <= "2008-06-01"^^xsd:date)}';
      assert.deepEqual(bag(await run(rawDates, graph.source)), bag(await reference(rawDates, store)));
      await writeFile(
        `results/bsbm-${products}-validation.json`,
        JSON.stringify(
          {
            products,
            triples: store.size,
            searchTerms: params,
            workloads: report,
            bm25ScoreParity: true,
            rawDatatypeParity: true,
          },
          null,
          2,
        ) + '\n',
      );
    } finally {
      graph.db.close();
    }
  });
