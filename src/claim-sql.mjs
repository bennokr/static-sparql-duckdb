// SQL over the three tables of a Pocket Knowledge release (claim, annotation, term) that every layout shares.
//
// A claim is its natural key (source, s, p, o, k); it has no id column. Its name, `urn:uuid:` + the UUID below, is computed with the
// release's own function (compact-kb/sql/macros.sql, claim_key). Its stance is `logit`, the log-odds that its triple holds: above 0
// it holds, below 0 it is denied (`ed:negates`), NULL it takes no side (a measurement). The tables lose nothing by being read through
// these subqueries: DuckDB computes the key only where a query uses it.
//
// A claim of a rule (kind 'mined' or 'defeasible') also has `ed:tripleProbability`, the probability its triple holds, computed from
// the logit and rounded to 6 digits. Its object is a literal that is not in any table: the id is PROBABILITY_BASE + the rounded
// value in millionths, so it needs no dictionary and is decoded by arithmetic.
export const PROBABILITY = 'urn:pc:ed:tripleProbability', PROBABILITY_ID = 4294967285, PROBABILITY_BASE = 4293000000, PROBABILITY_SCALE = 1e6;
export const XSD_DOUBLE = 'http://www.w3.org/2001/XMLSchema#double';
const KEY = a => `md5(concat_ws(chr(30), ${a}.source, ${a}.s, ${a}.p, ${a}.o, ${a}.k))::UUID`;
const RULE = c => `${c}.kind IN ('mined', 'defeasible') AND ${c}.logit IS NOT NULL`;
const MILLIONTHS = c => `round(1 / (1 + exp(-${c}.logit)) * ${PROBABILITY_SCALE})`;

/** The claims with `id` (the name's UUID) and `polarity` (the sign of the logit, 0 for none). */
export const claimsOf = claim => `(SELECT c.*, ${KEY('c')} AS id, coalesce(sign(c.logit), 0)::TINYINT AS polarity FROM ${claim} c)`;

/** The annotations as (claim UUID, p, o), and a rule's `ed:tripleProbability`. */
export const annotationsOf = (annotation, claim) => `(SELECT ${KEY('a')} AS claim, a.ap AS p, a.ao AS o FROM ${annotation} a
  UNION ALL SELECT ${KEY('c')}, ${PROBABILITY_ID}, ${PROBABILITY_BASE} + ${MILLIONTHS('c')}::BIGINT FROM ${claim} c WHERE ${RULE('c')})`;

/** The probability literals as (id, lexical form), for a dictionary. */
export const probabilityLiterals = claim => `SELECT DISTINCT ${PROBABILITY_BASE} + ${MILLIONTHS('c')}::BIGINT AS id,
  (${MILLIONTHS('c')} / ${PROBABILITY_SCALE})::VARCHAR AS lex FROM ${claim} c WHERE ${RULE('c')}`;

/** The literal of a probability id (null for any other id). */
export const probabilityLex = id => (id > PROBABILITY_BASE && id <= PROBABILITY_BASE + PROBABILITY_SCALE ? String((id - PROBABILITY_BASE) / PROBABILITY_SCALE) : null);

/** The terms with their strings: those of a language-tagged literal are rows of the text file (kind 'term_literal', key = the term's id). */
export const termsOf = (term, text) => (text ? `(SELECT t.id, t.kind, coalesce(t.lex, x.text) AS lex, t.datatype, t.language FROM ${term} t
  LEFT JOIN ${text} x ON x.kind = 'term_literal' AND x.key = t.id::VARCHAR)` : term);
