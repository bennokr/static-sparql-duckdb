import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const DIST = fileURLToPath(new URL('../node_modules/@duckdb/duckdb-wasm/dist', import.meta.url));

/**
 * DuckDB-Wasm's BROWSER_RUNTIME (XHR-based HTTP reads) loaded inside Node. It sniffs `window`/`self`, so those are
 * faked only while the module loads. Used to test HTTP range reads without a browser.
 */
let browserRuntime;
function loadBrowserRuntime() {
  if (browserRuntime) return browserRuntime; // shared by every database opened in this process
  const saved = { window: globalThis.window, self: globalThis.self, flag: globalThis.JS_SHA256_NO_NODE_JS };
  Object.assign(globalThis, { window: globalThis, self: globalThis, JS_SHA256_NO_NODE_JS: true });
  const runtime = require(resolve(DIST, 'duckdb-browser-blocking.cjs')).BROWSER_RUNTIME;
  Object.assign(globalThis, { window: saved.window, self: saved.self, JS_SHA256_NO_NODE_JS: saved.flag });
  runtime._fileInfoCache.clear();
  runtime._files.clear();
  runtime._globalFileInfo = null;
  browserRuntime = runtime;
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
    /** Rows as arrays, with the column names (also for an empty result), for callers that need a table. */
    async queryTable(sql, params = []) {
      const statement = params.length ? connection.prepare(sql) : undefined;
      try {
        const result = statement ? statement.query(...params) : connection.query(sql);
        const columns = result.schema.fields.map(field => field.name);
        const vectors = columns.map((_, i) => result.getChildAt(i));
        const plain = value => (typeof value === 'bigint' ? Number(value) : value);
        const rows = Array.from({ length: result.numRows }, (_, r) =>
          vectors.map(vector => plain(vector.get(r))),
        );
        return { columns, rows };
      } finally {
        statement?.close();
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
 * `browserRuntime` selects the browser's XHR file access instead of Node's. `name` is the file name inside
 * DuckDB-Wasm; give each database a different one to open several at once. `extensionRepository` is where DuckDB-Wasm
 * downloads the json extension from (see index.browser.mjs).
 */
export async function openWasm({
  path,
  url,
  browserRuntime: useBrowserRuntime = false,
  name = 'graph.duckdb',
  extensionRepository,
}) {
  const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const runtime = useBrowserRuntime ? loadBrowserRuntime() : duckdb.NODE_RUNTIME;
  const bundles = {
    mvp: { mainModule: DIST + '/duckdb-mvp.wasm' },
    eh: { mainModule: DIST + '/duckdb-eh.wasm' },
  };
  const db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), runtime);
  await db.instantiate();
  if (url) db.registerFileURL(name, url, duckdb.DuckDBDataProtocol.HTTP, true);
  else db.registerFileBuffer(name, new Uint8Array(await readFile(path)));
  db.open({
    path: name,
    accessMode: duckdb.DuckDBAccessMode.READ_ONLY,
    ...(url ? HTTP_OPEN_OPTIONS : {}),
  });
  const executor = wrapConnection(db);
  if (extensionRepository)
    await executor.query(`SET custom_extension_repository='${extensionRepository.replaceAll("'", "''")}'`);
  return executor;
}
