# duckdb-comunica

Proof of concept: client-side SPARQL + text search over one static, immutable DuckDB file. Comunica plans the query; `DuckDBQuerySource` compiles the supported algebra subtree (joins, typed filters, FTS/prefix/fuzzy search, ordering, limit) into a single DuckDB SQL statement. Works with native DuckDB and DuckDB-Wasm. See [SPEC.md](SPEC.md).

## Quick start

Needs Node ≥ 22, Java, `curl`, Python 3 (Java/curl/Python only for generating test data).

```sh
npm ci
npm run setup      # download BSBM generator, generate RDF, convert to build/*.duckdb
npm run verify     # correctness tests + Wasm HTTP range test
npm run benchmark
npm run test:browser   # needs Chromium (set CHROMIUM_EXECUTABLE_PATH)
```

`BSBM_JAVA` points to a non-PATH Java. The DuckDB FTS extension is installed automatically on first conversion. Generated data lives in `build/`, `fixtures/`, `results/` (git-ignored).

## Usage

```js
import { StaticRdfEngine } from 'duckdb-comunica';   // browser build chosen via package "exports"

const engine = await StaticRdfEngine.create({ database: './graph.duckdb' });   // browser: URL with Range + CORS
const bindings = await (await engine.queryBindings(sparql)).toArray();
await engine.close();
```

Node opens a local file with native DuckDB (`backend: 'wasm'` for DuckDB-Wasm). The browser build runs DuckDB-Wasm in a worker (`bundles` overrides the jsDelivr default) and wraps its range reads in a block cache (`src/range-cache.mjs`; `cache: {blockSize, maxBytes}`, `cache: false` to disable). The cache answers HEAD locally, never refetches a byte, and merges adjacent missing blocks into one request. On the 32-product database a full workload goes from 56 requests / 6.5 MB to 23 requests / 3.8 MB.

## Footprint

The converter uses only DuckDB settings: 64 KiB blocks and `storage_compatibility_version = 'latest'` (config keys `blockSize`, `storageVersion`). That took the 32-product database from 4.75 MB to 4.08 MB and the 100-product one from 11.3 MB to 8.9 MB. Databases need a DuckDB at least as new as the one in the manifest. Most remaining space is the `UNIQUE(term)` index (~1.6 MB), which runtime constant lookups use; shrinking it needs a schema change.

## Layout

`src/` converter, compiler, query source · `config/bsbm.json` index configuration · `test/` · `scripts/` · `browser/` browser entry. Conversion config selects which predicates get FTS and typed (numeric/date/boolean) tables; everything else stays in plain `triples`.

## Scope

Conjunctive default-graph SELECT, BGPs, configured native comparisons, local text `SERVICE`, DISTINCT, ORDER BY, LIMIT/OFFSET. Unsupported expressions fail explicitly; other operations (e.g. OPTIONAL) are handled by Comunica. No aggregates, property paths, GRAPH, subqueries, or federation yet. The public `StaticRdfEngine.create()` API is not implemented.
