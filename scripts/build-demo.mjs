// Builds the static demo into build/demo/: page, bundle, the 100-product database, the BSBM Explore queries
// instantiated for it, and the DuckDB-Wasm files. Run `npm run setup` first.
import { build } from 'esbuild';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { storeFromFile } from '../test/helpers.mjs';
import { exploreQueries } from '../test/bsbm-explore-templates.mjs';
import { deriveQueries } from '../test/bsbm-queries.mjs';
import { mixedWorkloads } from '../src/workloads.mjs';

const OUT = 'build/demo';
const WASM = 'node_modules/@duckdb/duckdb-wasm/dist';
const WASM_FILES = [
  'duckdb-mvp.wasm',
  'duckdb-eh.wasm',
  'duckdb-browser-mvp.worker.js',
  'duckdb-browser-eh.worker.js',
];

const TITLES = {
  1: 'products of a type with two features and a minimum value',
  2: 'details of one product (OPTIONAL)',
  3: 'products with one feature but not another (OPTIONAL, !bound)',
  4: 'UNION of two feature/value conjunctions, DISTINCT, OFFSET',
  5: 'similar products (arithmetic FILTER, Comunica fallback)',
  6: 'label search (REGEX, Comunica fallback)',
  7: 'offers and reviews of one product (nested OPTIONAL)',
  8: 'English reviews of one product, newest first',
  9: 'DESCRIBE a reviewer',
  10: 'recent offers from US vendors, ordered by price',
  11: 'all properties of an offer (UNION)',
  12: 'CONSTRUCT an offer export record',
};

await mkdir(`${OUT}/dist`, { recursive: true });
await build({
  entryPoints: ['demo/main.mjs'],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  minify: true,
  outfile: `${OUT}/main.js`,
});
await copyFile('demo/index.html', `${OUT}/index.html`);
// The data and the query text are derived from the GPL-3.0-or-later BSBM tools (THIRD_PARTY.md): ship the licence with them.
await copyFile('LICENSES/GPL-3.0-or-later.txt', `${OUT}/LICENSE-BSBM.txt`);
await writeFile(`${OUT}/NOTICE.txt`, 'The data and the queries of this demo come from the BSBM tools v0.2 (c) 2008 Andreas Schultz, GPL-3.0-or-later (LICENSE-BSBM.txt), and are distributed under that licence.\nThe engine code is MIT-licensed: https://github.com/bennokr/static-sparql-duckdb\n');
await copyFile('build/bsbm-100.duckdb', `${OUT}/graph.duckdb`);
for (const file of WASM_FILES) await copyFile(`${WASM}/${file}`, `${OUT}/dist/${file}`);
const WORKLOAD_TITLES = {
  prefixJoin: 'text search: prefix match joined with triple patterns',
  textNumeric: 'text search: BM25 keyword match with a numeric range filter',
  reviews: 'text search: review text with rating and date filters',
  cheapOffers: 'no text search: typed price, delivery and date filters',
};

const store = await storeFromFile('fixtures/bsbm-100.nt');
const explore = (await exploreQueries(store)).map(q => ({
  label: `Q${q.id}`,
  title: TITLES[q.id],
  query: q.query,
}));
const workloads = Object.entries(deriveQueries(store).queries).map(([name, query]) => ({
  label: name,
  title: WORKLOAD_TITLES[name],
  query,
}));
const MIXED_TITLES = {
  textOptional: 'text search + OPTIONAL (Comunica joins pushed-down statements)',
  fuzzyUnion: 'fuzzy search UNION keyword search, DISTINCT (one statement)',
  textFeatures: 'prefix search joined with features, DISTINCT, ORDER BY (one statement)',
  textRegex: 'text search + REGEX (Comunica fallback)',
  unionWithScores: 'UNION of two searches keeping scores (Comunica fallback)',
};
const mixed = Object.entries(mixedWorkloads(deriveQueries(store).params)).map(([name, { query }]) => ({
  label: name,
  title: MIXED_TITLES[name],
  query,
}));
const queries = [...explore, ...workloads, ...mixed];
await writeFile(`${OUT}/queries.json`, JSON.stringify(queries, null, 1));
console.log(`Demo written to ${OUT}/ (serve it with any static server that supports HTTP Range)`);
