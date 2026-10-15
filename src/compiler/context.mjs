import { encodeTerm } from '../terms.mjs';
import { param, sql } from './sql.mjs';

/** Per-compilation state shared by all blocks: manifest, options and the typed-table join counter. */
export class SqlContext {
  constructor(manifest, options = {}) {
    this.manifest = manifest;
    this.options = options;
    this.nativeJoins = 0;
    this.aliases = 0;
  }

  /** A table alias unique within the whole statement, so subqueries never shadow outer aliases. */
  fresh(prefix) {
    return prefix + this.aliases++;
  }

  /** SQL subquery resolving a constant RDF term to its dictionary id (hash lookup prunes via zonemaps). */
  termId(term) {
    const key = encodeTerm(term);
    if (this.manifest.layout === 'lexical')
      return sql`(SELECT x.id FROM term_hash x WHERE x.h=md5_number_lower(${param(key)}) AND (SELECT term FROM terms WHERE id=x.id)=${param(key)})`;
    return sql`(SELECT id FROM terms WHERE h=md5_number_lower(${param(key)}) AND term=${param(key)})`;
  }
}

/** Comunica expressions carry their kind in `subType` or `expressionType`. */
export const expressionKind = e => e.subType ?? e.expressionType;
export const isVariable = e => expressionKind(e) === 'term' && e.term.termType === 'Variable';
