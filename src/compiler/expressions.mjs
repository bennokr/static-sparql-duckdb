import { XSD } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { expressionKind, isVariable } from './context.mjs';
import { constantValue, nativeValue } from './native-values.mjs';

const COMPARISONS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const SQL_COMPARATOR = { '!=': '<>' };
const NULL_BOOLEAN = { sql: 'NULL::BOOLEAN', type: 'boolean' };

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
  const target = castTarget(e);
  if (target) return castExpression(ctx, bindings, e, target);
  if (kind !== 'operator') unsupported('Unsupported SPARQL expression');
  return operatorExpression(ctx, bindings, e);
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
  if (target === 'decimal') return numeric(`CAST(${value.sql} AS DECIMAL(38,18))`, 'decimal');
  const ref = isVariable(inner) ? bindings.get(inner.term.value) : undefined;
  if (ref?.kind === 'term' && value.numericType === 'decimal') {
    // Parse the lexical form: DECIMAL(38,18) -> DOUBLE can be off by an ulp, the string parse is correctly rounded.
    return numeric(lexicalAsDouble(ref), 'double');
  }
  return numeric(`CAST(${value.sql} AS DOUBLE)`, 'double');
}

const numeric = (sql, numericType) => ({ sql, type: 'numeric', numericType });
const lexicalAsDouble = ref =>
  `TRY_CAST((SELECT json_extract_string(term,'$[1]') FROM terms WHERE id=${ref.id}) AS DOUBLE)`;

function operatorExpression(ctx, bindings, e) {
  const op = e.operator;
  if (op === '&&' || op === '||') return connective(ctx, bindings, e);
  if (op === '!') {
    const a = compileExpression(ctx, bindings, e.args[0]);
    if (a.type !== 'boolean') unsupported('Unsupported EBV');
    return { sql: `NOT (${a.sql})`, type: 'boolean' };
  }
  if (COMPARISONS.has(op)) return comparison(ctx, bindings, e);
  return unsupported(`Unsupported expression operator: ${op}`);
}

function connective(ctx, bindings, e) {
  const a = compileExpression(ctx, bindings, e.args[0]);
  const b = compileExpression(ctx, bindings, e.args[1]);
  if (a.type !== 'boolean' || b.type !== 'boolean')
    unsupported('Boolean connective requires boolean expressions');
  return { sql: `(${a.sql} ${e.operator === '&&' ? 'AND' : 'OR'} ${b.sql})`, type: 'boolean' };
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
  // A SPARQL type error yields an error result, which FILTER treats as false.
  if (a.type === 'custom' || b.type === 'custom' || a.type !== b.type) return NULL_BOOLEAN;
  const comparator = SQL_COMPARATOR[e.operator] ?? e.operator;
  const promotion = a.type === 'numeric' ? promotedType(a, b) : null;
  const [left, right] = promotion
    ? [`CAST(${a.sql} AS ${promotion})`, `CAST(${b.sql} AS ${promotion})`]
    : [a.sql, b.sql];
  return { sql: `(${left} ${comparator} ${right})`, type: 'boolean' };
}
