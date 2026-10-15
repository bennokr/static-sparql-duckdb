// Serves one file with HTTP Range support at /f and counts what is sent, so every engine is measured the same way.
// usage: node range-log-server.mjs FILE        prints {"port":N} on stdout
//   GET /f            the file (Range supported)        GET /__stats  {requests, bytes, entries[]}
//   GET /__reset      clears the counters
import http from 'node:http';
import { readFile } from 'node:fs/promises';

const file = await readFile(process.argv[2]);
const entries = [];

const send = (res, status, headers = {}, body) => {
  res.writeHead(status, headers);
  res.end(body);
};

/** The requested byte range (the whole file without a Range header). */
function byteRange(header) {
  const match = header?.match(/^bytes=(\d+)-(\d*)$/);
  const start = match ? Number(match[1]) : 0;
  const end = match?.[2] ? Math.min(Number(match[2]), file.length - 1) : file.length - 1;
  return { partial: !!match, start, end };
}

function serveFile(req, res) {
  const { partial, start, end } = byteRange(req.headers.range);
  if (start >= file.length || end < start)
    return send(res, 416, { 'Content-Range': `bytes */${file.length}` });
  const body = file.subarray(start, end + 1);
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'application/octet-stream',
    'Last-Modified': 'Thu, 08 Oct 2026 00:00:00 GMT',
    ETag: '"static"',
    'Content-Length': String(body.length),
    ...(partial && { 'Content-Range': `bytes ${start}-${end}/${file.length}` }),
  };
  if (req.method !== 'HEAD') entries.push({ method: req.method, start, bytes: body.length });
  return send(res, partial ? 206 : 200, headers, req.method === 'HEAD' ? undefined : body);
}

const routes = {
  '/f': serveFile,
  '/__stats': (_, res) => {
    const bytes = entries.reduce((n, e) => n + e.bytes, 0);
    send(
      res,
      200,
      { 'Content-Type': 'application/json' },
      JSON.stringify({ requests: entries.length, bytes, entries }),
    );
  },
  '/__reset': (_, res) => {
    entries.length = 0;
    send(res, 200);
  },
};

const server = http.createServer((req, res) => (routes[req.url] ?? ((_, r) => send(r, 404)))(req, res));
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
