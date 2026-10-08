import { normalizeText, tokens, XSD, TS } from '../terms.mjs';
import { unsupportedService as unsupported } from './errors.mjs';
import { join, param, raw, sql } from './sql.mjs';

const TS_NS = TS + '#';
const ATTRIBUTES = ['query', 'mode', 'result', 'score'];
const MODES = ['keyword', 'prefix', 'fuzzy'];
const FTS = 'fts_main_search_documents';

function collectPatterns(input, out = []) {
  if (input.type === 'bgp') out.push(...input.patterns);
  else if (input.type === 'pattern') out.push(input);
  else if (input.type === 'join') input.input.forEach(i => collectPatterns(i, out));
  else unsupported('Text SERVICE must contain one descriptor BGP');
  return out;
}

function readAttributes(patterns) {
  const attributes = new Map();
  const subject = patterns[0]?.subject;
  for (const p of patterns) {
    if (p.predicate.termType !== 'NamedNode' || !p.predicate.value.startsWith(TS_NS)) {
      unsupported('Invalid textSearch descriptor');
    }
    if (!subject.equals(p.subject)) unsupported('Only one textSearch descriptor is supported');
    const key = p.predicate.value.slice(TS_NS.length);
    if (!ATTRIBUTES.includes(key) || attributes.has(key))
      unsupported('Invalid or duplicate textSearch attribute');
    attributes.set(key, p.object);
  }
  return attributes;
}

function readMode(term) {
  if (!term) return 'keyword';
  const mode = term.termType === 'NamedNode' ? term.value.slice(TS_NS.length) : '';
  if (!term.value.startsWith(TS_NS) || !MODES.includes(mode)) unsupported('Unknown search mode');
  return mode;
}

function checkService(op) {
  if (op.name.termType !== 'NamedNode' || op.name.value !== TS) {
    unsupported('Only the reserved local textSearch SERVICE is supported');
  }
  if (op.silent) unsupported('SERVICE SILENT');
}

function checkQuery(query, result, score) {
  if (query?.termType !== 'Literal' || query.datatype.value !== XSD + 'string' || !result) {
    unsupported('Text query must be a constant xsd:string and result is required');
  }
  if (score && score.termType !== 'Variable') unsupported('Score must be a variable');
}

/** True for a triple pattern of a search descriptor (`[] ts:query "..."`, `ts:result ?x`, ...). */
export const isDescriptorPattern = p =>
  p.predicate.termType === 'NamedNode' && p.predicate.value.startsWith(TS_NS);

/** Parses `SERVICE <textSearch> { [] ts:query ...; ts:result ?x }` into its descriptor. */
export function parseTextSearch(op, manifest) {
  checkService(op);
  return readDescriptor(collectPatterns(op.input), manifest);
}

/** Validates the triple patterns of one descriptor and returns {query, mode, result, score}. */
export function readDescriptor(patterns, manifest) {
  const attributes = readAttributes(patterns);
  const [query, result, score] = ['query', 'result', 'score'].map(key => attributes.get(key));
  checkQuery(query, result, score);
  const mode = readMode(attributes.get('mode'));
  if (!manifest.config.search[mode]?.length) unsupported(`Search mode ${mode} is not configured`);
  return { query: query.value, mode, result, score };
}

/**
 * SQL returning (id, score) for a search. Keyword mode is the persisted match_bm25 macro in core SQL
 * (no stemming or stopwords), so runtime queries need no second FTS Wasm binary.
 */
export function searchSql(mode, query) {
  return mode === 'keyword' ? keywordSql(query) : prefixOrFuzzySql(mode, query);
}

function keywordSql(query) {
  const words = [...new Set(tokens(query))];
  if (!words.length) return raw('SELECT id,0::DOUBLE AS score FROM search_documents WHERE FALSE');
  const wordParams = join(words.map(param), ',');
  return sql`SELECT d.name AS id,sum(log((st.num_docs-di.df+0.5)/(di.df+0.5)+1)*
    (tf.tf*2.2)/(tf.tf+1.2*(0.25+0.75*d.len/st.avgdl))) AS score
    FROM (SELECT tt.docid,tt.termid,count(*) AS tf FROM ${raw(FTS)}.terms tt
      JOIN ${raw(FTS)}.fields f USING(fieldid)
      JOIN ${raw(FTS)}.dict di USING(termid)
      WHERE f.field='keyword' AND di.term IN (${wordParams}) GROUP BY tt.docid,tt.termid) tf
    JOIN ${raw(FTS)}.docs d USING(docid)
    JOIN ${raw(FTS)}.dict di USING(termid)
    CROSS JOIN ${raw(FTS)}.stats st GROUP BY d.name`;
}

function prefixOrFuzzySql(mode, query) {
  const word = tokens(query);
  if (word.length !== 1 || normalizeText(query).trim() !== word[0]) {
    unsupported('Prefix/fuzzy search requires one alphabetic token');
  }
  const q = param(word[0]);
  const prefix = mode === 'prefix';
  const predicate = prefix ? sql`starts_with(di.term,${q})` : sql`levenshtein(di.term,${q})<=1`;
  const scoring = prefix ? sql`length(${q})::DOUBLE/length(di.term)` : sql`1.0/(1+levenshtein(di.term,${q}))`;
  return sql`SELECT d.name AS id,max(${scoring}) AS score FROM ${raw(FTS)}.dict di
    JOIN ${raw(FTS)}.terms tt USING(termid)
    JOIN ${raw(FTS)}.docs d USING(docid)
    JOIN ${raw(FTS)}.fields f USING(fieldid)
    WHERE f.field='${raw(mode)}' AND ${predicate} GROUP BY d.name`;
}
