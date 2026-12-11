# duckdb-comunica

Client-side SPARQL and text search over one static, immutable DuckDB file. Comunica plans the query; `DuckDBQuerySource` compiles every algebra subtree it can into a single DuckDB SQL statement, and Comunica evaluates the rest. Runs on native DuckDB and on DuckDB-Wasm, where the browser reads only the byte ranges it needs. Design: [SPEC.md](SPEC.md).

## Quick start

Needs Node ≥ 22. Test data generation also needs Java, `curl` and Python 3.

```sh
npm ci
npm run setup      # download the BSBM generator, generate RDF, convert to build/*.duckdb
npm run verify     # lint + tests + Wasm HTTP range test
npm run benchmark:cold-file:bsbm  # 100-product BSBM Q1–Q12; writes results/*.json and *.md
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

The compiler turns a conjunctive default-graph SELECT into one statement: triple patterns, well-designed `OPTIONAL` groups, FILTERs on configured typed predicates (comparisons, `&&`, `||`, `!`, `bound`, `lang`, `langMatches`, `datatype`, `xsd:decimal(STR(?x))` / `xsd:double(STR(?x))`), the local text-search `SERVICE` (rewritten to plain descriptor patterns so it also works under OPTIONAL or REGEX), a top-level `UNION` of such blocks, `DISTINCT`, `ORDER BY` (typed values, scores, plain string literals), `LIMIT` and `OFFSET`.

Anything else is not an error: the source returns `fallbacks` entries, and a nested Comunica engine evaluates that subtree, pushing down only its triple patterns and searches. A malformed or non-local `SERVICE` is the one exception and fails, so a query never contacts the network.

Text search combined with other constructs (`test/bsbm-mixed.test.mjs`): prefix search joined with features and simple OPTIONALs run as one statement; REGEX and a UNION that keeps scores remain Comunica fallbacks.

The twelve BSBM Explore queries on the 100-product database (`test/bsbm-explore.test.mjs`):

| Query                              | Execution                                          |
| ---------------------------------- | -------------------------------------------------- |
| Q1, Q2, Q3, Q4, Q7, Q8, Q10, Q11   | one DuckDB statement                               |
| Q9 (DESCRIBE), Q12 (CONSTRUCT)     | one DuckDB statement, result shaped by Comunica    |
| Q5 (arithmetic FILTER), Q6 (REGEX) | Comunica fallback over pushed-down triple patterns |

The SQL compiler supports aggregates over configured typed predicates. Other operations can run in Comunica over compiled patterns; SQL pushdown coverage depends on the graph layout. Named graphs and remote federation are outside this source’s contract.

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

MIT, see [LICENSE](LICENSE). The one exception is the BSBM demo: its data and queries come from the BSBM tools (GPL-3.0-or-later), so `build/demo/` carries that licence's text and a notice (see [THIRD_PARTY.md](THIRD_PARTY.md)); the code in it stays MIT.

## Claim tables as RDF 1.2

`src/claims-layout.mjs` projects the claim tables of a [Pocket Knowledge](https://github.com/bennokr/pocket-knowledge) release (`claim`, `annotation`, `term`) into the
layout above and compiles SPARQL 1.2 over it: the base graph is every positive asserted or derived claim, every claim is a reifier
(`urn:uuid:KEY`) that `rdf:reifies` its triple (or `ed:negates` it, when it is a denial), and annotations are triples about the reifier.
A pattern `?r rdf:reifies <<( ?s ?p ?o )>>` joins `triple_terms`; nothing is stored for a quoted triple. `FILTER [NOT] EXISTS` and `MINUS` compile
to correlated subqueries, `GROUP BY` with `COUNT` (also `DISTINCT`, `*`, `HAVING`, `ORDER BY` the count) to one grouped statement, and
`BIND(a + b AS ?c)` (`+ - *`, with the numeric promotion of SPARQL) to a computed term. `SUM`, `AVG`, `MIN` and `MAX` need typed numeric
columns, so Comunica still runs them over compiled patterns.

Nothing has to be copied: `claimsViewsEngine(executor)` makes the same graph as views over the release's own `claim`, `annotation` and `term`
(Parquet files read by range requests, or tables). A reifier's id is a 60-bit hash of its claim key and a triple term's a hash of its triple,
so no table maps them back; a result's ids are turned into terms by one batched query. Over the 520,000 claims of the general release it
opens in 0.2 s and a query takes 0.1 to 0.4 s. `claimsEngine` materializes the projection instead (3 s, then fast lookups), and
`scripts/claims-project.mjs KB_TREE OUT.duckdb` writes that as a DuckDB file (25 MB, 2 s) that `StaticRdfEngine.create({ database, backend,
engineOptions: { termId: claimsTermId } })` opens natively or in DuckDB-Wasm.

```js
import { claimsEngine } from 'duckdb-comunica/src/claims-layout.mjs';
const engine = await claimsEngine(executor);           // executor: a connection with the three tables or views
await (await engine.queryBindings(`SELECT ?s WHERE { ?r <urn:pc:ed:negates> <<( ?s <http://schema.org/memberOf> ?o )>> }`)).toArray();
```

`src/claims-source.mjs` is the same graph as a plain RDF/JS source (one SQL query per triple pattern): a reference, not a fast path.
`scripts/claims-check.mjs KB_TREE` compares queries with SQL on a release; `scripts/w3c.mjs` runs the W3C SPARQL tests whose data the
claim tables can hold (default graph, no blank nodes or ordinary triple-term objects), after `scripts/fetch-w3c.sh`.
The fetch script pins the corpus revision. `npm run verify` and CI fetch it and run the seven regression groups:
missing files and unregistered skips fail the build. Two known upstream parser errors are reported as expected failures,
with exact test IDs and messages in `test/w3c/expectations.json`; they are not counted as passes. The standalone runner
exits nonzero on any unexpected failure, error or timeout. This is subset regression coverage, not full SPARQL conformance.

`source.calls` records every query sent to the executor, including the queries that resolve claim IDs into RDF terms.
`source.fallbacks` includes every subtree delegated to Comunica, including OPTIONAL shapes.
