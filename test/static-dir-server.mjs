// Serves the files below a directory over HTTP on 127.0.0.1 (a self-hosted DuckDB extension repository for tests).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
const root = process.argv[2];
http
  .createServer(async (req, res) => {
    try {
      const body = await readFile(root + req.url.split('?')[0]);
      res.writeHead(200, {
        'Content-Type': 'application/wasm',
        'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  })
  .listen(0, '127.0.0.1', function () {
    const { port } = this.address();
    console.log(JSON.stringify({ port }));
    process.send?.({ port });
  });
