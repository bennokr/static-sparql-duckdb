import { QueryEngine } from '@comunica/query-sparql';
import { ActionContext, ActionContextKey } from '@comunica/core';
import { KeysQueryOperation } from '@comunica/context-entries';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import { Factory as AlgebraFactory, Util } from 'sparqlalgebrajs';
import { ArrayIterator, TransformIterator } from 'asynciterator';
import { compile, UnsupportedAlgebraError, UnsupportedServiceError } from './compiler/index.mjs';
import { validateCollation } from './compiler/ordering.mjs';
import { factory, decodeTerm, TS, XSD } from './terms.mjs';
import { localizeTextSearch } from './text-search-syntax.mjs';
import { GUARD } from './guard.mjs';

const AF = new AlgebraFactory();
const NO_METADATA = {
  state: new MetadataValidationState(),
  cardinality: { type: 'estimate', value: 0 },
  variables: [],
  requestTime: 0,
};

/** SERVICE IRI -> {source}: other databases that answer SERVICE clauses (see StaticRdfEngine.attachService). */
export const SERVICES = new ActionContextKey('urn:static-rdf:services');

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
    'service',
    'group',
    'extend',
    'values',
    'path',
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
    // a nested engine must see a different source than the one that delegated to it
    this.referenceValue =
      'urn:static-rdf:duckdb' + (options.basic ? ':basic' : options.nested ? ':nested' : '');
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

  queryBindings(operation, context, options) {
    if (options?.joinBindings || options?.filterBindings) throw new Error('Bound joins are not advertised');
    let plan;
    try {
      plan = compile(operation, this.manifest, this.options);
    } catch (e) {
      return this.handleUncompilable(e, operation, context);
    }
    return this.execute(plan, context?.get(GUARD));
  }

  /** What to do with algebra the compiler declined: federate mapped SERVICEs, fall back, or fail. */
  handleUncompilable(error, operation, context) {
    const guard = context?.get(GUARD);
    const services = context?.get(SERVICES);
    if (this.options.basic) throw error;
    // A SERVICE anywhere in the query is answered from a mapped database or the query fails: Comunica would fetch
    // the IRI over the network, also from a fallback.
    if (serviceNames(operation).some(name => name !== TS)) {
      if (!coversServices(operation, services))
        throw new UnsupportedServiceError('SERVICE without a mapped database');
      return this.federate(operation, services, guard);
    }
    if (!isFallbackError(error)) throw error;
    return this.fallback(operation, error, guard);
  }

  execute(plan, guard) {
    const call = { ...plan, started: performance.now() };
    this.calls.push(call);
    const stream = new TransformIterator(
      async () => {
        try {
          if (guard?.expired) return new ArrayIterator([]); // the guard already failed the query's stream
          const rows = await this.executor.query(plan.sql, plan.params);
          call.rows = rows.length;
          call.elapsedMs = performance.now() - call.started;
          return new ArrayIterator(
            rows.map(row => this.toBindings(plan, row)),
            { autoStart: false },
          );
        } catch (e) {
          call.error = e.message;
          // an interrupted statement fails with a DuckDB error; the guard already failed the query's stream
          if (guard?.expired) return new ArrayIterator([]);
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

  toBindings(plan, row) {
    const entries = plan.columns
      .filter(c => row[c.column] !== null && row[c.column] !== undefined)
      .map(c => [factory.variable(c.name), this.toTerm(c, row[c.column])]);
    return this.bindingsFactory.bindings(entries);
  }

  toTerm(column, value) {
    return column.kind === 'score'
      ? factory.literal(String(value), factory.namedNode(XSD + 'double'))
      : decodeTerm(value);
  }

  /**
   * Runs `operation` in a nested Comunica engine over a basic (patterns + search only) source.
   * `variant` names the source flavour; `services` maps SERVICE IRIs to other sources (federation).
   */
  fallback(operation, reason, guard) {
    if (!reason.message.startsWith('OPTIONAL')) this.fallbacks.push({ reason: reason.message });
    this.basic ??= new DuckDBQuerySource(this.executor, this.manifest, {
      ...this.options,
      basic: true,
      calls: this.calls,
    });
    return this.runNested(operation, sourceContext(this.basic, guard));
  }

  /**
   * A query with SERVICE clauses that the caller mapped to other databases. Each SERVICE body runs on its
   * database and the result replaces the clause as an inline VALUES table (a materialised bound join: exact for
   * any query shape, but the whole remote result is shipped). The rest runs here, so a query never reaches the
   * network. Only top-level SERVICE clauses are supported.
   */
  federate(operation, services, guard) {
    this.engine ??= new QueryEngine();
    const visible = variablesOutsideServices(operation);
    const resolved = replaceServices(operation, serviceOp =>
      this.materialize(serviceOp, services, guard, visible),
    );
    this.nested ??= new DuckDBQuerySource(this.executor, this.manifest, {
      ...this.options,
      nested: true,
      calls: this.calls,
    });
    // With the SERVICEs gone the rest is ordinary algebra with inline tables: compile it into one statement
    // when the compiler can, so that the materialised table is joined in the database and not per binding.
    const stream = new TransformIterator(
      async () => {
        const op = await resolved;
        try {
          return this.execute(compile(op, this.manifest, this.options), guard);
        } catch (e) {
          if (!isFallbackError(e)) throw e;
          return this.runNested(op, sourceContext(this.nested, guard));
        }
      },
      { autoStart: false },
    );
    stream.setProperty('metadata', NO_METADATA);
    return stream;
  }

  /** Runs one SERVICE body on its database and returns the solutions as a `values` operation. */
  async materialize(serviceOp, services, guard, visible) {
    const { engine } = services[serviceOp.name.value];
    // Only variables the rest of the query can see are shipped back: the intermediate variables of property paths
    // are bound in some UNION branches only, and would turn the table into one with UNDEF cells.
    const variables = Util.inScopeVariables(serviceOp.input).filter(variable => visible.has(variable.value));
    const input = withoutSourceAnnotations(serviceOp.input);
    const body = input.type === 'project' ? input : AF.createProject(input, variables);
    // the caller's deadline also bounds the other database's work
    const stream = await engine.comunica.queryBindings(
      body,
      guard ? engine.context.set(GUARD, guard) : engine.context,
    );
    const rows = await stream.toArray();
    // A variable that no row binds (such as the intermediate variables of a property path) is the same as an
    // absent column, and keeping it would make every row an UNDEF row.
    const bound = new Set(rows.flatMap(row => [...row].map(([variable]) => variable.value)));
    return {
      type: 'values',
      variables: variables.filter(variable => bound.has(variable.value)),
      bindings: rows.map(row =>
        Object.fromEntries([...row].map(([variable, term]) => ['?' + variable.value, term])),
      ),
    };
  }

  runNested(operation, context) {
    this.engine ??= new QueryEngine();
    const nested = Promise.resolve(operation).then(op => {
      // Comunica tags the root with the source it was assigned to; drop that so the nested engine assigns afresh.
      const { metadata: _assigned, ...unassigned } = op;
      return this.engine.queryBindings(unassigned, context);
    });
    const stream = new TransformIterator(() => nested, { autoStart: false });
    nested.then(
      inner => inner.getProperty('metadata', metadata => stream.setProperty('metadata', metadata)),
      () => stream.setProperty('metadata', NO_METADATA), // the failure itself is raised when the stream is read
    );
    return stream;
  }

  toString() {
    return 'DuckDBQuerySource';
  }
}

/** Names of the SERVICE operations in an algebra tree (any object carrying a `type` is an operation). */
function serviceNames(node, found = []) {
  if (Array.isArray(node)) node.forEach(item => serviceNames(item, found));
  else if (node?.type) {
    if (node.type === 'service') found.push(node.name?.value);
    Object.values(node).forEach(value => typeof value === 'object' && serviceNames(value, found));
  }
  return found;
}

/**
 * A copy of the tree without Comunica's `metadata` (source assignments of the query it came from) and without GRAPH
 * wrappers: the static files hold a default graph only, so a SERVICE body's GRAPH <g> { ... } reads that graph.
 */
function withoutSourceAnnotations(node) {
  if (Array.isArray(node)) return node.map(withoutSourceAnnotations);
  if (node?.type === 'graph') return withoutSourceAnnotations(node.input);
  if (node?.type === 'pattern') return AF.createPattern(node.subject, node.predicate, node.object);
  if (!node?.type || node.termType) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== 'metadata')
      .map(([key, value]) => [key, typeof value === 'object' ? withoutSourceAnnotations(value) : value]),
  );
}

/**
 * Names of the variables a SERVICE result is observed through: those mentioned outside every SERVICE, and those
 * the SERVICE bodies share (a join between two SERVICE clauses).
 */
function variablesOutsideServices(operation) {
  const outside = new Set();
  const inServices = [];
  const walk = (node, into) => {
    if (Array.isArray(node)) return node.forEach(item => walk(item, into));
    if (!node || typeof node !== 'object') return;
    if (node.termType === 'Variable') return into.add(node.value);
    if (node.type === 'service') {
      const names = new Set();
      walk(node.input, names);
      return inServices.push(names);
    }
    Object.entries(node).forEach(([key, value]) => key !== 'metadata' && walk(value, into));
  };
  walk(operation, outside);
  const counts = new Map();
  inServices.forEach(names => names.forEach(name => counts.set(name, (counts.get(name) ?? 0) + 1)));
  counts.forEach((count, name) => count > 1 && outside.add(name));
  return outside;
}

/** Whether a SERVICE operation occurs in the tree. */
const hasService = node =>
  Array.isArray(node)
    ? node.some(hasService)
    : !!node?.type &&
      (node.type === 'service' || Object.values(node).some(v => typeof v === 'object' && hasService(v)));

/**
 * Rebuilds the tree with each top-level SERVICE operation replaced by `await replace(service)`. Subtrees without a
 * SERVICE are kept as they are (RDF/JS quads are class instances that must not be copied).
 */
async function replaceServices(node, replace) {
  if (!hasService(node)) return node;
  if (Array.isArray(node)) return Promise.all(node.map(item => replaceServices(item, replace)));
  if (node.type === 'service') return replace(node);
  const copy = { ...node };
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'object') copy[key] = await replaceServices(value, replace);
  }
  return copy;
}

/** True if every SERVICE in the operation is mapped to a source; an unmapped one would be fetched over the network. */
function coversServices(operation, services) {
  return !!services && serviceNames(operation).every(name => name && services[name]);
}

export function sourceContext(source, guard) {
  const context = new ActionContext().set(KeysQueryOperation.querySources, [{ source }]);
  return guard ? context.set(GUARD, guard) : context;
}

export async function executeWithComunica(sparql, source, engine = new QueryEngine()) {
  const stream = await engine.queryBindings(localizeTextSearch(sparql), sourceContext(source));
  return stream.toArray();
}
