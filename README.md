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

Node opens a local file with native DuckDB (`backend: 'wasm'` for DuckDB-Wasm). The browser build runs DuckDB-Wasm in a worker (`bundles` overrides the jsDelivr default) and wraps its range reads in a block cache (`src/range-cache.mjs`; `cache: {blockSize, maxBytes}`, `cache: false` to disable). The cache answers HEAD locally, never refetches a byte, and merges adjacent missing blocks into one request. Over the original 4.75 MB database a full workload went from 56 requests / 6.5 MB to 35 requests / 4.7 MB.

## Footprint

Settings: 64 KiB blocks and `storage_compatibility_version = 'latest'` (config keys `blockSize`, `storageVersion`), which alone took the 32-product database from 4.75 MB to 4.08 MB. Databases need a DuckDB at least as new as the one in the manifest.

Schema (v2): `terms` has no `UNIQUE(term)` index (a string ART cost ~1.7 MB, over a third of the file). Rows carry `h = md5_number_lower(term)` and are stored ordered by `h`; constant lookups use `h = md5_number_lower(?) AND term = ?`, which zonemaps prune, and `PRIMARY KEY(id)` serves id → term decoding. Result: 32 products 2.4 MB, 100 products 4.7 MB (was 4.75 / 11.3 MB), and a full workload over HTTP now reads the 2.4 MB file in 17 requests.

## Layout

`src/` converter, compiler, query source · `config/bsbm.json` index configuration · `test/` · `scripts/` · `browser/` browser entry. Conversion config selects which predicates get FTS and typed (numeric/date/boolean) tables; everything else stays in plain `triples`.

## Scope

Conjunctive default-graph SELECT, BGPs, configured native comparisons (incl. `xsd:decimal(STR(?x))` / `xsd:double(STR(?x))`), local text `SERVICE`, a top-level `UNION` of such blocks (compiled to `UNION ALL`; variables missing from a branch stay unbound), DISTINCT (with ORDER BY when the sort keys are projected), ORDER BY on typed values, scores and plain string literals, LIMIT/OFFSET. BSBM Explore Q1, Q4 and Q10 run as one DuckDB statement (`test/bsbm-explore.test.mjs`).

**Ordering note:** string ORDER BY is Unicode codepoint order (SQL binary collation, per SPARQL's simple-literal comparison). Comunica's own in-memory sort uses locale collation, so mixed-case labels can order differently with and without pushdown. Pass `collation: 'en'` to `StaticRdfEngine.create` to use DuckDB's ICU collation instead (matches Comunica's `localeCompare` on the BSBM data; verified in native and Node-hosted Wasm). Only predicates whose objects are all `xsd:string`/`rdf:langString` (recorded in the manifest as `stringPredicates`) are ordered this way. Unsupported expressions fail explicitly; other operations (e.g. OPTIONAL) are handled by Comunica. No aggregates, property paths, GRAPH, subqueries, or federation yet. The public `StaticRdfEngine.create()` API is not implemented.
