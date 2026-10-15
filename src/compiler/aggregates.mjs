import { XSD } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { expressionKind, isVariable } from './context.mjs';
import { compileExpression } from './expressions.mjs';
import { raw, sql } from './sql.mjs';

const NUMERIC_TYPES = new Set(['integer', 'decimal', 'float', 'double']);

/**
 * A dictionary-encoded numeric literal built in SQL, in the same JSON form `encodeTerm` produces. The lexical form of
 * a number needs no JSON escaping, and plain concatenation avoids the JSON extension, which DuckDB-Wasm would have to
 * download on first use.
 */
const literalSql = (lexical, datatype) => sql`'["L","' || ${lexical} || '","","${raw(XSD + datatype)}"]'`;

const numericRef = (fragment, numericType, termSql) => ({
  kind: 'aggregate',
  termSql,
  native: { sql: fragment, type: 'numeric', numericType },
});

/** What identifies a term: its dictionary id, or its encoded form for a value the dictionary may not hold. */
const identity = ref => (ref.kind === 'computed' ? ref.termSql : ref.id);

function countAggregate(bindings, agg) {
  const argument = agg.expression;
  let counted;
  if (expressionKind(argument) === 'wildcard') {
    if (agg.distinct) unsupported('COUNT(DISTINCT *)');
    counted = raw('*');
  } else if (isVariable(argument)) {
    const ref = bindings.get(argument.term.value);
    if (!ref || !['term', 'computed'].includes(ref.kind))
      unsupported('COUNT over a score or unknown variable');
    counted = sql`${raw(agg.distinct ? 'DISTINCT ' : '')}${identity(ref)}`;
  } else {
    return unsupported('COUNT over an expression');
  }
  const count = sql`COUNT(${counted})`;
  return {
    ...numericRef(count, 'integer', literalSql(sql`CAST(${count} AS VARCHAR)`, 'integer')),
    nullable: false,
  };
}

/** The value expression of SUM/AVG/MIN/MAX: a bound variable with a materialized typed predicate. */
function aggregateArgument(ctx, bindings, agg) {
  if (!isVariable(agg.expression)) unsupported(`${agg.aggregator} over an expression`);
  const ref = bindings.get(agg.expression.term.value);
  if (!ref || ref.kind !== 'term') unsupported(`${agg.aggregator} over a computed or unknown variable`);
  // An unbound value is a SPARQL error for SUM/AVG, which SQL would silently skip.
  if (ref.nullable) unsupported(`${agg.aggregator} over a variable that can be unbound`);
  return { ref, value: compileExpression(ctx, bindings, agg.expression) };
}

function sumOrAverage(ctx, bindings, agg) {
  const { value } = aggregateArgument(ctx, bindings, agg);
  if (value.type !== 'numeric' || !NUMERIC_TYPES.has(value.numericType))
    unsupported(`${agg.aggregator} requires a materialized numeric predicate`);
  const distinct = raw(agg.distinct ? 'DISTINCT ' : '');
  const exact = ['integer', 'decimal'].includes(value.numericType);
  if (agg.aggregator === 'sum') {
    const total = sql`SUM(${distinct}${value.sql})`;
    // SUM of nothing is 0 in SPARQL (there are no empty groups when grouping).
    const result = exact ? sql`COALESCE(${total}, 0)` : sql`COALESCE(${total}, 0e0)`;
    const lexical =
      value.numericType === 'integer' ? sql`CAST(${result} AS VARCHAR)` : sql`CAST(${result} AS VARCHAR)`;
    return {
      ...numericRef(result, value.numericType, literalSql(lexical, value.numericType)),
      nullable: false,
    };
  }
  // AVG of integers or decimals is a decimal: divide exactly instead of using DuckDB's DOUBLE average.
  const average = exact
    ? sql`(CAST(SUM(${distinct}${value.sql}) AS DECIMAL(38,18)) / CAST(COUNT(${distinct}${value.sql}) AS DECIMAL(38,18)))`
    : sql`AVG(${distinct}${value.sql})`;
  const type = exact ? 'decimal' : value.numericType;
  return { ...numericRef(average, type, literalSql(sql`CAST(${average} AS VARCHAR)`, type)), nullable: true };
}

/** MIN/MAX return one of the input terms, so keep its dictionary id instead of rebuilding a literal. */
function extremum(ctx, bindings, agg) {
  const { ref, value } = aggregateArgument(ctx, bindings, agg);
  if (value.type === 'custom' || value.type === 'rdf' || value.type === 'datatype')
    unsupported(`${agg.aggregator} over this kind of value`);
  const pick = raw(agg.aggregator === 'min' ? 'arg_min' : 'arg_max');
  const best = agg.aggregator === 'min' ? sql`MIN(${value.sql})` : sql`MAX(${value.sql})`;
  return {
    kind: 'aggregate',
    termSql: sql`(SELECT term FROM terms WHERE id=${pick}(${ref.id}, ${value.sql}))`,
    native: { sql: best, type: value.type, numericType: value.numericType },
    nullable: true,
  };
}

const COMPILERS = {
  count: (ctx, bindings, agg) => countAggregate(bindings, agg),
  sum: sumOrAverage,
  avg: sumOrAverage,
  min: extremum,
  max: extremum,
};

function compileAggregate(ctx, bindings, agg) {
  const compiler = COMPILERS[agg.aggregator];
  if (!compiler) unsupported(`Aggregate ${agg.aggregator}`);
  return compiler(ctx, bindings, agg);
}

/**
 * `[extend | filter]* group(body)` — GROUP BY with aggregates, HAVING (a filter above the group) and the
 * renames that SELECT (expr AS ?x) produces. Returns undefined when the operation is not shaped like that.
 */
export function peelAggregation(body) {
  const above = [];
  let node = body;
  while (node.type === 'extend' || node.type === 'filter') {
    above.push(node);
    node = node.input;
  }
  return node.type === 'group' ? { group: node, above: above.reverse() } : undefined;
}

/**
 * Output bindings of a grouped query: the group variables (their ids are the GROUP BY keys) and one aggregate
 * ref per aggregate; extends rename them, filters become HAVING conditions.
 */
export function compileAggregation(ctx, relation, { group, above }) {
  const outputs = new Map();
  const groupKeys = [];
  for (const variable of group.variables) {
    const ref = relation.bindings.get(variable.value);
    if (!ref || !['term', 'computed'].includes(ref.kind)) unsupported('GROUP BY on an unknown variable');
    outputs.set(variable.value, ref);
    groupKeys.push(identity(ref));
  }
  for (const agg of group.aggregates) {
    outputs.set(agg.variable.value, compileAggregate(ctx, relation.bindings, agg));
  }
  const having = [];
  ctx.grouped = true; // typed values of group variables are read with ANY_VALUE
  for (const step of above) {
    if (step.type === 'filter') {
      const condition = compileExpression(ctx, outputs, step.expression);
      if (condition.type !== 'boolean') unsupported('Unsupported HAVING effective boolean value');
      having.push(condition.sql);
    } else if (isVariable(step.expression) && outputs.has(step.expression.term.value)) {
      outputs.set(step.variable.value, outputs.get(step.expression.term.value));
    } else {
      unsupported('Computed expression over aggregates');
    }
  }
  return { outputs, groupKeys, having };
}
