import { flatBlock } from './block.mjs';
import { Select } from './select.mjs';
import { XSD } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { expressionKind, isVariable } from './context.mjs';
import { constantValue, nativeValue } from './native-values.mjs';
import { param, raw, sql } from './sql.mjs';

const COMPARISONS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const SQL_COMPARATOR = { '!=': '<>' };
const NULL_BOOLEAN = { sql: raw('NULL::BOOLEAN'), type: 'boolean' };

/** Target of an xsd:decimal(...) / xsd:double(...) call, or undefined for any other expression. */
function castTarget(e) {
  if (expressionKind(e) !== 'named') return undefined;
  const fn = e.name?.value ?? e.function?.value;
  return { [XSD + 'decimal']: 'decimal', [XSD + 'double']: 'double' }[fn];
}

/**
 * Compiles a SPARQL expression to a typed SQL fragment {sql, type, numericType?}.
 * `bindings` maps variable names to refs; throws UnsupportedAlgebraError for anything not natively supported.
 */
export function compileExpression(ctx, bindings, e, cast = false) {
  const kind = expressionKind(e);
  if (kind === 'term') return termExpression(ctx, bindings, e.term, cast);
  if (kind === 'existence') return existenceExpression(ctx, bindings, e);
  const target = castTarget(e);
  if (target) return castExpression(ctx, bindings, e, target);
  if (kind !== 'operator') unsupported('Unsupported SPARQL expression');
  return operatorExpression(ctx, bindings, e);
}

/**
 * FILTER [NOT] EXISTS { ... }: a correlated subquery over the group's own patterns, joined to the outer query on the variables
 * both bind. (An outer variable that may be unbound would make the group's variable free, which an equality cannot say.)
 */
function existenceExpression(ctx, bindings, e) {
  const inner = flatBlock(ctx, e.input, `e${++ctx.existences}_`), correlations = [];
  for (const [name, ref] of inner.bindings) {
    const outer = bindings.get(name);
    if (!outer) continue;
    if (outer.nullable) unsupported('EXISTS over a variable that may be unbound');
    correlations.push(sql`${ref.id}=${outer.id}`);
  }
  const select = new Select();
  select.from = inner.from;
  select.where = [...inner.conditions, ...correlations];
  return { sql: sql`${raw(e.not ? 'NOT EXISTS' : 'EXISTS')} (${select.toSql()})`, type: 'boolean' };
}

function termExpression(ctx, bindings, term, cast) {
  if (term.termType !== 'Variable') return constantValue(ctx, term);
  const ref = bindings.get(term.value);
  if (!ref) unsupported('Unknown variable in filter/order');
  return nativeValue(ctx, ref, cast);
}

/** The single argument of `STR(?v)`, which is all the cast support accepts. */
function strArgument(e, target) {
  const arg = e.args[0];
  if (e.args.length !== 1 || arg.operator !== 'str' || arg.args?.length !== 1) {
    unsupported(`Only xsd:${target}(STR(?value)) casts are supported`);
  }
  return arg.args[0];
}

/** xsd:decimal(STR(?v)) / xsd:double(STR(?v)) over a materialized numeric predicate. */
function castExpression(ctx, bindings, e, target) {
  const inner = strArgument(e, target);
  const value = compileExpression(ctx, bindings, inner, true);
  if (value.type !== 'numeric') unsupported(`xsd:${target} cast requires a materialized numeric predicate`);
  if (target === 'decimal') return numeric(sql`CAST(${value.sql} AS DECIMAL(38,18))`, 'decimal');
  const ref = isVariable(inner) ? bindings.get(inner.term.value) : undefined;
  if (ref?.kind === 'term' && value.numericType === 'decimal') {
    // Parse the lexical form: DECIMAL(38,18) -> DOUBLE can be off by an ulp, the string parse is correctly rounded.
    return numeric(lexicalAsDouble(ref), 'double');
  }
  return numeric(sql`CAST(${value.sql} AS DOUBLE)`, 'double');
}

const numeric = (fragment, numericType) => ({ sql: fragment, type: 'numeric', numericType });
const lexicalAsDouble = ref =>
  sql`TRY_CAST((SELECT json_extract_string(term,'$[1]') FROM terms WHERE id=${ref.id}) AS DOUBLE)`;

function operatorExpression(ctx, bindings, e) {
  const op = e.operator;
  if (op === 'lang') return languageExpression(ctx, bindings, e);
  if (op === 'datatype') return datatypeExpression(ctx, bindings, e);
  if (op === 'langmatches') return languageMatches(ctx, bindings, e);
  if (op === 'bound') return boundExpression(bindings, e);
  if (op === '&&' || op === '||') return connective(ctx, bindings, e);
  if (op === '!') {
    const a = compileExpression(ctx, bindings, e.args[0]);
    if (a.type !== 'boolean') unsupported('Unsupported EBV');
    return { sql: sql`NOT (${a.sql})`, type: 'boolean' };
  }
  if (COMPARISONS.has(op)) return comparison(ctx, bindings, e);
  return unsupported(`Unsupported expression operator: ${op}`);
}

function termArgument(bindings, e, name) {
  const arg = e.args?.[0];
  if (!arg || expressionKind(arg) !== 'term' || arg.term.termType !== 'Variable')
    unsupported(`${name} requires a variable term`);
  const ref = bindings.get(arg.term.value);
  if (!ref) unsupported(`${name} requires a bound variable`);
  return ref;
}

function termMetadata(bindings, e, name, column) {
  const ref = termArgument(bindings, e, name);
  return sql`(SELECT ${raw(column)} FROM terms WHERE id=${ref.id})`;
}

function boundExpression(bindings, e) {
  const ref = termArgument(bindings, e, 'bound');
  return { sql: sql`${ref.id} IS NOT NULL`, type: 'boolean' };
}

function languageExpression(_ctx, bindings, e) {
  if (e.args?.length !== 1) unsupported('lang requires one argument');
  return { sql: sql`COALESCE(${termMetadata(bindings, e, 'lang', 'language')}, '')`, type: 'string' };
}

function datatypeExpression(_ctx, bindings, e) {
  if (e.args?.length !== 1) unsupported('datatype requires one argument');
  return {
    sql: sql`NULLIF(${termMetadata(bindings, e, 'datatype', 'datatype')}, '')`,
    type: 'datatype',
  };
}

function languageMatches(ctx, bindings, e) {
  if (e.args?.length !== 2) unsupported('langMatches requires two arguments');
  const language = compileExpression(ctx, bindings, e.args[0]);
  const pattern = e.args[1];
  if (language.type !== 'string' || expressionKind(pattern) !== 'term' || pattern.term.termType !== 'Literal')
    unsupported('langMatches requires a constant string pattern');
  const range = pattern.term.value.toLowerCase();
  const lowerLanguage = sql`lower(${language.sql})`;
  return {
    sql:
      range === '*'
        ? sql`${lowerLanguage}<>''`
        : sql`${lowerLanguage}=${param(range)} OR starts_with(${lowerLanguage},${param(range + '-')})`,
    type: 'boolean',
  };
}

function connective(ctx, bindings, e) {
  const a = compileExpression(ctx, bindings, e.args[0]);
  const b = compileExpression(ctx, bindings, e.args[1]);
  if (a.type !== 'boolean' || b.type !== 'boolean')
    unsupported('Boolean connective requires boolean expressions');
  return { sql: sql`(${a.sql} ${raw(e.operator === '&&' ? 'AND' : 'OR')} ${b.sql})`, type: 'boolean' };
}

/** Float/double operands are compared in the wider floating type, as SPARQL numeric promotion requires. */
function promotedType(a, b) {
  const types = [a.numericType, b.numericType];
  if (types.includes('double')) return 'DOUBLE';
  return types.includes('float') ? 'FLOAT' : null;
}

function comparison(ctx, bindings, e) {
  const a = compileExpression(ctx, bindings, e.args[0]);
  const b = compileExpression(ctx, bindings, e.args[1]);
  if (a.type === 'datatype' || b.type === 'datatype') return datatypeComparison(a, b, e.operator);
  // A SPARQL type error yields an error result, which FILTER treats as false.
  if (a.type === 'custom' || b.type === 'custom' || a.type !== b.type) return NULL_BOOLEAN;
  const comparator = SQL_COMPARATOR[e.operator] ?? e.operator;
  const promotion = a.type === 'numeric' ? promotedType(a, b) : null;
  const [left, right] = promotion
    ? [sql`CAST(${a.sql} AS ${raw(promotion)})`, sql`CAST(${b.sql} AS ${raw(promotion)})`]
    : [a.sql, b.sql];
  return { sql: sql`(${left} ${raw(comparator)} ${right})`, type: 'boolean' };
}

function datatypeComparison(a, b, operator) {
  const [datatype, other] = a.type === 'datatype' ? [a, b] : [b, a];
  if (!other.term || other.term.termType !== 'NamedNode')
    unsupported('datatype must be compared with a named node');
  const comparator = SQL_COMPARATOR[operator] ?? operator;
  return {
    sql: sql`(${datatype.sql} ${raw(comparator)} ${param(other.term.value)})`,
    type: 'boolean',
  };
}
