import { unsupported, UnsupportedAlgebraError } from './errors.mjs';
import { expressionKind, isVariable } from './context.mjs';
import { compileExpression } from './expressions.mjs';
import { EMPTY, raw, sql } from './sql.mjs';

function mentionedVariables(e, out = new Set()) {
  if (e.term?.termType === 'Variable') out.add(e.term.value);
  for (const arg of e.args ?? []) mentionedVariables(arg, out);
  return out;
}

/** Collation names are interpolated into SQL, so only plain identifiers are accepted. */
export function validateCollation(name) {
  if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name)) throw new Error('Invalid collation name: ' + name);
  return name;
}

function orderValue(ctx, bindings, expression) {
  const ref = isVariable(expression) ? bindings.get(expression.term.value) : undefined;
  // Plain (xsd:string / rdf:langString only) predicates: order by lexical form, i.e. codepoint order as in SPARQL.
  if (ref?.kind === 'term' && !ref.typed && ref.plain) {
    return {
      sql: sql`(SELECT json_extract_string(term,'$[1]') FROM terms WHERE id=${ref.id})`,
      type: 'string',
    };
  }
  const value = compileExpression(ctx, bindings, expression);
  if (value.type === 'custom') unsupported('ORDER BY custom datatype requires an explicit cast');
  return value;
}

/** ORDER BY keys: {sql, descending, variables, collate}. */
export function orderKeys(ctx, bindings, expressions) {
  return expressions.map(e => {
    const descending = expressionKind(e) === 'operator' && e.operator === 'desc';
    const inner = descending ? e.args[0] : e;
    const value = orderValue(ctx, bindings, inner);
    const collation = ctx.options.collation;
    return {
      sql: value.sql,
      descending,
      variables: mentionedVariables(inner),
      collate:
        value.type === 'string' && collation ? raw(` COLLATE "${validateCollation(collation)}"`) : EMPTY,
    };
  });
}

export function checkedInteger(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new UnsupportedAlgebraError('Invalid LIMIT/OFFSET');
  return n;
}
