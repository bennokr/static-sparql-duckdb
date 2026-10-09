export const PREFIXES = `PREFIX ts: <https://w3id.org/yourproject/textSearch#>
PREFIX bsbm: <http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dc: <http://purl.org/dc/elements/1.1/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX ex: <urn:ex:>\n`;
export const searchService = (
  query,
  mode,
  result = 'product',
  withScore = true,
) => `SERVICE <https://w3id.org/yourproject/textSearch> {
  [] ts:query ${JSON.stringify(query)}; ${mode ? `ts:mode ts:${mode};` : ''} ts:result ?${result}${withScore ? '; ts:score ?score' : ''} . }`;

/** A one-edit misspelling of `word` (fuzzy search accepts Levenshtein distance 1). */
export const misspell = word => word.slice(0, -1) + (word.endsWith('x') ? 'y' : 'x');

const textOptional = ({ prefix }) => ({
  expected: 'pushdown',
  query:
    PREFIXES +
    `SELECT ?product ?label ?score ?value WHERE {
      ${searchService(prefix, 'prefix')} ?product rdfs:label ?label .
      OPTIONAL { ?product bsbm:productPropertyNumeric2 ?value }
    } ORDER BY DESC(?score) LIMIT 10`,
});

const fuzzyUnion = ({ keyword, review }) => ({
  expected: 'pushdown',
  query:
    PREFIXES +
    `SELECT DISTINCT ?item ?label WHERE {
      { ${searchService(misspell(keyword), 'fuzzy', 'item', false)} ?item rdfs:label ?label }
      UNION
      { ${searchService(review, undefined, 'item', false)} ?item dc:title ?label }
    } ORDER BY ?label LIMIT 20`,
});

const textFeatures = ({ prefix }) => ({
  expected: 'pushdown',
  query:
    PREFIXES +
    `SELECT DISTINCT ?product ?label WHERE {
      ${searchService(prefix, 'prefix', 'product', false)} ?product rdfs:label ?label; bsbm:productFeature ?feature .
    } ORDER BY ?label LIMIT 15`,
});

const textRegex = ({ prefix }) => ({
  expected: 'fallback',
  query:
    PREFIXES +
    `SELECT ?product ?label ?score WHERE {
      ${searchService(prefix, 'prefix')} ?product rdfs:label ?label . FILTER REGEX(?label, "e")
    } ORDER BY DESC(?score) LIMIT 10`,
});

const unionWithScores = ({ keyword, review }) => ({
  expected: 'fallback',
  query:
    PREFIXES +
    `SELECT ?item ?score WHERE {
      { ${searchService(keyword, undefined, 'item')} } UNION { ${searchService(review, undefined, 'item')} }
    } ORDER BY DESC(?score) LIMIT 10`,
});

/**
 * Text search combined with constructs that are not one SQL statement or not pushed down at all.
 * Each entry says how it is expected to execute: 'pushdown' (one statement), 'partial' (Comunica joins pushed-down
 * statements) or 'fallback' (part of the query is evaluated by Comunica).
 */
export function mixedWorkloads({ prefix = 'cam', keyword = 'camera', review = 'excellent' } = {}) {
  const params = { prefix, keyword, review };
  const builders = { textOptional, fuzzyUnion, textFeatures, textRegex, unionWithScores };
  return Object.fromEntries(Object.entries(builders).map(([name, build]) => [name, build(params)]));
}

export function workloads({
  prefix = 'cam',
  keyword = 'portable high quality',
  review = 'excellent quality',
  nativeBSBM = false,
} = {}) {
  const price = nativeBSBM ? 'xsd:decimal(STR(?price))' : '?price';
  const dt = nativeBSBM ? 'dateTime' : 'date';
  const suffix = nativeBSBM ? 'T00:00:00' : '';
  return {
    prefixJoin:
      PREFIXES +
      `SELECT ?product ?label ?score WHERE {
      ${searchService(prefix, 'prefix')} ?product rdfs:label ?label; bsbm:productFeature ?feature .
    } ORDER BY DESC(?score) LIMIT 10`,
    textNumeric:
      PREFIXES +
      `SELECT ?product ?value ?score WHERE {
      ${searchService(keyword)} ?product bsbm:productPropertyNumeric1 ?value . FILTER(?value >=100 && ?value<500)
    } ORDER BY DESC(?score) LIMIT 20`,
    cheapOffers:
      PREFIXES +
      `SELECT ?product ?vendor ?price ?days WHERE {
      ?offer bsbm:product ?product; bsbm:vendor ?vendor; bsbm:price ?price; bsbm:deliveryDays ?days;
        bsbm:validFrom ?from; bsbm:validTo ?to . FILTER(${price}<100) FILTER(?days<=3)
      FILTER(?from <= "2008-06-01${suffix}"^^xsd:${dt}) FILTER(?to >= "2008-06-01${suffix}"^^xsd:${dt})
    } ORDER BY ${price} LIMIT 20`,
    reviews:
      PREFIXES +
      `SELECT ?review ?title ?rating ?date ?score WHERE {
      ${searchService(review, undefined, 'review')} ?review dc:title ?title; bsbm:rating1 ?rating; bsbm:reviewDate ?date .
      FILTER(?rating>=4) FILTER(?date >= "2007-01-01${suffix}"^^xsd:${dt})
    } ORDER BY DESC(?score) LIMIT 10`,
  };
}
