import { TS } from './terms.mjs';

const SERVICE_OPENING = new RegExp(`SERVICE\\s+(?:SILENT\\s+)?<${TS.replace(/[.]/g, '\\.')}>\\s*\\{`, 'gi');

/** If a string, IRI or comment starts at `i`, the index of its last character; otherwise `i`. */
function skipToken(text, i) {
  const c = text[i];
  if (c === '"' || c === "'") return skipDelimited(text, i, c);
  if (c === '<' && /^<[^\s<>"{}|^`\\]*>/.test(text.slice(i))) return i + text.slice(i).indexOf('>');
  if (c !== '#') return i;
  const newline = text.indexOf('\n', i);
  return newline === -1 ? text.length : newline;
}

/** Index of the `}` that closes the group opened just before `from`, skipping strings, IRIs and comments. */
function closingBrace(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    i = skipToken(text, i);
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  throw new Error('Unbalanced braces in text-search SERVICE');
}

function skipDelimited(text, start, quote) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return text.length;
}

/**
 * `SERVICE <textSearch> { descriptor }` becomes a plain group `{ descriptor }`. The service IRI is reserved and
 * never contacted, but Comunica would try to fetch it whenever it has to split the query (OPTIONAL, REGEX, ...).
 * As plain patterns the descriptor reaches the DuckDB source in every case; the compiler recognizes it there.
 */
export function localizeTextSearch(sparql) {
  let out = '';
  let last = 0;
  for (const match of sparql.matchAll(SERVICE_OPENING)) {
    if (match.index < last) continue;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = closingBrace(sparql, bodyStart);
    out += sparql.slice(last, match.index) + '{' + sparql.slice(bodyStart, bodyEnd + 1);
    last = bodyEnd + 1;
  }
  return out + sparql.slice(last);
}
