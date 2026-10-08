import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Parser, Store } from 'n3';
import { QueryEngine } from '@comunica/query-sparql';
import { openNative } from '../src/native.mjs';
import { DuckDBQuerySource, executeWithComunica } from '../src/query-source.mjs';
import { encodeTerm } from '../src/terms.mjs';
export async function openGraph(path) {
  const db = await openNative(path, true);
  const manifest = JSON.parse((await db.query("SELECT value FROM metadata WHERE key='manifest'"))[0].value);
  await db.exec('INSTALL fts; LOAD fts;');
  return { db, manifest, source: new DuckDBQuerySource(db, manifest) };
}
export async function storeFromFile(path) {
  return new Store(
    new Parser({ format: path.endsWith('.ttl') ? 'Turtle' : 'N-Triples', blankNodePrefix: '' }).parse(
      await readFile(path, 'utf8'),
    ),
  );
}
export async function reference(query, store) {
  return (await new QueryEngine().queryBindings(query, { sources: [store] })).toArray();
}
export const run = executeWithComunica;
export function serialized(rows) {
  return rows.map(b =>
    JSON.stringify([...b].map(([v, t]) => [v.value, encodeTerm(t)]).sort((a, b) => a[0].localeCompare(b[0]))),
  );
}
export function bag(rows) {
  return serialized(rows).sort();
}

/** Runs `query`, expects exactly one Comunica fallback matching `reason`, and checks the rows against the reference. */
export async function assertFallback(graph, store, query, reason) {
  const before = graph.source.fallbacks.length;
  const rows = await run(query, graph.source);
  assert.equal(graph.source.fallbacks.length, before + 1, 'expected one fallback');
  assert.match(graph.source.fallbacks.at(-1).reason, reason);
  assert.deepEqual(bag(rows), bag(await reference(query, store)));
}
