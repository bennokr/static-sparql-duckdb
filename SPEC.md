# Static RDF DuckDB Query Library — Specification

## Goal

Client-side SPARQL and text search over a statically hosted RDF dataset stored as a single immutable DuckDB database.

```
RDF + conversion config
        │
        ▼
   graph.duckdb
        │  static HTTP / Range
        ▼
   DuckDB-Wasm
        ▲
        │  pushed-down SPARQL algebra
        │
     Comunica
```

Comunica owns SPARQL syntax and semantics. DuckDB executes every supported maximal local algebra subtree, including RDF joins, typed filters, text search, ranking, ordering, projection and limits.

## Public API

```js
const engine = await StaticRdfEngine.create({ database: './graph.duckdb' });
const bindings = await engine.queryBindings(sparql);
```

## Conversion

A build-time converter transforms RDF into `graph.duckdb`. A configuration chooses which predicates justify additional storage.

```yaml
search:
  keyword: [rdfs:label, skos:prefLabel, skos:altLabel, schema:description]
  prefix: [rdfs:label, skos:prefLabel, skos:altLabel]
  fuzzy: [rdfs:label, skos:prefLabel, skos:altLabel]

filters:
  numeric: [schema:price, ex:population]
  integer: [ex:rating]
  date: [schema:datePublished, ex:birthDate]
  boolean: [ex:active]
```

- Search modes MAY share physical FTS fields; the configuration states which predicates are eligible for each operation.
- Predicates without specialized indexing remain queryable as ordinary RDF triples.

## Storage

The core RDF representation is dictionary encoded. Terms are looked up by `h = md5_number_lower(?) AND term = ?` (zonemap pruning) rather than by a `UNIQUE(term)` string index, which would cost more space than the table itself:

```sql
CREATE TABLE terms (
  id   UINTEGER PRIMARY KEY,
  term VARCHAR NOT NULL,
  h    UBIGINT NOT NULL,     -- md5_number_lower(term); rows stored ordered by h
  language VARCHAR,
  datatype VARCHAR
);

CREATE TABLE triples (
  s UINTEGER NOT NULL,
  p UINTEGER NOT NULL,
  o UINTEGER NOT NULL
);
```

Configured searchable literals are materialized into an entity-oriented table:

```sql
CREATE TABLE search_documents (
  id      UINTEGER PRIMARY KEY,
  keyword VARCHAR,
  prefix  VARCHAR,
  fuzzy   VARCHAR
);
```

The converter builds the DuckDB FTS structures required by the enabled modes. Multiple RDF values for one entity MAY be combined into the corresponding search field.

`language` and `datatype` preserve literal metadata for SPARQL `lang()` and `datatype()` expressions. FTS fields are aggregated by subject and MUST NOT be used for these term-level operations.

### Typed property indexes

Configured filter predicates MUST also be materialized with native DuckDB types, not compared through RDF lexical strings:

```
numeric_values(s UINTEGER, p UINTEGER, o UINTEGER, value DOUBLE)
integer_values(s UINTEGER, p UINTEGER, o UINTEGER, value BIGINT)
decimal_values(s UINTEGER, p UINTEGER, o UINTEGER, value DECIMAL(38,18))
date_values   (s UINTEGER, p UINTEGER, o UINTEGER, value DATE)
time_values   (s UINTEGER, p UINTEGER, o UINTEGER, value TIMESTAMP)
boolean_values(s UINTEGER, p UINTEGER, o UINTEGER, value BOOLEAN)
```

- Implementations SHOULD preserve more specific numeric types where exact semantics require it.
- Typed tables SHOULD be physically ordered for `(predicate, value)` access and MAY receive further indexes when benchmarks justify them. The immutable layout SHOULD favor zonemap pruning and selective scans.
- The same mechanism SHOULD cover any datatype with a semantically compatible native DuckDB representation.

So `?item schema:price ?price . FILTER(?price >= 10 && ?price < 20)` becomes a native numeric range operation rather than string parsing or RDF-term scanning.

## DuckDBQuerySource

`DuckDBQuerySource` implements Comunica's query-source interface and receives algebra operations, not just triple patterns:

```
queryBindings(operation, context): BindingsStream
```

It:

1. identifies algebra that can execute locally;
2. translates the maximal supported subtree to parameterized SQL;
3. executes that SQL once in DuckDB-Wasm;
4. converts dictionary IDs and typed values back to RDF/JS terms;
5. returns a bindings stream to Comunica.

For example:

```sparql
?x ex:population ?population ;
   ex:country ex:NL .
FILTER(?population > 100000)
```

SHOULD become one DuckDB query joining RDF and typed tables. Comunica MUST NOT perform that join itself when the complete subtree can be pushed down.

### Fallback

A subtree the compiler cannot express exactly (an unsupported expression such as `REGEX`, a predicate without a complete typed table, a nested UNION) is never answered approximately. The source hands it to a nested Comunica engine whose source accepts only triple patterns, joins and the text-search service, so Comunica evaluates the unsupported part and still pushes down the patterns beneath it. Each fallback is recorded with its reason. The one exception is a malformed or non-local `SERVICE`, which is an error so that no query reaches the network.

## Text search

Text search is one local SPARQL extension at `https://w3id.org/yourproject/textSearch`, with this vocabulary:

- `ts:query`, `ts:result`, `ts:score`, `ts:mode`
- `ts:keyword`, `ts:prefix`, `ts:fuzzy`

```sparql
PREFIX ts: <https://w3id.org/yourproject/textSearch#>

SELECT ?entity ?population ?score WHERE {
  SERVICE <https://w3id.org/yourproject/textSearch> {
    [] ts:query "amst" ;
       ts:mode ts:prefix ;
       ts:result ?entity ;
       ts:score ?score .
  }
  ?entity ex:population ?population .
  FILTER(?population > 100000)
}
ORDER BY DESC(?score)
LIMIT 10
```

The service IRI is reserved and evaluated locally; it causes no network request. Because Comunica would otherwise try to dereference the IRI whenever it has to split a query (OPTIONAL, REGEX, UNION with scores), the engine rewrites `SERVICE <textSearch> { … }` to a plain group before parsing. The descriptor patterns (`[] ts:query …`) then reach the DuckDB source as ordinary triple patterns, which the compiler recognizes and turns into a search relation joined with the other patterns.

Well-designed `OPTIONAL` groups built from supported basic graph patterns compile to SQL `LEFT JOIN`s, including nested groups whose shared variables are guaranteed bound on the left. Unsupported or nullable-shared shapes remain with Comunica. `bound()`, `lang()`, `langMatches()` with a constant pattern, and comparisons of `datatype()` with a named node can use the term metadata columns.

## Unified DuckDB execution

Search and structured restrictions SHOULD compile into the same SQL plan:

```
SPARQL algebra
      │
      ▼
┌────────────────────────────┐
│ RDF triple constraints     │
│ native numeric/date filter │
│ FTS / prefix / fuzzy       │
│ joins, score               │
│ ORDER BY / LIMIT           │
└─────────────┬──────────────┘
              ▼
           DuckDB
              ▼
          bindings
```

The compiler SHOULD choose the selective side first: a selective RDF or typed constraint may produce candidate entity IDs before FTS scoring; a selective text search may instead produce ranked IDs before graph joins. LIMIT pushdown is permitted only when it preserves SPARQL semantics.

## Non-goals (version 1)

Standardized ranking algorithms, stemming, tokenization, fuzzy-distance semantics, conversion configuration syntax, updates, RDF-star, and remote federation.

## Core contract

Conversion decides which predicates receive specialized static indexes; Comunica supplies SPARQL semantics; DuckDB-Wasm executes the resulting local query plan against one statically hosted database.
