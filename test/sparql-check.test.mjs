import test from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from '@traqula/parser-sparql-1-2';

// browser/claims.mjs imports DuckDB-Wasm, so its checkSparql is exercised in the page; this pins what it relies on: the parser reads 1.2.
test('the SPARQL 1.2 parser accepts triple terms, reifiers and annotations, and rejects an incomplete pattern', () => {
  const parser = new Parser();
  for (const q of ['SELECT * WHERE { <<( ?s ?p ?o )>> ?a ?b }', 'SELECT * WHERE { ?s ?p ?o ~ ?r {| ?a ?b |} }']) parser.parse(q);
  assert.throws(() => parser.parse('SELECT * WHERE { ?s ?p }'), /Parse error/);
});
