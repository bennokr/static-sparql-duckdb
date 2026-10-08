export const PREFIXES=`PREFIX ts: <https://w3id.org/yourproject/textSearch#>
PREFIX bsbm: <http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX dc: <http://purl.org/dc/elements/1.1/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX ex: <urn:poc:>\n`;
export const searchService=(query,mode,result='product')=>`SERVICE <https://w3id.org/yourproject/textSearch> {
  [] ts:query ${JSON.stringify(query)}; ${mode?`ts:mode ts:${mode};`:''} ts:result ?${result}; ts:score ?score . }`;
export function workloads({prefix='cam',keyword='portable high quality',review='excellent quality',nativeBSBM=false}={}) {
  const price=nativeBSBM?'xsd:decimal(STR(?price))':'?price';
  const dt=nativeBSBM?'dateTime':'date'; const suffix=nativeBSBM?'T00:00:00':'';
  return {
    prefixJoin: PREFIXES+`SELECT ?product ?label ?score WHERE {
      ${searchService(prefix,'prefix')} ?product rdfs:label ?label; bsbm:productFeature ?feature .
    } ORDER BY DESC(?score) LIMIT 10`,
    textNumeric: PREFIXES+`SELECT ?product ?value ?score WHERE {
      ${searchService(keyword)} ?product bsbm:productPropertyNumeric1 ?value . FILTER(?value >=100 && ?value<500)
    } ORDER BY DESC(?score) LIMIT 20`,
    cheapOffers: PREFIXES+`SELECT ?product ?vendor ?price ?days WHERE {
      ?offer bsbm:product ?product; bsbm:vendor ?vendor; bsbm:price ?price; bsbm:deliveryDays ?days;
        bsbm:validFrom ?from; bsbm:validTo ?to . FILTER(${price}<100) FILTER(?days<=3)
      FILTER(?from <= "2008-06-01${suffix}"^^xsd:${dt}) FILTER(?to >= "2008-06-01${suffix}"^^xsd:${dt})
    } ORDER BY ${price} LIMIT 20`,
    reviews: PREFIXES+`SELECT ?review ?title ?rating ?date ?score WHERE {
      ${searchService(review,undefined,'review')} ?review dc:title ?title; bsbm:rating1 ?rating; bsbm:reviewDate ?date .
      FILTER(?rating>=4) FILTER(?date >= "2007-01-01${suffix}"^^xsd:${dt})
    } ORDER BY DESC(?score) LIMIT 10`,
  };
}
