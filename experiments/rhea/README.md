# Rhea experiment (static-sparql-duckdb)

The whole Rhea RDF release (2026-09-02, 2,053,334 triples) plus the ChEBI class hierarchy (4,048,007 triples), converted
with `src/convert.mjs` into one static DuckDB file (128 MB), and the `examples/Rhea` queries from
[sparql-examples](https://github.com/sib-swiss/sparql-examples) run through `StaticRdfEngine`, each in its own process,
compared with an oxigraph oracle over the original N-Triples. Then: two-file federation with a UniProt slice, and the
same queries read over HTTP range requests with byte accounting.

```sh
NODE_OPTIONS=--max-old-space-size=6000 node experiments/rhea/convert.mjs rhea_chebi.nt rhea_chebi.duckdb
node experiments/rhea/run_queries.mjs PATH/TO/sparql-examples/examples/Rhea rhea_chebi.duckdb results.json
python3 experiments/rhea/compare.py PATH/TO/sparql-examples/examples/Rhea rhea_chebi.nt results.json cmp.json
# the same over HTTP range requests (DuckDB-Wasm in a worker thread, local range server), with bytes read per query
RUNNER=./run_one_http.mjs EXT_DIR=MIRROR node experiments/rhea/run_queries.mjs ...
```

`rhea.json` only types `rh:id`, `rh:charge`, `rh:curatedOrder` as integer and the two booleans as boolean. Nothing was
tuned per query. The `results*.json` files are generated and not in version control.

## Local file, 106 non-federated queries (`cmp.json`)

| outcome                                                                                   | count                            |
| ----------------------------------------------------------------------------------------- | -------------------------------- |
| identical to the oracle                                                                   | 81 (69 with rows, 12 both empty) |
| differs at the 16th digit (31, 42: `AVG` is DOUBLE, the oracle computes an exact decimal) | 2                                |
| deadline (55 s, a clean `QueryTimeoutError`, no hang)                                     | 19                               |
| the oracle times out (17, 99) or the example is invalid (37, 103)                         | 4                                |

Median 1.2 s per identical query, 90th percentile 18 s, slowest 42 s. 87 of the 106 queries went through at least one
Comunica fallback; the usual reason is `BIND` outside an aggregate (algebra `extend`), which is not compiled.

All 19 deadlines are queries the compiler cannot push down: `rdfs:subClassOf+` closures over ChEBI (70, 71, 80-87, 93;
49 and 50 over the reaction hierarchy) and the `OPTIONAL`/`NOT EXISTS` shapes 27, 28, 108, 118, 119, 132. They end with
`QueryTimeoutError` after the deadline. Before the guard, queries 27, 36, 99, 100, 107, 118 and 132 exited the process
silently, which in a browser would have been a hung query.

## Federation: Rhea file + UniProt slice (`federation.mjs`)

Each `SERVICE <https://sparql.uniprot.org/sparql>` body runs on the UniProt file (3.5 MB: E. coli K-12 and the reviewed
human proteome, only the predicates the queries use; built by pyvkg's `federation/build_uniprot_db.py`) and its result
replaces the clause as an inline `VALUES` table, which is then joined to the Rhea file in one statement. The query never
reaches the network: a `SERVICE` without a mapped database fails.

|                                  | native                                  | HTTP range requests |
| -------------------------------- | --------------------------------------- | ------------------- |
| identical to the oracle          | 12, 13, 112, 113, 114, 115 (empty), 116 | the same 7          |
| deadline (120 s)                 | 110, 111, 117, 19, 94                   | the same 5          |
| not checkable (the oracle fails) | 11                                      | 11                  |

Native time 1-4 s per matching query; 6-11 s over HTTP (the test transport starts a `curl` per range request).

The five deadlines: 110 and 111 send about 12,000 statements to the UniProt file (the `SERVICE` body falls into
per-binding evaluation); 117 and 94 run `rdfs:subClassOf+` over ChEBI as many small statements; 19 is a chain of
`OPTIONAL`s sharing a variable.

## How much of the file does a query read? (`run_one_http.mjs`)

File 128 MB. Opening it costs 0.35 MB. Measured over the 83 queries that finished, 20 timed out:

| query                                                      | file read                                     |
| ---------------------------------------------------------- | --------------------------------------------- |
| one property of one known entity                           | 4.1 MB (3%)                                   |
| all 20 properties of one entity                            | 14.4 MB (11%)                                 |
| 4 hops from one entity (4 result rows)                     | 39.6 MB (31%)                                 |
| one SQL statement, up to 10 result cells                   | median 31% (29-97%)                           |
| one SQL statement, more than 10 result cells               | median 80% (77-93%)                           |
| several statements (Comunica joins), up to 10 result cells | median 44% (12-97%)                           |
| 100 or more result cells                                   | 75-100% for nearly all (up to the whole file) |

The 7,203-row `VALUES` table of query 12 joined with Rhea reads 120 MB. The result size is the main predictor, and a model
fitted on it explains the data only after fitting (median error 14 percentage points on the same queries it was fitted
on); a model that uses only layout facts did worse (median error 30 points) because it misses intermediate decoding.

Why: of the 122 MiB in the file, 58% is the `terms` table (JSON text of every term) and only 10% the triples
(dictionary ids, sorted by predicate, subject, object). `terms` is sorted by hash, so the term ids of a result are
spread over all of it: a few hundred decoded terms touch nearly every block. A selective question about few
entities is cheap; anything returning hundreds of rows, joining across predicates, or evaluated by Comunica
(which decodes every intermediate term) reads most of the file. At 128 MB, downloading the file once would be
about as cheap as the range reads of two or three such queries.

Layout changes that should change this, none tested: dictionary ids assigned in lexical order (as in HDT) so that
related terms are adjacent; a separate hash-to-id table so constants are found without the hash order of `terms`;
a second triple order (predicate, object, subject) for object-anchored lookups.

## JSON extension in DuckDB-Wasm

Numeric `FILTER`/`ORDER BY` and the aggregate result terms use DuckDB's `json` extension, which DuckDB-Wasm does not bundle
and downloads on first use (0.8 MB). `StaticRdfEngine.create({ extensionRepository })` points the download at a mirror
served next to the data (`v<duckdb version>/wasm_<bundle>/json.duckdb_extension.wasm`), so a deployment needs no
request to extensions.duckdb.org. The federation harness takes `--extensions MIRROR_DIR`.

## Other findings

- DuckDB-Wasm binds its runtime through a process-wide global, so two databases cannot share a Node process
  (cross-talk shows as `416 Range Not Satisfiable`). The HTTP federation test runs each database in its own worker thread.
- A query that hits its deadline can leave Comunica joins running in JavaScript that nothing can cancel; they slowed the
  next queries in the same process 25-fold. The harness runs each query in its own process. Statements queued before an
  interrupt are dropped (`src/interruptible.mjs`).
- Comunica fetched the `SERVICE` IRI from the network in the first federation run; the engine now refuses any
  `SERVICE` it has no database for.

## Not done

- No `rdfs:subClassOf+` (or other recursive) compilation to `WITH RECURSIVE`; this is the main cause of the 19 deadlines
  (pyvkg does compile closures).
- `BIND` outside aggregates, chains of `OPTIONAL`s sharing a variable.
- The three layout changes above.
