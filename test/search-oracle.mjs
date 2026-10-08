import { tokens, encodeTerm } from '../src/terms.mjs';
// Independent in-memory oracle from RDF literals, never from DuckDB's FTS tables.
export function searchOracle(store, manifest, query, mode = 'keyword') {
  const documents = new Map();
  for (const quad of store) {
    if (quad.object.termType !== 'Literal') continue;
    const fields = Object.keys(manifest.config.search).filter(f =>
      manifest.config.search[f].includes(quad.predicate.value),
    );
    if (!fields.length) continue;
    const key = encodeTerm(quad.subject);
    if (!documents.has(key)) documents.set(key, { term: quad.subject, keyword: [], prefix: [], fuzzy: [] });
    for (const field of fields) documents.get(key)[field].push(...tokens(quad.object.value));
  }
  const docs = [...documents.values()];
  const frequency = new Map();
  for (const doc of docs) {
    doc.all = [...doc.keyword, ...doc.prefix, ...doc.fuzzy];
    for (const word of new Set(doc.all)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const corpus = { docs, frequency, averageLength: docs.reduce((s, d) => s + d.all.length, 0) / docs.length };
  const queryTokens = [...new Set(tokens(query))];
  const scorer = { keyword: keywordScore, prefix: prefixScore, fuzzy: fuzzyScore }[mode];
  return docs.flatMap(doc => {
    const score = scorer(doc, queryTokens, corpus);
    return score === undefined ? [] : [{ term: doc.term, score }];
  });
}

function keywordScore(doc, queryTokens, { docs, frequency, averageLength }) {
  const matches = queryTokens.filter(t => doc.keyword.includes(t));
  if (!matches.length) return undefined;
  const k = 1.2;
  const b = 0.75;
  return matches.reduce((sum, t) => {
    const tf = doc.keyword.filter(w => w === t).length;
    const df = frequency.get(t);
    const idf = Math.log10((docs.length - df + 0.5) / (df + 0.5) + 1);
    return sum + (idf * tf * (k + 1)) / (tf + k * (1 - b + (b * doc.all.length) / averageLength));
  }, 0);
}

function prefixScore(doc, [token]) {
  const matches = doc.prefix.filter(w => w.startsWith(token));
  return matches.length ? Math.max(...matches.map(w => token.length / w.length)) : undefined;
}

function fuzzyScore(doc, [token]) {
  const matches = doc.fuzzy.map(w => distance(w, token)).filter(d => d <= 1);
  return matches.length ? 1 / (1 + Math.min(...matches)) : undefined;
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
/** Replaces every text-search SERVICE block with VALUES computed by the independent oracle. */
export function substituteSearchWithValues(query, store, manifest) {
  const blocks = /SERVICE <https:\/\/w3id.org\/yourproject\/textSearch>\s*\{[^}]*\}/g;
  return query.replace(blocks, block => {
    const text = JSON.parse(block.match(/ts:query\s+("(?:\\.|[^"\\])*")/)[1]);
    const mode = block.match(/ts:mode ts:(\w+)/)?.[1] ?? 'keyword';
    const variable = block.match(/ts:result\s+\?(\w+)/)[1];
    const candidates = searchOracle(store, manifest, text, mode);
    const values = candidates.map(({ term, score }) => `(<${term.value}> "${score}"^^xsd:double)`).join('\n');
    return `VALUES (?${variable} ?score) {${values}}`;
  });
}

export function scoreBag(rows) {
  return rows
    .map(b =>
      JSON.stringify(
        [...b]
          .map(([v, t]) => [v.value, v.value === 'score' ? Number(t.value).toFixed(10) : encodeTerm(t)])
          .sort((a, b) => a[0].localeCompare(b[0])),
      ),
    )
    .sort();
}
