# duckdb-comunica

Client-side SPARQL and text search over one static, immutable DuckDB file. Comunica plans the query; `DuckDBQuerySource` compiles every algebra subtree it can into a single DuckDB SQL statement, and Comunica evaluates the rest. Runs on native DuckDB and on DuckDB-Wasm, where the browser reads only the byte ranges it needs. Design: [SPEC.md](SPEC.md).

## Quick start

Needs Node ≥ 22. Test data generation also needs Java, `curl` and Python 3.

```sh
npm ci
npm run setup      # download the BSBM generator, generate RDF, convert to build/*.duckdb
npm run verify     # lint + tests + Wasm HTTP range test
```

## Usage

```js
import { StaticRdfEngine } from 'duckdb-comunica'; // the "browser" export condition selects the Wasm build

const engine = await StaticRdfEngine.create({ database: './graph.duckdb' }); // browser: URL with Range + CORS
const bindings = await (await engine.queryBindings(sparql)).toArray();
console.log(engine.source.calls.length, engine.source.fallbacks); // SQL statements run; subtrees left to Comunica
await engine.close();
```

Node opens a local file with native DuckDB (`backend: 'wasm'` for DuckDB-Wasm). The browser build runs DuckDB-Wasm in a worker (`bundles` overrides the jsDelivr default) behind a block cache for range reads (`cache: {blockSize, maxBytes}`, `cache: false` to disable). `queryQuads` serves CONSTRUCT and DESCRIBE. `collation: 'en'` makes string `ORDER BY` match Comunica's locale order instead of Unicode codepoint order.

Conversion (`npm run convert`, `src/convert.mjs`) takes a config like [config/bsbm.json](config/bsbm.json): which predicates get full-text/prefix/fuzzy search and which get typed (numeric, integer, date, boolean) value tables. Everything else stays in plain `triples`. The database needs a DuckDB at least as new as the one recorded in its manifest.

## What is pushed down

The compiler turns a conjunctive default-graph SELECT into one statement: triple patterns, FILTERs on configured typed predicates (comparisons, `&&`, `||`, `!`, `xsd:decimal(STR(?x))` / `xsd:double(STR(?x))`), the local text-search `SERVICE` (rewritten to plain descriptor patterns so it also works under OPTIONAL or REGEX), a top-level `UNION` of such blocks, `DISTINCT`, `ORDER BY` (typed values, scores, plain string literals), `LIMIT` and `OFFSET`.

Anything else is not an error: the source returns `fallbacks` entries, and a nested Comunica engine evaluates that subtree, pushing down only its triple patterns and searches. A malformed or non-local `SERVICE` is the one exception and fails, so a query never contacts the network.

Text search combined with other constructs (`test/bsbm-mixed.test.mjs`): prefix search joined with features and fuzzy UNION keyword search with DISTINCT run as one statement; with OPTIONAL, Comunica joins pushed-down statements; with REGEX, or a UNION that keeps scores, Comunica evaluates that part itself.

The twelve BSBM Explore queries on the 100-product database (`test/bsbm-explore.test.mjs`):

| Query                              | Execution                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| Q1, Q4, Q10, Q11                   | one DuckDB statement                                                                             |
| Q9 (DESCRIBE), Q12 (CONSTRUCT)     | one DuckDB statement, result shaped by Comunica                                                  |
| Q2, Q3, Q7, Q8                     | Comunica joins several statements (OPTIONAL; Q3 and Q8 run 15 and 61 small ones on 100 products) |
| Q5 (arithmetic FILTER), Q6 (REGEX) | Comunica fallback over pushed-down triple patterns                                               |

Not supported: aggregates, property paths, GRAPH, federation.

String `ORDER BY` caveat: the default is Unicode codepoint order, as SPARQL specifies for simple literals; Comunica's own sort uses locale collation, so mixed-case labels can differ between the two paths unless you pass `collation`.

## Footprint

64 KiB blocks and `storage_compatibility_version = 'latest'` (config keys `blockSize`, `storageVersion`). `terms` has no string index: rows carry `h = md5_number_lower(term)` and are stored ordered by `h`, so constant lookups prune by zonemap. BSBM with 32 products is 2.4 MB, with 100 products 4.7 MB, and a full workload over HTTP reads the 2.4 MB file in 17 requests.

## Demo

Live: https://bennokr.github.io/static-sparql-duckdb/ (built and deployed by `.github/workflows/pages.yml` on every push to `main`).

```sh
npm run demo:build   # build/demo/: page, bundle, 100-product database, the twelve BSBM queries plus nine text-search workloads, DuckDB-Wasm
npm run demo:serve   # http://localhost:8080/
```

`build/demo` is plain static files (about 45 MB, mostly the Wasm binary); GitHub Pages supports the Range requests it needs. `npm run demo:test` drives it in Chrome.

## Repository layout

`src/` converter, compiler (`src/compiler/`), query source, range cache · `config/` conversion config · `test/` · `scripts/` setup, benchmark, browser and demo tooling · `demo/` demo page · `browser/` entry for the browser test.

Code style is enforced by `npm run lint` (ESLint with limits on complexity, function length and nesting) and `npm run format` (Prettier).

## License

GPL-3.0-or-later, see [LICENSE](LICENSE). Third-party material: [THIRD_PARTY.md](THIRD_PARTY.md).
