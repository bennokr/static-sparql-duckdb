import { unsupported } from './errors.mjs';
import { flatBlock } from './block.mjs';
import { Select } from './select.mjs';
import { raw, sql } from './sql.mjs';

/**
 * FILTER (NOT) EXISTS { ... } as a correlated subquery. Variables the pattern shares with the outer query
 * are equated with the outer ids; the rest are local to the subquery.
 */
export function compileExistence(ctx, bindings, e) {
  const block = flatBlock(ctx, e.input);
  const correlated = [...block.bindings.keys()].filter(name => bindings.has(name));
  for (const name of correlated) {
    const [outer, inner] = [bindings.get(name), block.bindings.get(name)];
    // An unbound outer variable would leave the inner one free instead of failing the equality.
    if (outer.nullable || inner.nullable || outer.kind === 'score' || inner.kind === 'score')
      unsupported('EXISTS over nullable or computed variables');
  }
  const select = new Select();
  select.columns = [raw('1')];
  select.from = block.from;
  select.where = [
    ...block.conditions,
    ...correlated.map(name => sql`${block.bindings.get(name).id}=${bindings.get(name).id}`),
  ];
  return { sql: sql`${raw(e.not ? 'NOT ' : '')}EXISTS (${select.toSql()})`, type: 'boolean' };
}
