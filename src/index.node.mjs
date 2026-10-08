import { StaticRdfEngine as Core } from './engine.mjs';
import { openNative } from './native.mjs';
import { openWasm } from './wasm-node.mjs';

export class StaticRdfEngine extends Core {
  /**
   * @param {{database: string, backend?: 'native'|'wasm'}} options
   *   database: path to a graph.duckdb file. backend: 'native' (default) or 'wasm' (DuckDB-Wasm, in memory).
   */
  static async create({ database, backend = 'native' }) {
    if (/^https?:\/\//.test(database)) throw new Error('Remote databases need a browser (src/index.browser.mjs)');
    const executor = backend === 'wasm' ? await openWasm({ path: database }) : await openNative(database, true);
    return this.fromExecutor(executor);
  }
}
