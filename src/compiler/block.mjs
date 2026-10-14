import { unsupported } from './errors.mjs';
import { compileExpression } from './expressions.mjs';
import { FromItem, Select } from './select.mjs';
import { join, param, raw, sql } from './sql.mjs';
import { encodeTerm } from '../terms.mjs';
import { isDescriptorPattern, parseTextSearch, readDescriptor, searchSql } from './text-search.mjs';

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
  constructor(ctx) {
    this.ctx = ctx;
    this.from = [];
    this.conditions = [];
    this.bindings = new Map();
    this.filters = [];
    this.descriptors = [];
    this.valuesRefs = new Map(); // VALUES variables -> ref
    this.patternVars = new Set();
  }

  bind(term, ref) {
    if (term.termType !== 'Variable') {
      this.conditions.push(sql`${ref.id}=${this.ctx.termId(term)}`);
      return;
    }
    if (ref.owner) this.patternVars.add(term.value);
    const old = this.bindings.get(term.value);
    if (!old) {
      this.bindings.set(term.value, ref);
      return;
    }
    if (old.kind === 'score' || ref.kind === 'score') unsupported('Joining computed scores as RDF terms');
    this.conditions.push(sql`${old.id}=${ref.id}`);
    this.bindings.set(term.value, mergeRefs(old, ref));
  }

  optionalPattern(p) {
    if (isDescriptorPattern(p) || p.graph.termType !== 'DefaultGraph')
      unsupported('Unsupported OPTIONAL pattern');
    const shared = [p.subject, p.predicate, p.object]
      .filter(term => term.termType === 'Variable' && this.bindings.has(term.value))
      .map(term => term.value);
    const anchor = shared.length ? this.bindings.get(shared[0]) : this.bindings.values().next().value;
    if (!anchor?.owner || shared.some(name => this.bindings.get(name).nullable))
      unsupported('OPTIONAL over nullable bindings');

    const alias = this.ctx.fresh('o');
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
    const right = new Block(this.ctx);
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
    const alias = this.ctx.fresh('o');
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
    const alias = this.ctx.fresh('t');
    const owner = new FromItem(raw('triples'), alias);
    this.from.push(owner);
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
    const alias = this.ctx.fresh('search');
    this.from.push(new FromItem(sql`(${searchSql(mode, query)})`, alias));
    this.bind(result, { id: raw(alias + '.id'), kind: 'term' });
    if (score) this.bind(score, { id: raw(alias + '.score'), kind: 'score' });
  }

  /**
   * An inline VALUES table (e.g. the result of a federated SERVICE) joined into the statement. Each term is mapped to
   * its dictionary id by one hash join on `terms` (NULL if it is not in the dictionary: it then matches no triple),
   * and its encoded form travels along as `termSql` so that values the dictionary lacks (computed counts, say) can still
   * be returned. Such variables are marked `computed` once the block is complete and can only be projected.
   * UNDEF cells are left to Comunica.
   */
  addValues(op) {
    const names = op.variables.map(v => v.value);
    if (!op.bindings.length) unsupported('Empty VALUES');
    const rows = op.bindings.map(binding =>
      names.map(name => {
        if (!binding['?' + name]) unsupported('VALUES with UNDEF');
        return param(encodeTerm(binding['?' + name]));
      }),
    );
    const alias = this.ctx.fresh('val');
    const column = i => raw(`${alias}r.k${i}`);
    const joins = names.map(
      (_, i) =>
        sql` LEFT JOIN terms ${raw(`${alias}t${i}`)} ON ${raw(`${alias}t${i}`)}.h=md5_number_lower(${column(i)}) AND ${raw(`${alias}t${i}`)}.term=${column(i)}`,
    );
    const select = join(
      names.flatMap((_, i) => [raw(`${alias}t${i}.id AS c${i}`), sql`${column(i)} AS ${raw(`k${i}`)}`]),
      ',',
    );
    const values = join(
      rows.map(row => sql`(${join(row, ',')})`),
      ',',
    );
    const columns = names.map((_, i) => 'k' + i).join(',');
    const table = sql`(SELECT ${select} FROM (VALUES ${values}) AS ${raw(`${alias}r(${columns})`)}${join(joins, '')})`;
    this.from.push(new FromItem(table, alias));
    names.forEach((name, i) => {
      const ref = { id: raw(`${alias}.c${i}`), kind: 'term', termSql: raw(`${alias}.k${i}`) };
      this.valuesRefs.set(name, ref);
      this.bind({ termType: 'Variable', value: name }, ref);
    });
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
      case 'values':
        return this.addValues(op);
      case 'union':
        return unsupported('UNION nested inside joins or filters');
      default:
        return unsupported(`Unsupported algebra: ${op.type}`);
    }
  }

  /** A VALUES variable no triple pattern binds holds terms the dictionary may lack: it can only be projected. */
  checkValues() {
    for (const [name, ref] of this.valuesRefs) if (!this.patternVars.has(name)) ref.kind = 'computed';
  }

  applyFilters() {
    this.checkValues();
    for (const filter of this.filters.splice(0)) {
      const value = compileExpression(this.ctx, this.bindings, filter);
      if (value.type !== 'boolean') unsupported('Unsupported FILTER effective boolean value');
      this.conditions.push(value.sql);
    }
  }
}

export function flatBlock(ctx, op) {
  const block = new Block(ctx);
  block.visit(op);
  block.addDescriptors();
  block.applyFilters();
  return block;
}
