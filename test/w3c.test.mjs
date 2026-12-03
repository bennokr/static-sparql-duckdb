import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// The W3C SPARQL 1.1 evaluation tests the claim tables can say (scripts/w3c.mjs), for the groups the compiler owns: a pass is a
// regression guard, and a failure is the compiler's unless the reference engine (Comunica over a plain store) fails it too.
const data = new URL('./w3c/rdf-tests/sparql/sparql11/', import.meta.url).pathname;
test('W3C SPARQL 1.1: exists, negation, bind, bindings, grouping, project-expression and property paths', { skip: !existsSync(data) && 'run scripts/fetch-w3c.sh' }, () => {
  const groups = ['exists', 'negation', 'bind', 'bindings', 'grouping', 'project-expression', 'property-path'];
  execFileSync('node', ['scripts/w3c.mjs', ...groups.map(g => `test/w3c/rdf-tests/sparql/sparql11/${g}/manifest.ttl`)], { env: { ...process.env, W3C_TIMEOUT_MS: '8000' }, stdio: 'ignore' });
  const { results } = JSON.parse(readFileSync(new URL('../results/w3c.json', import.meta.url)));
  const wrong = Object.entries(results).filter(([, r]) => ['fail', 'timeout'].includes(r.status) || (r.status === 'error' && !/not allowed|ungrouped/.test(r.reason)));
  assert.deepEqual(wrong.map(([id, r]) => `${id.split('#').pop()}: ${r.reason}`), []);
  assert.ok(Object.values(results).filter(r => r.status === 'pass').length >= 70);
});
