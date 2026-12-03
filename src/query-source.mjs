import { QueryEngine } from '@comunica/query-sparql';
import { ActionContext } from '@comunica/core';
import { KeysQueryOperation } from '@comunica/context-entries';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import { ArrayIterator, TransformIterator } from 'asynciterator';
import { compile, UnsupportedAlgebraError, UnsupportedServiceError } from './compiler/index.mjs';
import { validateCollation } from './compiler/ordering.mjs';
import { factory, decodeTerm, XSD } from './terms.mjs';
import { localizeTextSearch } from './text-search-syntax.mjs';

/** Operations the source accepts: everything it can try to compile, or just triple-pattern joins and search. */
const FULL_SHAPE = [
  ...[
    'pattern',
    'bgp',
    'join',
    'leftjoin',
    'filter',
    'project',
    'slice',
    'orderby',
    'distinct',
    'union',
    'minus',
    'group',
    'extend',
    'service',
  ],
  'expression',
];
const BASIC_SHAPE = ['pattern', 'bgp', 'join', 'service'];

const shape = types => ({
  type: 'disjunction',
  children: types.map(type => ({
    type: 'operation',
    operation: {
      operationType: 'type',
      type,
      ...(type === 'expression' && { extensionFunctions: [XSD + 'decimal'] }),
    },
  })),
});

/** Unsupported algebra goes to Comunica, except SERVICE, which would otherwise be fetched over the network. */
const isFallbackError = e => e instanceof UnsupportedAlgebraError && !(e instanceof UnsupportedServiceError);

/**
 * A Comunica query source over one DuckDB database. It receives algebra subtrees and runs each as one SQL
 * statement. A subtree the compiler cannot express (e.g. REGEX, arithmetic in FILTER) is not an error: it is
 * evaluated by a nested Comunica engine that sees only a "basic" source, so just the triple patterns and
 * searches inside it are pushed down.
 *
 * `calls` records every SQL statement; `fallbacks` records why a subtree was handed to Comunica.
 */
export class DuckDBQuerySource {
  /** options.collation: DuckDB collation (e.g. 'en') for string ORDER BY; default is binary codepoint order. */
  constructor(executor, manifest, options = {}) {
    if (options.collation) validateCollation(options.collation);
    this.executor = executor;
    this.manifest = manifest;
    this.options = options;
    this.referenceValue = options.basic ? 'urn:static-rdf:duckdb:basic' : 'urn:static-rdf:duckdb';
    this.calls = options.calls ?? [];
    this.fallbacks = [];
    this.bindingsFactory = new BindingsFactory(factory);
  }

  async getFilterFactor() {
    return 1;
  }

  async getSelectorShape() {
    return shape(this.options.basic ? BASIC_SHAPE : FULL_SHAPE);
  }

  queryBindings(operation, _context, options) {
    if (options?.joinBindings || options?.filterBindings) throw new Error('Bound joins are not advertised');
    let plan;
    try {
      plan = compile(operation, this.manifest, this.options);
    } catch (e) {
      if (this.options.basic || !isFallbackError(e)) throw e;
      return this.fallback(operation, e);
    }
    return this.execute(plan);
  }

  execute(plan) {
    const call = { ...plan, started: performance.now() };
    this.calls.push(call);
    const stream = new TransformIterator(
      async () => {
        try {
          const rows = await this.executor.query(plan.sql, plan.params);
          const terms = await this.resolve(plan, rows);
          call.rows = rows.length;
          call.elapsedMs = performance.now() - call.started;
          return new ArrayIterator(
            rows.map(row => this.toBindings(plan, row, terms)),
            { autoStart: false },
          );
        } catch (e) {
          call.error = e.message;
          throw e;
        }
      },
      { autoStart: false },
    );
    stream.setProperty('metadata', {
      state: new MetadataValidationState(),
      cardinality: { type: 'estimate', value: this.manifest.counts.triples },
      variables: plan.columns.map(c => ({ variable: factory.variable(c.name), canBeUndef: c.nullable })),
      requestTime: 0,
    });
    return stream;
  }

  /** A layout that returns ids (options.resolveIds) turns the ids of a result into terms with one query for all of them. */
  async resolve(plan, rows) {
    const columns = plan.columns.filter(c => c.resolve);
    if (!columns.length) return undefined;
    const ids = new Set(rows.flatMap(row => columns.map(c => row[c.column]).filter(id => id !== null && id !== undefined)).map(String));
    return this.options.resolveIds(this.executor, ids);
  }

  toBindings(plan, row, terms) {
    const entries = plan.columns
      .filter(c => row[c.column] !== null && row[c.column] !== undefined)
      .map(c => [factory.variable(c.name), this.toTerm(c, row[c.column], terms)]);
    return this.bindingsFactory.bindings(entries);
  }

  toTerm(column, value, terms) {
    if (column.resolve) return decodeTerm(terms.get(String(value)));
    return column.kind === 'score'
      ? factory.literal(String(value), factory.namedNode(XSD + 'double'))
      : decodeTerm(value);
  }

  /** Runs `operation` in a nested Comunica engine over a basic (patterns + search only) source. */
  fallback(operation, reason) {
    if (!reason.message.startsWith('OPTIONAL')) this.fallbacks.push({ reason: reason.message });
    this.basic ??= new DuckDBQuerySource(this.executor, this.manifest, {
      ...this.options,
      basic: true,
      calls: this.calls,
    });
    this.engine ??= new QueryEngine();
    // Comunica tags the root with the source it was assigned to; drop that so the nested engine assigns afresh.
    const { metadata: _assigned, ...unassigned } = operation;
    // Comunica 5 gives the metadata of a result through `query()`, not as a property of the stream `queryBindings()` returns.
    const nested = this.engine.query(unassigned, sourceContext(this.basic));
    const stream = new TransformIterator(async () => (await nested).execute(), { autoStart: false });
    nested.then(
      async result => {
        const metadata = await result.metadata();
        // a result lists its variables as terms; a source's stream lists them as {variable, canBeUndef}
        const variables = metadata.variables.map(v => (v.variable ? v : { variable: v, canBeUndef: Boolean(metadata.canContainUndefs) }));
        stream.setProperty('metadata', { ...metadata, variables });
      },
      error => stream.destroy(error),
    );
    return stream;
  }

  toString() {
    return 'DuckDBQuerySource';
  }
}

export function sourceContext(source) {
  return new ActionContext().set(KeysQueryOperation.querySources, [{ source }]);
}

export async function executeWithComunica(sparql, source, engine = new QueryEngine()) {
  const stream = await engine.queryBindings(localizeTextSearch(sparql), sourceContext(source));
  return stream.toArray();
}
