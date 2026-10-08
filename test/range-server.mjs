import http from 'node:http';
import { readFile } from 'node:fs/promises';
const database = await readFile(process.argv[2]);

/** Byte range of a request: {range: the parsed header or null, start, end}. */
function requestedRange(header) {
  const range = header?.match(/^bytes=(\d+)-(\d*)$/) ?? null;
  const last = database.length - 1;
  return {
    range,
    start: range ? Number(range[1]) : 0,
    end: range?.[2] ? Math.min(Number(range[2]), last) : last,
  };
}

const server = http.createServer((req, res) => {
  if (req.url !== '/graph.duckdb') {
    res.writeHead(404);
    res.end();
    return;
  }
  const headers = {
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length,Content-Range,Accept-Ranges',
    'Content-Type': 'application/octet-stream',
    'Last-Modified': 'Thu, 08 Oct 2026 00:00:00 GMT',
    'Cache-Control': 'no-store',
  };
  const { range, start, end } = requestedRange(req.headers.range);
  if (start >= database.length || end < start) {
    res.writeHead(416, { 'Content-Range': `bytes */${database.length}` });
    res.end();
    return;
  }
  const body = database.subarray(start, end + 1);
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${database.length}`;
  headers['Content-Length'] = String(body.length);
  res.writeHead(range ? 206 : 200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
});
server.listen(0, '127.0.0.1', () => process.send?.({ port: server.address().port }));
process.on('message', m => {
  if (m === 'close') server.close(() => process.exit(0));
});
