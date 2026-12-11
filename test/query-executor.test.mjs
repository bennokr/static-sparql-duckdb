import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsViewsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';
import { recordQueries } from '../src/query-executor.mjs';

test('claim queries record every executor call, including term resolution', async () => {
  const db = await claimDatabase();
  try {
    const engine = await claimsViewsEngine(db);
    const original = db.query.bind(db), observed = [];
    db.query = (...args) => { observed.push(args[0]); return original(...args); };
    const before = engine.source.calls.length;
    await (await engine.queryBindings(PREFIXES + 'SELECT ?r ?s ?p ?o WHERE { ?r rdf:reifies <<( ?s ?p ?o )>> }')).toArray();
    const recorded = engine.source.calls.slice(before);
    assert.ok(observed.length > 1, 'the query needs term resolution');
    assert.deepEqual(recorded.map(c => c.sql), observed);
    assert.ok(recorded.every(c => c.elapsedMs >= 0 && c.rows >= 0));
  } finally { db.close(); }
});

test('shared executor wrappers record one failure once', async () => {
  const calls = [], failure = new Error('query failed');
  const executor = recordQueries({ query: async () => { throw failure; } }, calls);
  const shared = recordQueries(executor, calls);
  await assert.rejects(shared.query('SELECT broken'), failure);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].error, failure.message);
  assert.ok(calls[0].elapsedMs >= 0);
});
