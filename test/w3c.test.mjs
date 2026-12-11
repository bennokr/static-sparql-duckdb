import test from 'node:test';
import { execFileSync } from 'node:child_process';

// A missing corpus is a setup failure. CI and npm run verify fetch the pinned
// revision; known parser failures are tracked by exact test id and reason.
test('pinned W3C SPARQL regression corpus', () => {
  execFileSync('node', ['scripts/w3c.mjs', '--regression'], {
    env: { ...process.env, W3C_TIMEOUT_MS: '8000' }, stdio: 'inherit',
  });
});
