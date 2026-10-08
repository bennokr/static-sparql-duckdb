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

## Layout

`src/` converter, compiler, query source · `config/bsbm.json` index configuration · `test/` · `scripts/` · `browser/` browser entry. Conversion config selects which predicates get FTS and typed (numeric/date/boolean) tables; everything else stays in plain `triples`.

## Scope

Conjunctive default-graph SELECT, BGPs, configured native comparisons, local text `SERVICE`, DISTINCT, ORDER BY, LIMIT/OFFSET. Unsupported expressions fail explicitly; other operations (e.g. OPTIONAL) are handled by Comunica. No aggregates, property paths, GRAPH, subqueries, or federation yet. The public `StaticRdfEngine.create()` API is not implemented.
