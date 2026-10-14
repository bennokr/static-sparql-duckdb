# Rhea experiment (static-sparql-duckdb)

The whole Rhea RDF release (2026-09-02, 2,053,334 triples) converted with `src/convert.mjs` and the 106
non-federated `examples/Rhea` queries from [sparql-examples](https://github.com/sib-swiss/sparql-examples) run
through `StaticRdfEngine`, each in its own process (45 s limit), compared with an oxigraph oracle over the
original N-Triples.

```sh
NODE_OPTIONS=--max-old-space-size=6000 node experiments/rhea/convert.mjs rhea.nt rhea.duckdb   # 36 s, 60 MB
node experiments/rhea/run_queries.mjs PATH/TO/sparql-examples/examples/Rhea rhea.duckdb results.json
python3 experiments/rhea/compare.py PATH/TO/sparql-examples/examples/Rhea rhea.nt results.json cmp.json
```

`config` (`rhea.json`) only types `rh:id`, `rh:charge`, `rh:curatedOrder` as integer and the two booleans as boolean,
and adds keyword search on `rh:equation`/`rh:name` (unused by the queries). Nothing was tuned per query.

## Result (`results_static.json`, 106 queries)

| outcome                                  | count                                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| identical result, rows returned          | 60                                                                                        |
| identical, both empty                    | 26 (mostly ChEBI-hierarchy queries; the Rhea file has no ChEBI classes, so uninformative) |
| different result                         | 2 (31, 42: `AVG` as double vs exact decimal on the oracle, differs at the 16th digit)     |
| timeout (45 s)                           | 7 (28, 49, 50, 87, 101, 108, 119)                                                         |
| process exits with the promise unsettled | 7 (27, 36, 99, 100, 107, 118, 132)                                                        |
| Comunica "no actor" error                | 2 (59, 60)                                                                                |
| invalid query text (the example itself)  | 1 (37)                                                                                    |

Median 0.7 s per correct query on a local file (oracle: 0.4 s); slowest correct query 32 s. 14 of the queries ran with
at least one Comunica fallback. These are local-file timings, not range-request timings: the browser path was not
tested here.

Failures cluster on `FILTER NOT EXISTS` (107, 108, 118, 119, 132), two `OPTIONAL`s with `FILTER(BOUND)` (27, 28, 36) and
`rdfs:subClassOf+` closure (49, 50, 87). The "promise never settles" cases exit the process silently, which in a
browser would be a hung query rather than an error.

Caveat for comparing with pyvkg's result: this engine stores the RDF itself, so the correct answers mostly test the
query compiler. pyvkg additionally has to get the relational mapping right.
