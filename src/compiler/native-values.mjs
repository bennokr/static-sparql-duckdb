import { XSD } from '../terms.mjs';
import { unsupported } from './errors.mjs';
import { param, raw, sql } from './sql.mjs';

const KIND_BY_TABLE = {
  numeric_values: 'numeric',
  integer_values: 'numeric',
  decimal_values: 'numeric',
  date_values: 'date',
  time_values: 'dateTime',
  boolean_values: 'boolean',
};

const NUMERIC_LOCAL_NAMES = new Set([
  ...['integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger'],
  ...['nonPositiveInteger', 'negativeInteger', 'unsignedInt', 'unsignedShort', 'unsignedByte'],
  ...['decimal', 'float', 'double'],
]);
const NUMERIC_LEXICAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DATE_LEXICAL = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_LEXICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';

function numericTypeOf(typed) {
  if (typed.table === 'decimal_values') return 'decimal';
  if (typed.table === 'integer_values') return 'integer';
  return typed.datatypes.includes(XSD + 'float') ? 'float' : 'double';
}

function requireTyped(ref) {
  const typed = ref.typed;
  if (!typed) unsupported('Typed filter/order requires a configured predicate');
  if (!typed.complete) unsupported('Incomplete native materialization: mixed/invalid/out-of-range values');
  if (typed.datatypes.includes(XSD + 'float') && typed.datatypes.includes(XSD + 'double')) {
    unsupported('Mixed float/double predicates');
  }
  return typed;
}

/** Joins the typed value table onto the triple pattern that produced `ref` (once per ref). */
function joinTypedTable(ctx, ref) {
  const alias = ref.owner.leftJoinTriple(ref.typed.table, 'v' + ctx.nativeJoins++);
  ref.valueSql = raw(alias + '.value');
}

/**
 * The native (typed) value of a variable binding.
 * @param cast true when the caller applies an explicit xsd cast, which makes custom datatypes comparable.
 */
export function nativeValue(ctx, ref, cast = false) {
  if (ref.native) return ref.native; // an aggregate result
  if (ref.kind === 'computed') unsupported('Expression over a value the dictionary does not hold');
  if (ref.kind === 'score') return { sql: ref.id, type: 'numeric', numericType: 'double' };
  if (ref.nativeProvider) return ref.nativeProvider(cast);
  const typed = requireTyped(ref);
  if (!ref.valueSql) joinTypedTable(ctx, ref);
  const custom = typed.datatypes.some(d => !d.startsWith(XSD));
  return {
    // in a grouped query the typed value is functionally dependent on the group key, not itself grouped
    sql: ctx.grouped ? sql`ANY_VALUE(${ref.valueSql})` : ref.valueSql,
    type: custom && !cast ? 'custom' : KIND_BY_TABLE[typed.table],
    numericType: numericTypeOf(typed),
  };
}

function numericConstant(ctx, term, local) {
  if (!NUMERIC_LEXICAL.test(term.value)) unsupported('Invalid numeric filter literal');
  const sqlType = { decimal: 'DECIMAL(38,18)', float: 'DOUBLE', double: 'DOUBLE' }[local] ?? 'HUGEINT';
  const numericType = ['float', 'double', 'decimal'].includes(local) ? local : 'integer';
  return { sql: sql`CAST(${param(term.value)} AS ${raw(sqlType)})`, type: 'numeric', numericType };
}

function temporalConstant(ctx, term, local) {
  const isDate = local === 'date';
  if (!(isDate ? DATE_LEXICAL : DATETIME_LEXICAL).test(term.value)) {
    unsupported('Timezone-bearing temporal comparisons');
  }
  return { sql: sql`TRY_CAST(${param(term.value)} AS ${raw(isDate ? 'DATE' : 'TIMESTAMP')})`, type: local };
}

/** A constant term in an expression: an RDF term (dictionary id) or a native literal. */
export function constantValue(ctx, term) {
  if (term.termType !== 'Literal') return { sql: ctx.termId(term), type: 'rdf', term };
  const datatype = term.datatype.value;
  const local = datatype.startsWith(XSD) ? datatype.slice(XSD.length) : '';
  if (NUMERIC_LOCAL_NAMES.has(local)) return { ...numericConstant(ctx, term, local), term };
  if (local === 'date' || local === 'dateTime') return { ...temporalConstant(ctx, term, local), term };
  if (local === 'boolean')
    return { sql: sql`TRY_CAST(${param(term.value)} AS BOOLEAN)`, type: 'boolean', term };
  if (datatype === XSD + 'string' || datatype === RDF_LANG_STRING)
    return { sql: param(term.value), type: 'string', term };
  return unsupported('Unsupported filter literal datatype');
}
