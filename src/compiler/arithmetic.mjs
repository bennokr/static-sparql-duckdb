import { XSD } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { expressionKind } from './context.mjs';
import { param, raw, sql } from './sql.mjs';

// BIND(?a + ?b AS ?c) for + - *: the result is a new RDF term, built in SQL from the lexical forms. The datatype of the result
// is the wider of the operands' (integer < decimal < float < double, the numeric promotion of SPARQL); a value that is not a
// number, or a type this does not know, leaves the variable unbound (a SPARQL evaluation error). One operation of variables and
// numeric constants; anything deeper stays with Comunica.
const INTEGERS = ['integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger', 'nonPositiveInteger', 'negativeInteger',
  'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte'];
const OPERATORS = { '+': '+', '-': '-', '*': '*', '/': '/', uminus: '-' };

/**
 * A number as four SQL expressions: its rank (1 integer, 2 decimal, 3 float, 4 double; NULL when it is not a number), and its value as a
 * HUGEINT, a DECIMAL and a DOUBLE (each exact where the rank allows). An operation combines them component by component, so nested
 * arithmetic keeps SPARQL's promotion; the result is rebuilt as a term by `encode`.
 */
function number(ctx, bindings, e) {
  if (expressionKind(e) === 'operator') return operation(ctx, bindings, e);
  if (expressionKind(e) !== 'term') unsupported('Unsupported BIND expression');
  const t = e.term;
  const lexical = (family, lex) => {
    const cast = type => sql`TRY_CAST(${lex} AS ${raw(type)})`;
    return { rank: family, hi: cast('HUGEINT'), dec: cast('DECIMAL(38,18)'), dbl: cast('DOUBLE') };
  };
  const rank = family => sql`(CASE ${family} WHEN 'integer' THEN 1 WHEN 'decimal' THEN 2 WHEN 'float' THEN 3 WHEN 'double' THEN 4 END)`;
  if (t.termType === 'Literal') {
    const local = t.datatype.value.startsWith(XSD) ? t.datatype.value.slice(XSD.length) : '';
    const family = INTEGERS.includes(local) ? 'integer' : ['decimal', 'float', 'double'].includes(local) ? local : undefined;
    if (!family) unsupported('Arithmetic on a non-numeric constant');
    const n = lexical(sql`${param(family)}`, sql`${param(t.value)}`);
    return { ...n, rank: rank(n.rank) };
  }
  const ref = t.termType === 'Variable' ? bindings.get(t.value) : undefined;
  if (ref?.kind === 'number' || ref?.kind === 'count') return { rank: raw(ref.kind === 'count' ? '1' : { integer: 1, decimal: 2, float: 3, double: 4 }[ref.numberType]), hi: sql`CAST(${ref.id} AS HUGEINT)`, dec: sql`CAST(${ref.id} AS DECIMAL(38,18))`, dbl: sql`CAST(${ref.id} AS DOUBLE)` };
  if (!ref || ref.kind !== 'term' || !ref.owner) unsupported('Arithmetic on a computed or unknown variable');
  // The term is read once, beside its triple: a lateral subquery gives the family and the lexical form as columns.
  const list = names => raw(names.map(n => `'${XSD}${n}'`).join(','));
  const alias = 'n' + ctx.nativeJoins++;
  ref.owner.leftJoin(sql`LATERAL (SELECT json_extract_string(term,'$[1]') AS lexical,
      CASE WHEN json_extract_string(term,'$[0]')='L' THEN CASE WHEN json_extract_string(term,'$[3]') IN (${list(INTEGERS)}) THEN 'integer'
        WHEN json_extract_string(term,'$[3]')='${raw(XSD)}decimal' THEN 'decimal' WHEN json_extract_string(term,'$[3]')='${raw(XSD)}float' THEN 'float'
        WHEN json_extract_string(term,'$[3]')='${raw(XSD)}double' THEN 'double' END END AS family
    FROM terms WHERE id=${ref.id})`, alias, raw('TRUE'));
  const n = lexical(raw(`${alias}.family`), raw(`${alias}.lexical`));
  return { ...n, rank: rank(n.rank) };
}

function operation(ctx, bindings, e) {
  const op = OPERATORS[e.operator];
  if (!op || ![1, 2].includes(e.args?.length) || (e.args.length === 1 && e.operator !== 'uminus')) unsupported('Unsupported BIND expression');
  const zero = { rank: sql`1`, hi: sql`CAST(0 AS HUGEINT)`, dec: sql`CAST(0 AS DECIMAL(38,18))`, dbl: sql`CAST(0 AS DOUBLE)` };
  const [a, b] = e.args.length === 1 ? [zero, number(ctx, bindings, e.args[0])] : e.args.map(x => number(ctx, bindings, x));
  const wide = e.operator === '/' ? sql`greatest(2, ${a.rank}, ${b.rank})` : sql`greatest(${a.rank}, ${b.rank})`;
  const safe = (x, y, expression) => (e.operator === '/' ? sql`(CASE WHEN ${y} = 0 THEN NULL ELSE ${expression} END)` : expression);
  return {
    rank: sql`(CASE WHEN ${a.rank} IS NULL OR ${b.rank} IS NULL THEN NULL ELSE ${wide} END)`,
    hi: e.operator === '/' ? sql`NULL::HUGEINT` : sql`(${a.hi} ${raw(op)} ${b.hi})`,
    dec: e.operator === '/' ? safe(a.dec, b.dec, sql`CAST(ROUND(${a.dec} / ${b.dec}, 15) AS DECIMAL(38,18))`) : sql`CAST(${a.dec} ${raw(op)} ${b.dec} AS DECIMAL(38,18))`,
    dbl: safe(a.dbl, b.dbl, sql`(${a.dbl} ${raw(op)} ${b.dbl})`),
  };
}

/** `BIND(expression AS ?v)` over + - * / of numbers: the SQL of the encoded term (JSON, as the dictionary stores it), NULL when it is an error. */
export function arithmetic(ctx, bindings, e) {
  if (expressionKind(e) !== 'operator') unsupported('Unsupported BIND expression');
  const n = operation(ctx, bindings, e);
  const term = (value, datatype) => sql`(CASE WHEN ${value} IS NULL THEN NULL ELSE to_json(['L',${value},'','${raw(XSD)}${raw(datatype)}'])::VARCHAR END)`;
  const decimal = sql`regexp_replace(regexp_replace(CAST(${n.dec} AS VARCHAR), '0+$', ''), '\\.$', '.0')`;
  return sql`(CASE ${n.rank} WHEN 1 THEN ${term(sql`CAST(${n.hi} AS VARCHAR)`, 'integer')} WHEN 2 THEN ${term(decimal, 'decimal')}
    WHEN 3 THEN ${term(sql`CAST(${n.dbl} AS VARCHAR)`, 'float')} WHEN 4 THEN ${term(sql`CAST(${n.dbl} AS VARCHAR)`, 'double')} END)`;
}
