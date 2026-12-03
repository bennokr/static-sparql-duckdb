import { XSD } from '../terms.mjs';
import { SqlContext } from './context.mjs';
import { unsupported } from './errors.mjs';
import { peelModifiers } from './modifiers.mjs';
import { buildRelation } from './relation.mjs';
import { Select } from './select.mjs';
import { raw, sql } from './sql.mjs';
import { checkedInteger, orderKeys } from './ordering.mjs';

export { UnsupportedAlgebraError, UnsupportedServiceError } from './errors.mjs';

const quote = s => '"' + s.replaceAll('"', '""') + '"';

/** A computed number as an encoded term: its datatype from the type of the aggregate, a decimal without its padding zeros. */
function numberTerm(ref) {
  const lexical = ref.numberType === 'decimal' ? sql`regexp_replace(regexp_replace(CAST(${ref.id} AS VARCHAR), '0+$', ''), '\\.$', '.0')` : sql`CAST(${ref.id} AS VARCHAR)`;
  return sql`CASE WHEN ${ref.id} IS NULL THEN NULL ELSE to_json(['L',${lexical},'','${raw(XSD)}${raw(ref.numberType)}'])::VARCHAR END`;
}

function projectionColumns(projection, relation, options = {}) {
  return projection.map((name, index) => {
    const ref = relation.bindings.get(name);
    if (!ref) unsupported('Unbound projection');
    return {
      name,
      column: 'c' + index,
      kind: ref.kind,
      resolve: ref.kind === 'term' && Boolean(options.resolveIds),  // the id is returned and the host turns it into a term
      nullable: relation.nullable(name),
      sql: ['score', 'encoded'].includes(ref.kind) ? ref.id : ref.kind === 'term' && options.resolveIds ? ref.id : ref.kind === 'count' ? sql`to_json(['L',${ref.id}::VARCHAR,'','${raw(XSD)}integer'])::VARCHAR` : ref.kind === 'number' ? numberTerm(ref) : sql`(SELECT term FROM terms WHERE id=${ref.id})`,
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

function buildSelect({ columns, keys, relation, distinct, limit, offset }) {
  const select = new Select();
  select.distinct = distinct;
  select.columns = columns.map(c => sql`${c.sql} AS ${raw(quote(c.column))}`);
  if (distinct) select.columns.push(...keys.map((k, i) => sql`${k.sql} AS ${raw(`"o${i}"`)}`));
  select.from = relation.fromItems();
  select.where = relation.conditions;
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
  const relation = buildRelation(ctx, body);
  const keys = orderKeys(ctx, relation.bindings, ordering);
  const projection = declared ?? [...relation.bindings.keys()];
  const columns = projectionColumns(projection, relation, options);
  checkDistinctOrder(distinct, keys, projection);
  const statement = buildSelect({ columns, keys, relation, distinct, limit, offset }).toSql();
  return {
    sql: statement.text,
    params: statement.params,
    columns,
    variables: projection,
    nativeJoins: ctx.nativeJoins,
  };
}
