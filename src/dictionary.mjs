import { encodeTerm } from './terms.mjs';

/** Assigns dictionary ids to terms while streaming them into the raw tables. */
export class Dictionary {
  constructor() {
    this.ids = new Map();
    this.terms = new Map();
  }

  async open(connection) {
    this.raw = await connection.createAppender('terms_raw');
    this.meta = await connection.createAppender('term_meta');
  }

  /** Assigns ids in the order of the encoded terms (blank nodes, literals by text, IRIs by string) before any triple is read. */
  presort(quads) {
    const byKey = new Map();
    for (const q of quads)
      for (const term of [q.subject, q.predicate, q.object]) byKey.set(encodeTerm(term), term);
    for (const key of [...byKey.keys()].sort()) this.add(key, byKey.get(key));
  }

  idOf(term) {
    const key = encodeTerm(term);
    if (!this.ids.has(key)) this.add(key, term);
    return this.ids.get(key);
  }

  add(key, term) {
    const id = this.ids.size + 1;
    this.ids.set(key, id);
    this.terms.set(id, term);
    this.raw.appendUInteger(id);
    this.raw.appendVarchar(key);
    this.raw.endRow();
    this.meta.appendUInteger(id);
    this.meta.appendVarchar(term.value);
    this.meta.appendVarchar(term.datatype?.value ?? '');
    this.meta.appendVarchar(term.language ?? '');
    this.meta.endRow();
  }

  predicateIds(iris) {
    return iris.map(iri => this.ids.get(encodeTerm({ termType: 'NamedNode', value: iri }))).filter(Boolean);
  }

  close() {
    this.raw.closeSync();
    this.meta.closeSync();
  }
}
