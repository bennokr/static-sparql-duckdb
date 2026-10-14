import { SqlContext } from './context.mjs';
import { unsupported } from './errors.mjs';
import { peelModifiers } from './modifiers.mjs';
import { buildRelation } from './relation.mjs';
import { Select } from './select.mjs';
import { raw, sql } from './sql.mjs';
import { checkedInteger, orderKeys } from './ordering.mjs';
import { compileAggregation, peelAggregation } from './aggregates.mjs';

export { UnsupportedAlgebraError, UnsupportedServiceError } from './errors.mjs';

const quote = s => '"' + s.replaceAll('"', '""') + '"';

function projectedSql(ref) {
  if (ref.kind === 'score') return ref.id;
  return ref.termSql ?? sql`(SELECT term FROM terms WHERE id=${ref.id})`;
}

function projectionColumns(projection, relation) {
  return projection.map((name, index) => {
    const ref = relation.bindings.get(name);
    if (!ref) unsupported('Unbound projection');
    return {
      name,
      column: 'c' + index,
      kind: ref.kind === 'score' ? 'score' : 'term',
      nullable: relation.nullable(name),
      sql: projectedSql(ref),
    };
  });
}

/** DISTINCT sorts on keys added to the select list, which is only valid if every key derives from projected variables. */
function checkDistinctOrder(distinct, keys, projection) {
  if (distinct && keys.some(k => [...k.variables].some(v => !projection.includes(v)))) {
    unsupported('DISTINCT with ORDER BY on non-projected variables');
  }
}

/** ORDER BY terms; under DISTINCT the keys are select-list columns `oN`, otherwise the key expressions. */
function orderTerms(keys, distinct) {
  return keys.map((k, i) => {
    const direction = k.descending ? 'DESC NULLS LAST' : 'ASC NULLS FIRST';
    return sql`${distinct ? raw(`"o${i}"`) : k.sql}${k.collate} ${raw(direction)}`;
  });
}

function buildSelect({ columns, keys, relation, distinct, limit, offset, grouping }) {
  const select = new Select();
  select.distinct = distinct;
  select.columns = columns.map(c => sql`${c.sql} AS ${raw(quote(c.column))}`);
  if (distinct) select.columns.push(...keys.map((k, i) => sql`${k.sql} AS ${raw(`"o${i}"`)}`));
  select.from = relation.fromItems();
  select.where = relation.conditions;
  select.groupBy = grouping?.groupKeys ?? [];
  select.having = grouping?.having ?? [];
  select.orderBy = orderTerms(keys, distinct);
  select.limit = limit === undefined ? undefined : checkedInteger(limit);
  select.offset = offset ? checkedInteger(offset) : 0;
  return select;
}

/**
 * Compiles a Comunica algebra tree to one parameterized DuckDB statement.
 * Supported: a conjunctive default-graph SELECT (or a top-level UNION of such blocks) with FILTER, text-search
 * SERVICE, DISTINCT, ORDER BY, LIMIT and OFFSET. Anything else throws UnsupportedAlgebraError.
 */
export function compile(operation, manifest, options = {}) {
  const ctx = new SqlContext(manifest, options);
  const { body, projection: declared, ordering, limit, offset, distinct } = peelModifiers(operation);
  const aggregation = peelAggregation(body);
  const relation = buildRelation(ctx, aggregation ? aggregation.group.input : body);
  let grouping;
  let output = relation;
  if (aggregation) {
    grouping = compileAggregation(ctx, relation, aggregation);
    const outputs = grouping.outputs;
    output = { ...relation, bindings: outputs, nullable: name => outputs.get(name)?.nullable ?? false };
  }
  const keys = orderKeys(ctx, output.bindings, ordering);
  const projection = declared ?? [...output.bindings.keys()];
  const columns = projectionColumns(projection, output);
  checkDistinctOrder(distinct, keys, projection);
  const statement = buildSelect({ columns, keys, relation, distinct, limit, offset, grouping }).toSql();
  return {
    sql: statement.text,
    params: statement.params,
    columns,
    variables: projection,
    nativeJoins: ctx.nativeJoins,
  };
}
