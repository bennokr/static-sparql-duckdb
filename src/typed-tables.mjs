import { XSD } from './terms.mjs';

const sqlString = s => "'" + s.replaceAll("'", "''") + "'";
const inList = types => types.map(t => sqlString(XSD + t)).join(',');

const INTEGER_RANGES = {
  int: [-2147483648, 2147483647],
  short: [-32768, 32767],
  byte: [-128, 127],
  unsignedInt: [0, 4294967295],
  unsignedShort: [0, 65535],
  unsignedByte: [0, 255],
};
const INTEGER_SIGNS = {
  positiveInteger: '>0',
  negativeInteger: '<0',
  nonPositiveInteger: '<=0',
  nonNegativeInteger: '>=0',
};
const INTEGER_TYPES = ['integer', 'long', ...Object.keys(INTEGER_RANGES), ...Object.keys(INTEGER_SIGNS)];

/** SQL condition: the lexical form is a valid value of its declared integer datatype. */
function integerValid() {
  const cast = 'TRY_CAST(m.lexical AS BIGINT)';
  const ranges = Object.entries(INTEGER_RANGES).map(
    ([t, [lo, hi]]) => `WHEN ${sqlString(XSD + t)} THEN ${cast} BETWEEN ${lo} AND ${hi}`,
  );
  const signs = Object.entries(INTEGER_SIGNS).map(
    ([t, test]) => `WHEN ${sqlString(XSD + t)} THEN ${cast}${test}`,
  );
  return `m.datatype IN (${inList(INTEGER_TYPES)}) AND regexp_full_match(m.lexical,'[+-]?[0-9]+') AND
    CASE m.datatype ${[...ranges, ...signs].join(' ')} ELSE TRUE END`;
}

const DECIMAL_LEXICAL = "'[+-]?([0-9]{1,20}(\\.[0-9]{0,18})?|\\.[0-9]{1,18})'";
const FLOATING_LEXICAL = "'[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?'";
const DATE_LEXICAL = "'[0-9]{4}-[0-9]{2}-[0-9]{2}'";
const DATETIME_LEXICAL = "'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?'";

const cast = type => `TRY_CAST(m.lexical AS ${type})`;

const floatingSpec = predicates => ({
  table: 'numeric_values',
  type: 'DOUBLE',
  predicates,
  value: `CASE WHEN m.datatype='${XSD}float' THEN TRY_CAST(${cast('FLOAT')} AS DOUBLE) ELSE ${cast('DOUBLE')} END`,
  valid: `m.datatype IN (${inList(['double', 'float'])}) AND regexp_full_match(m.lexical,${FLOATING_LEXICAL})`,
});

const integerSpec = predicates => ({
  table: 'integer_values',
  type: 'BIGINT',
  predicates,
  value: cast('BIGINT'),
  valid: integerValid(),
});

const decimalSpec = (predicates, datatypeMappings) => {
  const types = [
    XSD + 'decimal',
    ...Object.keys(datatypeMappings).filter(k => datatypeMappings[k] === XSD + 'decimal'),
  ];
  return {
    table: 'decimal_values',
    type: 'DECIMAL(38,18)',
    predicates,
    value: cast('DECIMAL(38,18)'),
    valid: `m.datatype IN (${types.map(sqlString).join(',')}) AND regexp_full_match(m.lexical,${DECIMAL_LEXICAL})`,
  };
};

const simpleSpec = ({ table, type, datatype, lexical }, predicates) => ({
  table,
  type,
  predicates,
  value: cast(type),
  valid: `m.datatype='${XSD}${datatype}' AND regexp_full_match(m.lexical,${lexical})`,
});

/**
 * The typed value tables: one row per triple whose object parses as the table's native type.
 * `valid` is a SQL condition over term_meta `m`; `value` is the SQL expression stored in the value column.
 */
export function typedTableSpecs({ filters, datatypeMappings }) {
  return [
    floatingSpec([...filters.numeric, ...filters.integer]),
    integerSpec([...filters.numeric, ...filters.integer]),
    decimalSpec(filters.numeric, datatypeMappings),
    simpleSpec({ table: 'date_values', type: 'DATE', datatype: 'date', lexical: DATE_LEXICAL }, filters.date),
    simpleSpec(
      { table: 'time_values', type: 'TIMESTAMP', datatype: 'dateTime', lexical: DATETIME_LEXICAL },
      filters.date,
    ),
    {
      table: 'boolean_values',
      type: 'BOOLEAN',
      predicates: filters.boolean,
      value: cast('BOOLEAN'),
      valid: `m.datatype='${XSD}boolean' AND m.lexical IN ('true','false','1','0')`,
    },
  ];
}
