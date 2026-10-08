import { encodeTerm } from '../terms.mjs';

/** Per-compilation state shared by all blocks: bound parameters and typed-table join counter. */
export class SqlContext {
  constructor(manifest, options = {}) {
    this.manifest = manifest;
    this.options = options;
    this.params = [];
    this.nativeJoins = 0;
  }

  parameter(value) {
    this.params.push(value);
    return '$' + this.params.length;
  }

  /** SQL subquery resolving a constant RDF term to its dictionary id (hash lookup prunes via zonemaps). */
  termId(term) {
    const key = encodeTerm(term);
    return `(SELECT id FROM terms WHERE h=md5_number_lower(${this.parameter(key)}) AND term=${this.parameter(key)})`;
  }
}

/** Comunica expressions carry their kind in `subType` or `expressionType`. */
export const expressionKind = e => e.subType ?? e.expressionType;
export const isVariable = e => expressionKind(e) === 'term' && e.term.termType === 'Variable';
