import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsEngine, claimsViewsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';

// Arithmetic and aggregates in SQL: the fixture's numbers are the probabilities 0.2 and 0.95 (doubles) of its two rule claims.
const one = async (engine, sparql, name = 'z') => {
  const [row] = await (await engine.queryBindings(PREFIXES + sparql)).toArray();
  const v = row?.get(name);
  return v && `${v.value}^^${v.datatype.value.split('#').pop()}`;
};
const bind = expression => `SELECT ?z WHERE { ?s schema:memberOf ?o BIND(${expression} AS ?z) } LIMIT 1`;

test('nested arithmetic keeps SPARQL promotion and runs as one statement', async () => {
  for (const make of [claimsEngine, claimsViewsEngine]) {
    const engine = await make(await claimDatabase());
    assert.equal(await one(engine, bind('(10 + 5) * 2 - 3')), '27^^integer');
    assert.equal(await one(engine, bind('10 / 4')), '2.5^^decimal');
    assert.equal(await one(engine, bind('1.5 + 2')), '3.5^^decimal');
    assert.equal(await one(engine, bind('-(2.5 + 1)')), '-3.5^^decimal');
    assert.equal(await one(engine, bind('1e0 * 3')), '3.0^^double');
    assert.equal(await one(engine, bind('5 / 0')), undefined);       // an error leaves the variable unbound
    assert.equal(await one(engine, bind('?o + 1')), undefined);      // an IRI is no number
    assert.deepEqual(engine.source.fallbacks, []);
  }
});

test('SUM, AVG, MIN and MAX over a typed predicate are one statement', async () => {
  const engine = await claimsViewsEngine(await claimDatabase());
  assert.equal(engine.manifest.typedPredicates['urn:pc:ed:tripleProbability']?.table, 'numeric_values');
  const q = agg => `SELECT (${agg}(?p) AS ?v) WHERE { ?r ed:tripleProbability ?p }`;
  assert.equal(await one(engine, q('SUM'), 'v'), '1.15^^double');
  assert.equal((await one(engine, q('AVG'), 'v')).split('^^')[0].slice(0, 5), '0.575');
  assert.equal((await one(engine, q('MIN'), 'v')).split('^^')[0], '0.2');
  assert.equal((await one(engine, q('MAX'), 'v')).split('^^')[0], '0.95');
  assert.equal(await one(engine, 'SELECT ?p WHERE { ?r ed:tripleProbability ?p . FILTER(?p < 0.5) }', 'p'), '0.2^^double');  // a typed FILTER compiles too
  assert.deepEqual(engine.source.fallbacks, []);
});
