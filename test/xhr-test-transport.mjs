import { spawnSync } from 'node:child_process';
// Test-only transport for the *unmodified* DuckDB BROWSER_RUNTIME in Node.
// It does not emulate or verify browser CORS enforcement, workers or UI behavior.
export function installXhrTestTransport() {
  const requests = [];
  const previous = globalThis.XMLHttpRequest;
  class TestXHR {
    headers = {};
    open(method, url, async = true) {
      if (async) throw new Error('This test transport implements synchronous worker XHR only');
      if (!String(url).startsWith('http://127.0.0.1:'))
        throw new Error('Test transport permits localhost only');
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k, v) {
      this.headers[k] = v;
    }
    getResponseHeader(k) {
      return this.responseHeaders[k.toLowerCase()] ?? null;
    }
    send() {
      const args = [
        '-sS',
        '--max-time',
        '15',
        '--noproxy',
        '127.0.0.1',
        '-i',
        ...(this.method === 'HEAD' ? ['-I'] : []),
        ...Object.entries(this.headers).flatMap(([k, v]) => ['-H', `${k}: ${v}`]),
        this.url,
      ];
      const result = spawnSync('curl', args, { maxBuffer: 32 * 1024 * 1024 });
      if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
      const boundary = result.stdout.indexOf('\r\n\r\n');
      const lines = result.stdout.subarray(0, boundary).toString().split('\r\n');
      const [code, statusText] = lines
        .shift()
        .replace(/^HTTP\/[^ ]+ /, '')
        .split(/ (.*)/s);
      this.status = Number(code);
      this.statusText = statusText;
      this.responseHeaders = Object.fromEntries(
        lines.map(line => {
          const i = line.indexOf(':');
          return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()];
        }),
      );
      const body = result.stdout.subarray(boundary + 4);
      this.response = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      this.responseText = this.responseType === 'arraybuffer' ? '' : body.toString();
      this.readyState = 4;
      requests.push({
        method: this.method,
        url: this.url,
        range: this.headers.Range ?? null,
        status: this.status,
        bytes: body.length,
        contentRange: this.getResponseHeader('Content-Range'),
      });
    }
  }
  globalThis.XMLHttpRequest = TestXHR;
  return {
    requests,
    restore() {
      globalThis.XMLHttpRequest = previous;
    },
  };
}
