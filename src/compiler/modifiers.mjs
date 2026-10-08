import { unsupported } from './errors.mjs';

/** Solution-modifier operations that wrap the query body, outermost first. */
const PEELERS = {
  slice(m, op) {
    if (m.limit !== undefined || m.offset) unsupported('Nested slices');
    m.offset = op.start ?? 0;
    m.limit = op.length;
  },
  project(m, op) {
    if (m.projection) unsupported('Subqueries');
    m.projection = op.variables.map(v => v.value);
  },
  distinct(m) {
    if (m.distinct) unsupported('Nested DISTINCT');
    m.distinct = true;
  },
  orderby(m, op) {
    if (m.ordering.length) unsupported('Nested ordering');
    m.ordering = op.expressions;
  },
};

/** Strips slice/project/distinct/orderby wrappers; `body` is the remaining pattern algebra. */
export function peelModifiers(operation) {
  const m = {
    projection: undefined,
    ordering: [],
    limit: undefined,
    offset: 0,
    distinct: false,
    body: operation,
  };
  while (PEELERS[m.body.type]) {
    PEELERS[m.body.type](m, m.body);
    m.body = m.body.input;
  }
  return m;
}
