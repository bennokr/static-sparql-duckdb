import { QueryEngine } from '@comunica/query-sparql';
import { DuckDBQuerySource, SERVICES, sourceContext } from './query-source.mjs';
import { localizeTextSearch } from './text-search-syntax.mjs';
import { GUARD, Guard } from './guard.mjs';

export { QueryTimeoutError } from './guard.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;

// Runtime-independent core. Use StaticRdfEngine.create() from the package entry point
// (src/index.node.mjs or src/index.browser.mjs), which opens the database for the current runtime.
export class StaticRdfEngine {
  constructor(executor, manifest, options = {}) {
    this.executor = executor;
    this.manifest = manifest;
    this.source = new DuckDBQuerySource(executor, manifest, options);
    this.comunica = new QueryEngine();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.context = sourceContext(this.source);
    this.services = {};
  }

  /**
   * Federation: answer `SERVICE <iri> { ... }` from another static database. The clause body runs on `engine`,
   * the rest of the query on this database; nothing is fetched over the network. See DuckDBQuerySource.federate.
   */
  attachService(iri, engine) {
    this.services[iri] = { source: engine.source, engine };
    this.context = this.context.set(SERVICES, this.services);
  }
  static async fromExecutor(executor, options = {}) {
    const rows = await executor.query("SELECT value FROM metadata WHERE key='manifest'");
    if (!rows.length) throw new Error('Not a static RDF database: metadata manifest missing');
    return new this(executor, JSON.parse(rows[0].value), options);
  }
  /** Runs a Comunica query under a deadline (`timeoutMs`, default 120 s, 0 disables); see Guard. */
  guarded(method, sparql) {
    const interrupt = () =>
      [this, ...Object.values(this.services).map(service => service.engine)].forEach(e =>
        e.executor.interrupt?.(),
      );
    const guard = new Guard(this.timeoutMs, interrupt);
    return guard.run(() => this.comunica[method](localizeTextSearch(sparql), this.context.set(GUARD, guard)));
  }
  /** Returns a Comunica BindingsStream (RDF/JS terms). */
  queryBindings(sparql) {
    return this.guarded('queryBindings', sparql);
  }
  /** Returns a Comunica quad stream for CONSTRUCT and DESCRIBE queries. */
  queryQuads(sparql) {
    return this.guarded('queryQuads', sparql);
  }

  async close() {
    await this.executor.close?.();
  }
}
