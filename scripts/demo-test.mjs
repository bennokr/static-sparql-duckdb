// Smoke test for the built demo (npm run demo:build): loads it in Chrome and runs every query through the page.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { staticServer } from './static-server.mjs';

const server = staticServer('build/demo');
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const executable = process.env.CHROMIUM_EXECUTABLE_PATH;
const browser = await chromium.launch({
  ...(executable ? { executablePath: executable } : { channel: 'chrome' }),
  args: ['--no-sandbox'],
});
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('page error:', e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => document.getElementById('run').disabled === false, null, {
    timeout: 120000,
  });
  const options = await page.$$eval('#query-select option', os => os.map(o => o.value));
  for (const [i, value] of options.entries()) {
    await page.selectOption('#query-select', value);
    await page.click('#run');
    await page.waitForFunction(
      () => /rows in|Error/.test(document.getElementById('status').textContent),
      null,
      { timeout: 120000 },
    );
    const status = await page.textContent('#status');
    const execution = await page.textContent('#execution');
    console.log(`#${i + 1}: ${status} | ${execution.split('.')[0]}`);
    assert.doesNotMatch(status, /Error/);
    await page.evaluate(() => (document.getElementById('status').textContent = ''));
  }
} finally {
  await browser.close();
  server.close();
}
