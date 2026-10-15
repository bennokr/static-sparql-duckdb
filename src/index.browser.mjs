import * as duckdb from '@duckdb/duckdb-wasm';
import { StaticRdfEngine as Core } from './engine.mjs';
import { createCachedWorker } from './wasm-worker.mjs';
import { interruptible } from './interruptible.mjs';

export class StaticRdfEngine extends Core {
  /**
   * @param {{database: string, bundles?: object, cache?: false|{blockSize?: number, maxBytes?: number}}} options
   *   database: URL of a graph.duckdb served with HTTP Range + CORS support.
   *   bundles: DuckDB-Wasm bundles ({mvp,eh}: {mainModule, mainWorker}); defaults to jsDelivr.
   *   collation: DuckDB collation (e.g. 'en') for string ORDER BY; default binary codepoint order.
   *   timeoutMs: per-query deadline (default 120000; 0 disables). A query past it fails with QueryTimeoutError.
   *   cache: block cache for range reads (default on, 64 KiB blocks, 256 MiB); false disables it.
   */
  static async create({ database, bundles = duckdb.getJsDelivrBundles(), cache = {}, collation, timeoutMs }) {
    const bundle = await duckdb.selectBundle(bundles);
    const worker =
      cache === false ? new Worker(bundle.mainWorker) : createCachedWorker(bundle.mainWorker, cache);
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await db.instantiate(new URL(bundle.mainModule, globalThis.location?.href).href);
    const url = new URL(database, globalThis.location?.href).href;
    await db.registerFileURL('graph.duckdb', url, duckdb.DuckDBDataProtocol.HTTP, true);
    await db.open({
      path: 'graph.duckdb',
      accessMode: duckdb.DuckDBAccessMode.READ_ONLY,
      useDirectIO: true,
      filesystem: { allowFullHTTPReads: false, forceFullHTTPReads: false, reliableHeadRequests: true },
    });
    const connection = await db.connect();
    const { query, interrupt } = interruptible(
      async (sql, params) => {
        if (!params.length) return (await connection.query(sql)).toArray().map(r => r.toJSON());
        const statement = await connection.prepare(sql);
        try {
          return (await statement.query(...params)).toArray().map(r => r.toJSON());
        } finally {
          await statement.close();
        }
      },
      () => connection.cancelSent(),
    );
    const executor = {
      query,
      interrupt,
      async close() {
        await connection.close();
        await db.terminate();
        worker.terminate();
      },
    };
    return this.fromExecutor(executor, { collation, timeoutMs });
  }
}
