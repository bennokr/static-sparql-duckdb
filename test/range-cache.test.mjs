import test from 'node:test';
import assert from 'node:assert/strict';
import { installRangeCache } from '../src/range-cache.mjs';

// Fake origin server behind a synchronous XHR; records every network request.
function fakeScope(size, { ranges = true } = {}) {
  const data = Uint8Array.from({ length: size }, (_, i) => i % 251);
  const log = [];
  class XHR {
    h = {};
    open(m, u) {
      this.m = m;
      this.u = u;
    }
    setRequestHeader(k, v) {
      this.h[k] = v;
    }
    getResponseHeader(k) {
      return this.out[k.toLowerCase()] ?? null;
    }
    getAllResponseHeaders() {
      return '';
    }
    send() {
      const r = /^bytes=(\d+)-(\d*)$/.exec(this.h.Range ?? '');
      log.push({ method: this.m, range: this.h.Range ?? null });
      if (!r || !ranges) {
        this.status = 200;
        this.response = data.buffer.slice(0);
        this.out = {};
        return;
      }
      const a = Number(r[1]),
        b = Math.min(Number(r[2] || size - 1), size - 1);
      this.status = 206;
      this.response = data.slice(a, b + 1).buffer;
      this.out = { 'content-range': `bytes ${a}-${b}/${size}`, etag: '"v1"' };
    }
  }
  return { scope: { XMLHttpRequest: XHR }, log, data };
}
function get(scope, start, end, method = 'GET') {
  const x = new scope.XMLHttpRequest();
  x.open(method, 'http://h/db', false);
  x.responseType = 'arraybuffer';
  x.setRequestHeader('Range', `bytes=${start}-${end}`);
  x.send(null);
  return x;
}

test('serves correct bytes, never refetches, and answers HEAD locally', () => {
  const { scope, log, data } = fakeScope(1000);
  const cache = installRangeCache(scope, { blockSize: 100 });
  const head = get(scope, 0, '', 'HEAD');
  assert.equal(head.status, 206);
  assert.equal(head.getResponseHeader('Content-Range'), 'bytes 0-999/1000');
  assert.equal(get(scope, 250, 449).status, 206);
  assert.deepEqual([...new Uint8Array(get(scope, 250, 449).response)], [...data.subarray(250, 450)]);
  const before = log.length;
  assert.deepEqual([...new Uint8Array(get(scope, 300, 349).response)], [...data.subarray(300, 350)]); // fully cached
  assert.equal(log.length, before);
  const tail = get(scope, 900, 5000); // clamped to file end
  assert.equal(tail.getResponseHeader('Content-Range'), 'bytes 900-999/1000');
  assert.equal(tail.response.byteLength, 100);
  assert.equal(cache.stats.networkBytes, 100 + 300 + 100); // block 0, blocks 2-4 in one request, block 9
});

test('coalesces adjacent missing blocks into one request', () => {
  const { scope, log } = fakeScope(1000);
  installRangeCache(scope, { blockSize: 100 });
  get(scope, 0, 0); // learns size, caches block 0
  log.length = 0;
  get(scope, 150, 749); // blocks 1..7 -> one GET
  assert.deepEqual(log, [{ method: 'GET', range: 'bytes=100-799' }]);
  get(scope, 0, 999); // only blocks 8,9 missing
  assert.deepEqual(log.slice(1), [{ method: 'GET', range: 'bytes=800-999' }]);
});

test('evicts least recently used blocks beyond maxBytes', () => {
  const { scope, log } = fakeScope(1000);
  installRangeCache(scope, { blockSize: 100, maxBytes: 300 });
  for (const a of [0, 100, 200, 300]) get(scope, a, a + 99); // block 0 is evicted when block 3 arrives
  log.length = 0;
  get(scope, 100, 399);
  assert.equal(log.length, 0); // 1..3 still cached
  get(scope, 0, 99);
  assert.equal(log.length, 1); // 0 refetched
});

test('passes through when the server ignores ranges', () => {
  const { scope, log } = fakeScope(500, { ranges: false });
  installRangeCache(scope, { blockSize: 100 });
  const x = get(scope, 10, 19);
  assert.equal(x.status, 200);
  assert.equal(x.response.byteLength, 500);
  assert.ok(log.length >= 2);
});
