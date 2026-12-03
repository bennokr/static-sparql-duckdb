import { unsupported } from './errors.mjs';
import { arithmetic } from './arithmetic.mjs';
import { compileExpression } from './expressions.mjs';
import { FromItem, Select } from './select.mjs';
import { raw, sql } from './sql.mjs';
import { isDescriptorPattern, parseTextSearch, readDescriptor, searchSql } from './text-search.mjs';

const isGround = t => t.termType === 'Quad' ? [t.subject, t.predicate, t.object].every(isGround) : t.termType !== 'Variable';

/** Merges a second binding of the same variable into the first (typed/plain flags carry over). */
function mergeRefs(old, ref) {
  if (!old.typed && ref.typed)
    return { ...old, typed: ref.typed, owner: ref.owner, plain: old.plain || ref.plain };
  if (!old.plain && ref.plain) return { ...old, plain: true };
  return old;
}

/**
 * One flat SELECT: triple and search relations joined on shared variables, plus its FILTERs.
 * A ref describes a variable's source column: {id, kind, typed?, plain?, owner?}.
 */
export class Block {
  // `prefix` keeps the aliases of a subquery (EXISTS) apart from those of the query around it, which it refers to
  constructor(ctx, prefix = '') {
    this.ctx = ctx;
    this.prefix = prefix;
    this.from = [];
    this.conditions = [];
    this.bindings = new Map();
    this.filters = [];
    this.descriptors = [];
    this.optionalCount = 0;
  }

  bind(term, ref) {
    if (term.termType !== 'Variable') {
      this.conditions.push(sql`${ref.id}=${this.ctx.termId(term)}`);
      return;
    }
    const old = this.bindings.get(term.value);
    if (!old) {
      this.bindings.set(term.value, ref);
      return;
    }
    if (['score', 'encoded', 'count', 'number'].some(k => old.kind === k || ref.kind === k)) unsupported('Joining computed values as RDF terms');
    this.conditions.push(sql`${old.id}=${ref.id}`);
    this.bindings.set(term.value, mergeRefs(old, ref));
  }

  optionalPattern(p) {
    if (isDescriptorPattern(p) || p.graph.termType !== 'DefaultGraph' || p.object.termType === 'Quad')
      unsupported('Unsupported OPTIONAL pattern');
    const shared = [p.subject, p.predicate, p.object]
      .filter(term => term.termType === 'Variable' && this.bindings.has(term.value))
      .map(term => term.value);
    const anchor = shared.length ? this.bindings.get(shared[0]) : this.bindings.values().next().value;
    if (!anchor?.owner || shared.some(name => this.bindings.get(name).nullable))
      unsupported('OPTIONAL over nullable bindings');

    const alias = this.prefix + 'o' + this.optionalCount++;
    const conditions = [];
    for (const [term, column] of [
      [p.subject, 's'],
      [p.predicate, 'p'],
      [p.object, 'o'],
    ]) {
      const id = raw(`${alias}.${column}`);
      if (term.termType !== 'Variable') conditions.push(sql`${id}=${this.ctx.termId(term)}`);
      else if (this.bindings.has(term.value)) conditions.push(sql`${id}=${this.bindings.get(term.value).id}`);
      else {
        this.bindings.set(term.value, {
          id,
          kind: 'term',
          owner: undefined,
          nullable: true,
          typed: undefined,
          plain: false,
        });
      }
    }
    const condition = conditions.reduce((a, b) => sql`${a} AND ${b}`);
    anchor.owner.leftJoin(raw('triples'), alias, condition);
  }

  optionalBlock(op) {
    const right = new Block(this.ctx, this.prefix + 'r');
    right.visit(op);
    right.addDescriptors();
    right.applyFilters();
    const shared = [...right.bindings.keys()].filter(name => this.bindings.has(name));
    if (shared.some(name => this.bindings.get(name).nullable || right.bindings.get(name).nullable))
      unsupported('OPTIONAL over nullable bindings');
    const anchor = shared.length ? this.bindings.get(shared[0]) : this.bindings.values().next().value;
    if (!anchor?.owner) unsupported('OPTIONAL without a left relation');

    const names = [...right.bindings.keys()];
    const columns = names.map((name, index) => sql`${right.bindings.get(name).id} AS ${raw(`"r${index}"`)}`);
    const select = new Select();
    select.columns = columns;
    select.from = right.from;
    select.where = right.conditions;
    const alias = this.prefix + 'o' + this.optionalCount++;
    const conditions = shared.map(name => {
      const rightIndex = names.indexOf(name);
      return sql`${raw(`${alias}."r${rightIndex}"`)}=${this.bindings.get(name).id}`;
    });
    anchor.owner.leftJoin(
      sql`(${select.toSql()})`,
      alias,
      conditions.reduce((a, b) => sql`${a} AND ${b}`, raw('TRUE')),
    );
    for (const [name, ref] of right.bindings) {
      if (this.bindings.has(name)) continue;
      this.bindings.set(name, {
        ...ref,
        id: raw(`${alias}."r${names.indexOf(name)}"`),
        owner: undefined,
        nullable: true,
      });
    }
  }

  visitLeftJoin(op) {
    if (op.expression) unsupported('OPTIONAL join expression');
    this.visit(op.input[0]);
    const right = op.input[1];
    const patterns = right.type === 'bgp' ? right.patterns : right.type === 'pattern' ? [right] : undefined;
    if (patterns?.length === 1) this.optionalPattern(patterns[0]);
    else this.optionalBlock(right);
  }

  addPattern(p) {
    if (isDescriptorPattern(p)) {
      this.descriptors.push(p);
      return;
    }
    if (p.graph.termType !== 'DefaultGraph') unsupported('Named graphs');
    const alias = this.prefix + 't' + this.from.length;
    const owner = new FromItem(raw('triples'), alias);
    this.from.push(owner);
    if (p.object.termType === 'Quad' && !isGround(p.object)) return this.addTripleTermPattern(p, alias, owner);
    const namedPredicate = p.predicate.termType === 'NamedNode' ? p.predicate.value : undefined;
    for (const [key, column] of [
      ['subject', 's'],
      ['predicate', 'p'],
      ['object', 'o'],
    ]) {
      const isObject = column === 'o' && namedPredicate !== undefined;
      this.bind(p[key], {
        id: raw(`${alias}.${column}`),
        kind: 'term',
        owner,
        typed: isObject ? this.ctx.manifest.typedPredicates[namedPredicate] : undefined,
        plain: isObject && (this.ctx.manifest.stringPredicates ?? []).includes(namedPredicate),
      });
    }
  }

  /** `?r rdf:reifies <<( ?s ?p ?o )>>`: the triple-term object is a row of `triple_terms`, whose components are bound as variables. */
  addTripleTermPattern(p, alias, owner) {
    const q = p.object, quad = new FromItem(raw('triple_terms'), 'q' + alias);
    if ([q.subject, q.predicate, q.object].some(t => t.termType === 'Quad')) unsupported('Nested triple terms');
    this.from.push(quad);
    this.bind(p.subject, { id: raw(`${alias}.s`), kind: 'term', owner });
    this.bind(p.predicate, { id: raw(`${alias}.p`), kind: 'term', owner });
    this.conditions.push(sql`${raw(`${alias}.o`)}=${raw(`q${alias}.id`)}`);
    this.bind(q.subject, { id: raw(`q${alias}.s`), kind: 'term', owner: quad });
    this.bind(q.predicate, { id: raw(`q${alias}.p`), kind: 'term', owner: quad });
    this.bind(q.object, { id: raw(`q${alias}.o`), kind: 'term', owner: quad });
  }

  /** BIND(a + b AS ?v): a new variable holding a computed term, unbound where the arithmetic is an error. */
  visitExtend(op) {
    this.visit(op.input);
    const name = op.variable.value;
    if (this.bindings.has(name)) unsupported('BIND of a bound variable');
    this.bindings.set(name, { id: arithmetic(this.ctx, this.bindings, op.expression), kind: 'encoded', nullable: true });
  }

  /** MINUS: no row of the left side is kept that agrees with a row of the right on the variables they share (none shared: nothing is removed). */
  visitMinus(op) {
    this.visit(op.input[0]);
    const right = flatBlock(this.ctx, op.input[1], `m${++this.ctx.existences}_`), correlations = [];
    for (const [name, ref] of right.bindings) {
      const left = this.bindings.get(name);
      if (!left) continue;
      if (left.nullable || ref.nullable) unsupported('MINUS over a variable that may be unbound');
      correlations.push(sql`${ref.id}=${left.id}`);
    }
    if (!correlations.length) return;
    const select = new Select();
    select.from = right.from;
    select.where = [...right.conditions, ...correlations];
    this.conditions.push(sql`NOT EXISTS (${select.toSql()})`);
  }

  addService(op) {
    this.addSearch(parseTextSearch(op, this.ctx.manifest));
  }

  /** Turns the collected descriptor patterns into one search relation per descriptor subject. */
  addDescriptors() {
    const bySubject = new Map();
    for (const p of this.descriptors) {
      const key = p.subject.termType + ':' + p.subject.value;
      bySubject.set(key, [...(bySubject.get(key) ?? []), p]);
    }
    for (const patterns of bySubject.values()) this.addSearch(readDescriptor(patterns, this.ctx.manifest));
  }

  addSearch({ query, mode, result, score }) {
    const alias = this.prefix + 'search' + this.from.length;
    this.from.push(new FromItem(sql`(${searchSql(mode, query)})`, alias));
    this.bind(result, { id: raw(alias + '.id'), kind: 'term' });
    if (score) this.bind(score, { id: raw(alias + '.score'), kind: 'score' });
  }

  /** Walks a join/bgp/filter tree, collecting patterns, services and filters. */
  visit(op) {
    switch (op.type) {
      case 'filter':
        this.filters.push(op.expression);
        return this.visit(op.input);
      case 'join':
        return op.input.forEach(input => this.visit(input));
      case 'leftjoin':
        return this.visitLeftJoin(op);
      case 'bgp':
        return op.patterns.forEach(p => this.addPattern(p));
      case 'pattern':
        return this.addPattern(op);
      case 'service':
        return this.addService(op);
      case 'extend':
        return this.visitExtend(op);
      case 'minus':
        return this.visitMinus(op);
      case 'union':
        return unsupported('UNION nested inside joins or filters');
      default:
        return unsupported(`Unsupported algebra: ${op.type}`);
    }
  }

  applyFilters() {
    for (const filter of this.filters.splice(0)) {
      const value = compileExpression(this.ctx, this.bindings, filter);
      if (value.type !== 'boolean') unsupported('Unsupported FILTER effective boolean value');
      this.conditions.push(value.sql);
    }
  }
}

export function flatBlock(ctx, op, prefix = '') {
  const block = new Block(ctx, prefix);
  block.visit(op);
  block.addDescriptors();
  block.applyFilters();
  return block;
}
