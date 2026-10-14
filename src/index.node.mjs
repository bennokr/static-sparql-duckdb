import { StaticRdfEngine as Core } from './engine.mjs';
import { openNative } from './native.mjs';
import { openWasm } from './wasm-node.mjs';

export class StaticRdfEngine extends Core {
  /**
   * @param {{database: string, backend?: 'native'|'wasm', collation?: string}} options
   *   database: path to a graph.duckdb file. backend: 'native' (default) or 'wasm' (DuckDB-Wasm, in memory).
   *   collation: DuckDB collation (e.g. 'en') for string ORDER BY; default binary codepoint order.
   *   timeoutMs: per-query deadline (default 120000; 0 disables). A query past it fails with QueryTimeoutError.
   */
  static async create({ database, backend = 'native', collation, timeoutMs }) {
    if (/^https?:\/\//.test(database))
      throw new Error('Remote databases need a browser (src/index.browser.mjs)');
    const executor =
      backend === 'wasm' ? await openWasm({ path: database }) : await openNative(database, true);
    return this.fromExecutor(executor, { collation, timeoutMs });
  }
}
