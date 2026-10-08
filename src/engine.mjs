import { QueryEngine } from '@comunica/query-sparql';
import { DuckDBQuerySource, sourceContext } from './query-source.mjs';

// Runtime-independent core. Use StaticRdfEngine.create() from the package entry point
// (src/index.node.mjs or src/index.browser.mjs), which opens the database for the current runtime.
export class StaticRdfEngine {
  constructor(executor, manifest) {
    this.executor = executor;
    this.manifest = manifest;
    this.source = new DuckDBQuerySource(executor, manifest);
    this.comunica = new QueryEngine();
    this.context = sourceContext(this.source);
  }
  static async fromExecutor(executor) {
    const rows = await executor.query("SELECT value FROM metadata WHERE key='manifest'");
    if (!rows.length) throw new Error('Not a static RDF database: metadata manifest missing');
    return new this(executor, JSON.parse(rows[0].value));
  }
  /** Returns a Comunica BindingsStream (RDF/JS terms). */
  queryBindings(sparql) { return this.comunica.queryBindings(sparql, this.context); }
  async close() { await this.executor.close?.(); }
}
