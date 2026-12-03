// Minimal static file server with HTTP Range support (GitHub Pages behaves the same way).
// Usage: node scripts/static-server.mjs [directory] [port]
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';

const TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.duckdb': 'application/octet-stream',
};

function byteRange(header, size) {
  const match = header?.match(/^bytes=(\d+)-(\d*)$/);
  const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return { ranged: Boolean(match), start: match ? Number(match[1]) : 0, end };
}

export function staticServer(root) {
  return http.createServer(async (req, res) => {
    const path = normalize(new URL(req.url, 'http://localhost').pathname);
    let body;
    try {
      body = await readFile(join(root, path.endsWith('/') ? path + 'index.html' : path));
    } catch {
      return res.writeHead(404).end();
    }
    const { ranged, start, end } = byteRange(req.headers.range, body.length);
    const headers = { 'Content-Type': TYPES[extname(path)] ?? 'text/html', 'Accept-Ranges': 'bytes' };
    if (ranged) headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    res.writeHead(ranged ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    res.end(req.method === 'HEAD' ? undefined : body.subarray(start, end + 1));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root = 'build/demo', port = 8080] = process.argv.slice(2);
  staticServer(root).listen(Number(port), () => console.log(`Serving ${root} at http://localhost:${port}/`));
}
