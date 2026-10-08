import { QueryEngine } from '@comunica/query-sparql';
import { DuckDBQuerySource, sourceContext } from './query-source.mjs';
import { localizeTextSearch } from './text-search-syntax.mjs';

// Runtime-independent core. Use StaticRdfEngine.create() from the package entry point
// (src/index.node.mjs or src/index.browser.mjs), which opens the database for the current runtime.
export class StaticRdfEngine {
  constructor(executor, manifest, options = {}) {
    this.executor = executor;
    this.manifest = manifest;
    this.source = new DuckDBQuerySource(executor, manifest, options);
    this.comunica = new QueryEngine();
    this.context = sourceContext(this.source);
  }
  static async fromExecutor(executor, options = {}) {
    const rows = await executor.query("SELECT value FROM metadata WHERE key='manifest'");
    if (!rows.length) throw new Error('Not a static RDF database: metadata manifest missing');
    return new this(executor, JSON.parse(rows[0].value), options);
  }
  /** Returns a Comunica BindingsStream (RDF/JS terms). */
  queryBindings(sparql) {
    return this.comunica.queryBindings(localizeTextSearch(sparql), this.context);
  }
  /** Returns a Comunica quad stream for CONSTRUCT and DESCRIBE queries. */
  queryQuads(sparql) {
    return this.comunica.queryQuads(localizeTextSearch(sparql), this.context);
  }

  async close() {
    await this.executor.close?.();
  }
}
