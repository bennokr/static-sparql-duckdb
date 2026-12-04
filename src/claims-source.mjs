import { Readable } from 'node:stream';
import { factory } from './terms.mjs';
import { claimsOf, annotationsOf, termsOf, probabilityLex, PROBABILITY, PROBABILITY_ID, XSD_DOUBLE } from './claim-sql.mjs';

// An RDF/JS source (`match`) over the claim tables of a Pocket Knowledge release (claim, annotation, term; src/claim-sql.mjs says how a
// claim is named and what its polarity and probability mean), read as RDF 1.2:
//   - the base graph is every asserted or derived claim of polarity 1, as the triple it states;
//   - every claim is a reifier (urn:uuid:KEY): `rdf:reifies <<( s p o )>>`, or `ed:negates <<( s p o )>>` when its polarity is -1
//     (the two are disjoint: a negation is not a reification);
//   - the annotations of a claim are triples about its reifier, and a claim with a probability has `ed:tripleProbability`.
// An entity id is wd:Qn (or urn:pc:local:n above 2^30); other terms are rows of `term`. Quoted triples are never stored: a pattern
// with a triple term is a scan of `claim`. docs/sparql.md of the Pocket Knowledge repository says why.
export const RDF_REIFIES = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies';
export const ED_NEGATES = 'urn:pc:ed:negates';
const ENTITY = /^http:\/\/www\.wikidata\.org\/entity\/Q(\d+)$/, LOCAL = /^urn:pc:local:(\d+)$/, UUID = 'urn:uuid:';
const LOCAL_BASE = 2 ** 30;
const wild = t => !t || t.termType === 'Variable';
const none = Symbol('no match');
const COLUMNS = (t, c) => `${t}.kind AS ${c}k, ${t}.lex AS ${c}l, ${t}.datatype AS ${c}d, ${t}.language AS ${c}g`;

export class ClaimsSource {
  /** `executor.query(sql, params)` returns row objects; the tables are named in `tables`. */
  constructor(executor, tables = {}) {
    this.executor = executor;
    const t = { claim: 'claim', annotation: 'annotation', term: 'term', text: null, ...tables };
    this.t = { claim: claimsOf(t.claim), annotation: annotationsOf(t.annotation, t.claim), term: termsOf(t.term, t.text) };
    this.ids = new Map();
    this.base = null;
  }

  /** Copies the tables into indexed ones (views over Parquet are scanned in full by every match) and the base graph into its own table. */
  async prepare() {
    const q = this.t, x = sql => this.executor.exec(sql);
    await x(`CREATE TABLE claim_i AS SELECT * FROM ${q.claim}; CREATE INDEX claim_id ON claim_i(id);
      CREATE TABLE base_i AS SELECT DISTINCT s, p, o FROM claim_i WHERE polarity = 1 AND kind IN ('asserted', 'derived');
      CREATE INDEX base_s ON base_i(s); CREATE INDEX base_o ON base_i(o);
      CREATE TABLE annotation_i AS SELECT * FROM ${q.annotation}; CREATE INDEX annotation_claim ON annotation_i(claim);
      CREATE TABLE term_i AS SELECT id, kind, lex, datatype, language FROM ${q.term}; CREATE INDEX term_id ON term_i(id); CREATE INDEX term_lex ON term_i(lex);`);
    this.t = { claim: 'claim_i', annotation: 'annotation_i', term: 'term_i' };
    this.base = 'base_i';
    return this;
  }

  // The id a term has in the tables, or `none`.
  async id(t) {
    if (t.termType !== 'NamedNode' && t.termType !== 'Literal') return none;
    const key = `${t.termType}|${t.value}|${t.datatype?.value ?? ''}|${t.language ?? ''}`;
    if (this.ids.has(key)) return this.ids.get(key);
    let id = none, m;
    if (t.termType === 'NamedNode' && (m = ENTITY.exec(t.value))) id = Number(m[1]);
    else if (t.termType === 'NamedNode' && (m = LOCAL.exec(t.value))) id = LOCAL_BASE + Number(m[1]);
    else if (t.value === PROBABILITY) id = PROBABILITY_ID;
    else {
      const rows = await this.executor.query(
        `SELECT id FROM ${this.t.term} WHERE kind = ? AND lex = ? AND datatype IS NOT DISTINCT FROM ? AND language IS NOT DISTINCT FROM ?`,
        t.termType === 'Literal' ? ['literal', t.value, t.datatype.value, t.language || null] : ['iri', t.value, null, null]);
      if (rows.length) id = Number(rows[0].id);
    }
    this.ids.set(key, id);
    return id;
  }

  // `column = id` for a constant, nothing for a variable; false when the constant is not in the tables.
  async where(column, t, conditions, params) {
    if (wild(t)) return true;
    const id = await this.id(t);
    if (id === none) return false;
    conditions.push(`${column} = ?`); params.push(id);
    return true;
  }

  // The term of a row's id and its columns `<prefix>k`, `<prefix>l`, `<prefix>d`, `<prefix>g` (kind, lex, datatype, language) of `term`.
  node(r, id, c) {
    const kind = r[c + 'k'], lex = r[c + 'l'], datatype = r[c + 'd'];
    if (kind === 'iri') return factory.namedNode(lex);
    if (kind === 'literal') return factory.literal(lex, r[c + 'g'] || factory.namedNode(datatype));
    if (id === PROBABILITY_ID) return factory.namedNode(PROBABILITY);
    if (probabilityLex(id) !== null) return factory.literal(probabilityLex(id), factory.namedNode(XSD_DOUBLE));
    return factory.namedNode(id >= LOCAL_BASE ? `urn:pc:local:${id - LOCAL_BASE}` : `http://www.wikidata.org/entity/Q${id}`);
  }

  // SELECT of the three columns and what their terms need to be rebuilt.
  select(s, p, o, from) {
    const T = this.t.term;
    return `SELECT ${s} AS s, ${p} AS p, ${o} AS o, ${COLUMNS('ts', 's')}, ${COLUMNS('tp', 'p')}, ${COLUMNS('tobj', 'o')}
      FROM ${from} LEFT JOIN ${T} ts ON ts.id = ${s} LEFT JOIN ${T} tp ON tp.id = ${p} LEFT JOIN ${T} tobj ON tobj.id = ${o}`;
  }

  async *quads(s, p, o, g) {
    if (g && g.termType !== 'DefaultGraph' && g.termType !== 'Variable') return;
    const claim = this.t.claim, base = factory.defaultGraph();
    const reifier = t => wild(t) || (t.termType === 'NamedNode' && t.value.startsWith(UUID));
    const key = t => t.value.slice(UUID.length);
    const predicate = wild(p) ? null : p.value;
    // 1. the base graph
    if (wild(o) || o.termType !== 'Quad') {
      const c = ['c.polarity = 1', "c.kind IN ('asserted', 'derived')"], params = [];
      if (predicate !== RDF_REIFIES && predicate !== ED_NEGATES && await this.where('c.s', s, c, params) && await this.where('c.p', p, c, params) && await this.where('c.o', o, c, params)) {
        const triples = this.base ? `(SELECT c.s, c.p, c.o FROM ${this.base} c ${c.length > 2 ? 'WHERE ' + c.slice(2).join(' AND ') : ''}) d`
          : `(SELECT DISTINCT c.s, c.p, c.o FROM ${claim} c WHERE ${c.join(' AND ')}) d`;
        for (const r of await this.executor.query(this.select('d.s', 'd.p', 'd.o', triples), params))
          yield factory.quad(this.node(r, +r.s, 's'), this.node(r, +r.p, 'p'), this.node(r, +r.o, 'o'), base);
      }
    }
    // 2. reifiers: rdf:reifies for a claim that holds or says nothing, ed:negates for a denial
    if (reifier(s) && (wild(o) || o.termType === 'Quad') && (predicate === null || predicate === RDF_REIFIES || predicate === ED_NEGATES)) {
      const c = [], params = [];
      if (!wild(s)) { c.push('c.id = ?::UUID'); params.push(key(s)); }
      if (predicate === ED_NEGATES) c.push('c.polarity < 0'); else if (predicate === RDF_REIFIES) c.push('c.polarity >= 0');
      const parts = wild(o) ? [null, null, null] : [o.subject, o.predicate, o.object];
      let ok = !parts.some(t => t && t.termType === 'Quad');
      for (const [column, t] of [['c.s', parts[0]], ['c.p', parts[1]], ['c.o', parts[2]]]) ok = ok && await this.where(column, t, c, params);
      if (ok) {
        const sql = `SELECT c.id::VARCHAR AS id, c.polarity AS polarity, c.s, c.p, c.o, ${COLUMNS('ts', 's')}, ${COLUMNS('tp', 'p')}, ${COLUMNS('tobj', 'o')} FROM ${claim} c LEFT JOIN ${this.t.term} ts ON ts.id = c.s
          LEFT JOIN ${this.t.term} tp ON tp.id = c.p LEFT JOIN ${this.t.term} tobj ON tobj.id = c.o ${c.length ? 'WHERE ' + c.join(' AND ') : ''}`;
        for (const r of await this.executor.query(sql, params)) {
          const triple = factory.quad(this.node(r, +r.s, 's'), this.node(r, +r.p, 'p'), this.node(r, +r.o, 'o'));
          const how = +r.polarity < 0 ? ED_NEGATES : RDF_REIFIES;
          if (predicate === null || predicate === how) yield factory.quad(factory.namedNode(UUID + r.id), factory.namedNode(how), triple, base);
        }
      }
    }
    // 3. the annotations of a claim, as triples about its reifier
    if (reifier(s) && (wild(o) || o.termType !== 'Quad') && predicate !== RDF_REIFIES && predicate !== ED_NEGATES) {
      const c = [], params = [];
      if (!wild(s)) { c.push('a.claim = ?::UUID'); params.push(key(s)); }
      if (await this.where('a.p', p, c, params) && await this.where('a.o', o, c, params)) {
        const sql = `SELECT a.claim::VARCHAR AS id, a.p, a.o, ${COLUMNS('tp', 'p')}, ${COLUMNS('tobj', 'o')}
          FROM ${this.t.annotation} a LEFT JOIN ${this.t.term} tp ON tp.id = a.p LEFT JOIN ${this.t.term} tobj ON tobj.id = a.o ${c.length ? 'WHERE ' + c.join(' AND ') : ''}`;
        for (const r of await this.executor.query(sql, params))
          yield factory.quad(factory.namedNode(UUID + r.id), this.node(r, +r.p, 'p'), this.node(r, +r.o, 'o'), base);
      }
    }
  }

  /** RDF/JS Source.match; `sourceContext` in Comunica is `{ sources: [source] }`. */
  match(s, p, o, g) {
    return Readable.from(this.quads(s, p, o, g), { objectMode: true });
  }
}
