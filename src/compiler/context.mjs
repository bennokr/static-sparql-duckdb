import { encodeTerm } from '../terms.mjs';
import { param, sql } from './sql.mjs';

/** Per-compilation state shared by all blocks: manifest, options and the typed-table join counter. */
export class SqlContext {
  constructor(manifest, options = {}) {
    this.manifest = manifest;
    this.options = options;
    this.nativeJoins = 0;
    this.existences = 0;
  }

  /** SQL subquery resolving a constant RDF term to its dictionary id (hash lookup prunes via zonemaps). */
  termId(term) {
    const own = this.options.termId?.(term, this);  // a layout can name terms its dictionary does not hold (reifiers, triple terms)
    if (own) return own;
    const key = encodeTerm(term);
    return sql`(SELECT id FROM terms WHERE h=md5_number_lower(${param(key)}) AND term=${param(key)})`;
  }
}

/** Comunica expressions carry their kind in `subType` or `expressionType`. */
export const expressionKind = e => e.subType ?? e.expressionType;
export const isVariable = e => expressionKind(e) === 'term' && e.term.termType === 'Variable';
