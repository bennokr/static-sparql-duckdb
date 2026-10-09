import { factory } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { flatBlock } from './block.mjs';
import { FromItem, Select } from './select.mjs';
import { join, raw, sql } from './sql.mjs';
import { compileExpression } from './expressions.mjs';

/**
 * A relation is what the outer SELECT reads from:
 *   bindings    variable name -> ref (an id column, plus native-value access)
 *   conditions  WHERE conditions of the outer SELECT
 *   fromItems() FROM entries; called at render time, after every expression has been compiled
 *   nullable    whether a variable can be unbound
 */
function singleRelation(ctx, body) {
  const block = flatBlock(ctx, body);
  return {
    bindings: block.bindings,
    conditions: block.conditions,
    nullable: name => block.bindings.get(name)?.nullable ?? false,
    fromItems: () => block.from,
  };
}

const unionBranches = op => (op.type === 'union' ? op.input.flatMap(unionBranches) : [op]);

/** The native value of `name` in each branch; all branches must agree on the type. */
function branchNatives(ctx, blocks, name, cast) {
  const variable = { expressionType: 'term', term: factory.variable(name) };
  const natives = blocks.map(b => compileExpression(ctx, b.bindings, variable, cast));
  const [first] = natives;
  if (natives.some(n => n.type !== first.type || n.numericType !== first.numericType)) {
    unsupported('UNION branches bind the variable with different native types');
  }
  return natives;
}

/** Outer ref for a union variable: an id column `idN`, plus native columns requested on demand. */
function unionRef({ ctx, blocks, extras }, name, i) {
  const present = blocks.map(b => b.bindings.get(name));
  const everywhere = present.every(Boolean);
  if (present.some(r => r?.kind === 'score')) unsupported('Text-search scores inside UNION branches');
  const nativeProvider = cast => {
    if (!everywhere) unsupported('Typed filter/order on a variable missing from a UNION branch');
    const natives = branchNatives(ctx, blocks, name, cast);
    const column = `n${i}${cast ? 'c' : ''}`;
    extras.set(
      column,
      natives.map(n => n.sql),
    );
    return { sql: raw(`u."${column}"`), type: natives[0].type, numericType: natives[0].numericType };
  };
  return {
    id: raw(`u."id${i}"`),
    kind: 'term',
    plain: everywhere && present.every(r => r.plain),
    nullable: !everywhere,
    nativeProvider,
  };
}

function branchSelect(block, names, extras, k) {
  const select = new Select();
  const nullId = raw('CAST(NULL AS UINTEGER)');
  select.columns = [
    ...names.map((name, i) => sql`${block.bindings.get(name)?.id ?? nullId} AS ${raw(`"id${i}"`)}`),
    ...[...extras].map(([column, sqls]) => sql`${sqls[k]} AS ${raw(`"${column}"`)}`),
  ];
  select.from = block.from;
  select.where = block.conditions;
  return select.toSql();
}

/** UNION ALL of flat blocks, exposed as one derived table `u`; native-value columns are added on demand. */
function unionRelation(ctx, body) {
  const blocks = unionBranches(body).map(op => flatBlock(ctx, op));
  const names = [...new Set(blocks.flatMap(b => [...b.bindings.keys()]))];
  const extras = new Map();
  const union = { ctx, blocks, extras };
  const bindings = new Map(names.map((name, i) => [name, unionRef(union, name, i)]));
  return {
    bindings,
    conditions: [],
    nullable: name => bindings.get(name)?.nullable ?? false,
    // Rendered late: expression compilation registers extra native columns first.
    fromItems() {
      const branches = blocks.map((b, k) => branchSelect(b, names, extras, k));
      return [new FromItem(sql`(${join(branches, 'UNION ALL\n')})`, 'u')];
    },
  };
}

export function buildRelation(ctx, body) {
  return body.type === 'union' ? unionRelation(ctx, body) : singleRelation(ctx, body);
}
