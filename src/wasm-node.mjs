import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const DIST = resolve('node_modules/@duckdb/duckdb-wasm/dist');

/**
 * DuckDB-Wasm's BROWSER_RUNTIME (XHR-based HTTP reads) loaded inside Node. It sniffs `window`/`self`, so those are
 * faked only while the module loads. Used to test HTTP range reads without a browser.
 */
function loadBrowserRuntime() {
  const saved = { window: globalThis.window, self: globalThis.self, flag: globalThis.JS_SHA256_NO_NODE_JS };
  Object.assign(globalThis, { window: globalThis, self: globalThis, JS_SHA256_NO_NODE_JS: true });
  const runtime = require(resolve(DIST, 'duckdb-browser-blocking.cjs')).BROWSER_RUNTIME;
  Object.assign(globalThis, { window: saved.window, self: saved.self, JS_SHA256_NO_NODE_JS: saved.flag });
  runtime._fileInfoCache.clear();
  runtime._files.clear();
  runtime._globalFileInfo = null;
  return runtime;
}

const HTTP_OPEN_OPTIONS = {
  useDirectIO: true,
  filesystem: { allowFullHTTPReads: false, forceFullHTTPReads: false, reliableHeadRequests: true },
};

function wrapConnection(db) {
  const connection = db.connect();
  const rows = result => result.toArray().map(r => r.toJSON());
  return {
    db,
    connection,
    async query(sql, params = []) {
      if (!params.length) return rows(connection.query(sql));
      const statement = connection.prepare(sql);
      try {
        return rows(statement.query(...params));
      } finally {
        statement.close();
      }
    },
    close() {
      connection.close();
      db.reset();
    },
  };
}

/**
 * Opens a database with DuckDB-Wasm in Node: from a file read into memory (`path`), or over HTTP range reads (`url`).
 * `browserRuntime` selects the browser's XHR file access instead of Node's.
 */
export async function openWasm({ path, url, browserRuntime = false }) {
  const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const runtime = browserRuntime ? loadBrowserRuntime() : duckdb.NODE_RUNTIME;
  const bundles = {
    mvp: { mainModule: DIST + '/duckdb-mvp.wasm' },
    eh: { mainModule: DIST + '/duckdb-eh.wasm' },
  };
  const db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), runtime);
  await db.instantiate();
  if (url) db.registerFileURL('graph.duckdb', url, duckdb.DuckDBDataProtocol.HTTP, true);
  else db.registerFileBuffer('graph.duckdb', new Uint8Array(await readFile(path)));
  db.open({
    path: 'graph.duckdb',
    accessMode: duckdb.DuckDBAccessMode.READ_ONLY,
    ...(url ? HTTP_OPEN_OPTIONS : {}),
  });
  return wrapConnection(db);
}
