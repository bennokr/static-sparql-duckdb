import { SqlContext } from './context.mjs';
import { unsupported } from './errors.mjs';
import { peelModifiers } from './modifiers.mjs';
import { buildRelation, whereClause } from './relation.mjs';
import { checkedInteger, orderKeys } from './ordering.mjs';

export { UnsupportedAlgebraError, UnsupportedServiceError } from './errors.mjs';

const quote = s => '"' + s.replaceAll('"', '""') + '"';

function projectionColumns(projection, relation) {
  return projection.map((name, index) => {
    const ref = relation.bindings.get(name);
    if (!ref) unsupported('Unbound projection');
    return {
      name,
      column: 'c' + index,
      kind: ref.kind,
      nullable: relation.nullable(name),
      sql: ref.kind === 'score' ? ref.id : `(SELECT term FROM terms WHERE id=${ref.id})`,
    };
  });
}

/** DISTINCT sorts on keys added to the select list, which is only valid if every key derives from projected variables. */
function checkDistinctOrder(distinct, keys, projection) {
  if (distinct && keys.some(k => [...k.variables].some(v => !projection.includes(v)))) {
    unsupported('DISTINCT with ORDER BY on non-projected variables');
  }
}

function orderBySql(keys, distinct) {
  const parts = keys.map((k, i) => {
    const direction = k.descending ? 'DESC NULLS LAST' : 'ASC NULLS FIRST';
    return `${distinct ? `"o${i}"` : k.sql}${k.collate} ${direction}`;
  });
  return parts.length ? `ORDER BY ${parts.join(',')}\n` : '';
}

function renderSelect({ columns, keys, relation, distinct, limit, offset }) {
  const sortColumns = distinct ? keys.map((k, i) => `${k.sql} AS "o${i}"`) : [];
  const selectList = [...columns.map(c => `${c.sql} AS ${quote(c.column)}`), ...sortColumns];
  const from = relation.fromSql ? `FROM ${relation.fromSql}\n` : '';
  return (
    `SELECT ${distinct ? 'DISTINCT ' : ''}${selectList.join(',') || '1 AS __unit'}\n` +
    from +
    whereClause(relation.conditions) +
    orderBySql(keys, distinct) +
    (limit !== undefined ? `LIMIT ${checkedInteger(limit)}\n` : '') +
    (offset ? `OFFSET ${checkedInteger(offset)}\n` : '')
  );
}

/**
 * Type-error branches may discard expressions and their constants, so bind only the parameters present in
 * the final SQL, renumbered contiguously.
 */
function renumberParameters(sql, params) {
  const renumbered = new Map();
  const used = [];
  const text = sql.replace(/\$(\d+)\b/g, (_, index) => {
    if (!renumbered.has(index)) {
      used.push(params[Number(index) - 1]);
      renumbered.set(index, used.length);
    }
    return '$' + renumbered.get(index);
  });
  return { sql: text, params: used };
}

/**
 * Compiles a Comunica algebra tree to one parameterized DuckDB statement.
 * Supported: a conjunctive default-graph SELECT (or a top-level UNION of such blocks) with FILTER, text-search
 * SERVICE, DISTINCT, ORDER BY, LIMIT and OFFSET. Anything else throws UnsupportedAlgebraError.
 */
export function compile(operation, manifest, options = {}) {
  const ctx = new SqlContext(manifest, options);
  const { body, projection: declared, ordering, limit, offset, distinct } = peelModifiers(operation);
  const relation = buildRelation(ctx, body);
  const keys = orderKeys(ctx, relation.bindings, ordering);
  const projection = declared ?? [...relation.bindings.keys()];
  const columns = projectionColumns(projection, relation);
  checkDistinctOrder(distinct, keys, projection);
  const rendered = renderSelect({ columns, keys, relation, distinct, limit, offset });
  const { sql, params } = renumberParameters(rendered, ctx.params);
  return { sql, params, columns, variables: projection, nativeJoins: ctx.nativeJoins };
}
