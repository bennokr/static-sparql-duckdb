// SQL over the three tables of a Pocket Knowledge release (claim, annotation, term) that every layout shares.
//
// A claim is its natural key (source, s, p, o, k); it has no id column. Its name, `urn:uuid:` + the UUID below, is computed with the
// release's own function (compact-kb/sql/macros.sql, claim_key). A source's claim has a `polarity`: 1 asserts its triple, -1 denies it
// (`ed:negates`), 0 says nothing about whether it holds. A rule's estimate has a `probability` that its triple holds and no polarity.
// The tables lose nothing by being read through these subqueries: DuckDB computes the key only where a query uses it.
//
// A claim with a probability has `ed:tripleProbability`, rounded to 6 digits. Its object is a literal that is not in any table: the id
// is PROBABILITY_BASE + the rounded value in millionths, so it needs no dictionary and is decoded by arithmetic.
export const PROBABILITY = 'urn:pc:ed:tripleProbability', PROBABILITY_ID = 4294967285, PROBABILITY_BASE = 4293000000, PROBABILITY_SCALE = 1e6;
export const XSD_DOUBLE = 'http://www.w3.org/2001/XMLSchema#double';
const KEY = a => `md5(concat_ws(chr(30), ${a}.source, ${a}.s, ${a}.p, ${a}.o, ${a}.k))::UUID`;
const ESTIMATE = c => `${c}.probability IS NOT NULL`;
const MILLIONTHS = c => `round(${c}.probability * ${PROBABILITY_SCALE})`;

/** The claims with `id` (the name's UUID); an estimate, which has no polarity, has 0. */
export const claimsOf = claim => `(SELECT c.* REPLACE (coalesce(c.polarity, 0)::TINYINT AS polarity), ${KEY('c')} AS id FROM ${claim} c)`;

/** The annotations as (claim UUID, p, o), and the `ed:tripleProbability` of an estimate. */
export const annotationsOf = (annotation, claim) => `(SELECT ${KEY('a')} AS claim, a.ap AS p, a.ao AS o FROM ${annotation} a
  UNION ALL SELECT ${KEY('c')}, ${PROBABILITY_ID}, ${PROBABILITY_BASE} + ${MILLIONTHS('c')}::BIGINT FROM ${claim} c WHERE ${ESTIMATE('c')})`;

/** The probability literals as (id, lexical form), for a dictionary. */
export const probabilityLiterals = claim => `SELECT DISTINCT ${PROBABILITY_BASE} + ${MILLIONTHS('c')}::BIGINT AS id,
  (${MILLIONTHS('c')} / ${PROBABILITY_SCALE})::VARCHAR AS lex FROM ${claim} c WHERE ${ESTIMATE('c')}`;

/** The literal of a probability id (null for any other id). */
export const probabilityLex = id => (id > PROBABILITY_BASE && id <= PROBABILITY_BASE + PROBABILITY_SCALE ? String((id - PROBABILITY_BASE) / PROBABILITY_SCALE) : null);

/** The terms with their strings: those of a language-tagged literal are rows of the text file (kind 'term_literal', key = the term's id).
 * An older release can still hold ed:tripleProbability as a term; this layer names it itself, so that row is left out. */
export const termsOf = (term, text) => `(SELECT t.id, t.kind, ${text ? 'coalesce(t.lex, x.text)' : 't.lex'} AS lex, t.datatype, t.language FROM ${term} t
  ${text ? `LEFT JOIN ${text} x ON x.kind = 'term_literal' AND x.key = t.id::VARCHAR` : ''} WHERE NOT (t.kind = 'iri' AND t.lex = '${PROBABILITY}'))`;
