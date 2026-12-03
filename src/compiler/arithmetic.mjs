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
const OPERATORS = { '+': '+', '-': '-', '*': '*' };
const RANK = { integer: 1, decimal: 2, float: 3, double: 4 };

/** An operand as SQL: its family (integer, decimal, float, double or NULL) and its lexical form. */
function operand(ctx, bindings, e) {
  if (expressionKind(e) !== 'term') unsupported('Nested arithmetic');
  const t = e.term;
  if (t.termType === 'Literal') {
    const local = t.datatype.value.startsWith(XSD) ? t.datatype.value.slice(XSD.length) : '';
    const family = INTEGERS.includes(local) ? 'integer' : ['decimal', 'float', 'double'].includes(local) ? local : undefined;
    if (!family) unsupported('Arithmetic on a non-numeric constant');
    return { family: sql`${param(family)}`, lexical: sql`${param(t.value)}` };
  }
  const ref = t.termType === 'Variable' ? bindings.get(t.value) : undefined;
  if (!ref || ref.kind !== 'term' || !ref.owner) unsupported('Arithmetic on a computed or unknown variable');
  // The term is read once, beside its triple: a lateral subquery gives the family and the lexical form as columns.
  const list = names => raw(names.map(n => `'${XSD}${n}'`).join(','));
  const alias = 'n' + ctx.nativeJoins++;
  ref.owner.leftJoin(sql`LATERAL (SELECT json_extract_string(term,'$[1]') AS lexical,
      CASE WHEN json_extract_string(term,'$[0]')='L' THEN CASE WHEN json_extract_string(term,'$[3]') IN (${list(INTEGERS)}) THEN 'integer'
        WHEN json_extract_string(term,'$[3]')='${raw(XSD)}decimal' THEN 'decimal' WHEN json_extract_string(term,'$[3]')='${raw(XSD)}float' THEN 'float'
        WHEN json_extract_string(term,'$[3]')='${raw(XSD)}double' THEN 'double' END END AS family
    FROM terms WHERE id=${ref.id})`, alias, raw('TRUE'));
  return { family: raw(`${alias}.family`), lexical: raw(`${alias}.lexical`) };
}

/** `BIND(a op b AS ?v)`: the SQL of the encoded term (JSON, as the dictionary stores it), NULL when it is an error. */
export function arithmetic(ctx, bindings, e) {
  const op = OPERATORS[e.operator];
  if (expressionKind(e) !== 'operator' || !op || e.args?.length !== 2) unsupported('Unsupported BIND expression');
  const a = operand(ctx, bindings, e.args[0]), b = operand(ctx, bindings, e.args[1]);
  const rank = f => sql`(CASE ${f} WHEN 'integer' THEN 1 WHEN 'decimal' THEN 2 WHEN 'float' THEN 3 WHEN 'double' THEN 4 END)`;
  const wide = sql`(CASE WHEN ${rank(a.family)} IS NULL OR ${rank(b.family)} IS NULL THEN NULL ELSE greatest(${rank(a.family)},${rank(b.family)}) END)`;
  const num = (x, type) => sql`TRY_CAST(${x.lexical} AS ${raw(type)})`;
  const term = (value, datatype) => sql`(CASE WHEN ${value} IS NULL THEN NULL ELSE to_json(['L',${value},'','${raw(XSD)}${raw(datatype)}'])::VARCHAR END)`;
  const integer = term(sql`CAST(${num(a, 'HUGEINT')} ${raw(op)} ${num(b, 'HUGEINT')} AS VARCHAR)`, 'integer');
  const decimal = term(sql`CAST(CAST(${num(a, 'DECIMAL(38,18)')} ${raw(op)} ${num(b, 'DECIMAL(38,18)')} AS DECIMAL(38,18)) AS VARCHAR)`, 'decimal');
  const floating = type => term(sql`CAST(${num(a, 'DOUBLE')} ${raw(op)} ${num(b, 'DOUBLE')} AS VARCHAR)`, type);
  return sql`(CASE ${wide} WHEN 1 THEN ${integer} WHEN 2 THEN ${decimal} WHEN 3 THEN ${floating('float')} WHEN 4 THEN ${floating('double')} END)`;
}
