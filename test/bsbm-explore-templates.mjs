// The twelve BSBM Explore queries, instantiated for a generated dataset.
// Templates come from the downloaded bsbmtools (build/generator, see scripts/generate-bsbm.mjs); they are read at
// run time and not copied into this repository. Parameters are chosen from the data so most queries are non-empty.
import { readFile } from 'node:fs/promises';

const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const REV_TEXT = 'http://purl.org/stuff/rev#text';
const US = 'http://downlode.org/rdf/iso-3166/countries#US';
const TEMPLATES = 'build/generator/bsbmtools-0.2/queries/explore';

const objects = (store, s, p) => store.getObjects(s, p, null);
const subjects = (store, p, o) => store.getSubjects(p, o, null);
const iri = term => `<${term.value}>`;

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v.value, (counts.get(v.value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([value]) => value);
}

/** The most populated product type and its three most common features (so UNION/OFFSET queries return rows). */
function popularShape(store) {
  const products = subjects(store, B + 'productPropertyNumeric1', null);
  const type = mostCommon(products.flatMap(p => objects(store, p, RDF_TYPE)))[0];
  const ofType = products.filter(p => objects(store, p, RDF_TYPE).some(t => t.value === type));
  const features = mostCommon(ofType.flatMap(p => objects(store, p, B + 'productFeature')));
  return { type, features: features.slice(0, 3).map(f => `<${f}>`) };
}

function numeric(store, product, property) {
  return Number(objects(store, product, B + property)[0].value);
}

/** A product with reviews and offers, and (when possible) one with an English review text. */
function reviewedProducts(store) {
  const reviewed = objects(store, null, B + 'reviewFor').filter(
    p => subjects(store, B + 'product', p).length,
  );
  const english = subjects(store, REV_TEXT, null).filter(
    r => objects(store, r, REV_TEXT)[0].language === 'en',
  );
  return { any: reviewed[0], english: objects(store, english[0], B + 'reviewFor')[0] ?? reviewed[0] };
}

/** A product with an offer that a US vendor delivers within three days. */
function usOfferProduct(store, fallback) {
  const offer = subjects(store, B + 'product', null).find(o => {
    const vendor = objects(store, o, B + 'vendor')[0];
    const days = Number(objects(store, o, B + 'deliveryDays')[0]?.value);
    return objects(store, vendor, B + 'country').some(c => c.value === US) && days <= 3;
  });
  return offer ? objects(store, offer, B + 'product')[0] : fallback;
}

function isSimilar(store, a, b) {
  const featuresOfB = objects(store, b, B + 'productFeature');
  const sharesFeature = objects(store, a, B + 'productFeature').some(f => featuresOfB.some(g => g.equals(f)));
  const close = (property, limit) =>
    Math.abs(numeric(store, a, property) - numeric(store, b, property)) < limit;
  return sharesFeature && close('productPropertyNumeric1', 120) && close('productPropertyNumeric2', 170);
}

/** A product that has a similar product (shared feature, close first numeric property), for BSBM Q5. */
function productWithSimilar(store, fallback) {
  const products = subjects(store, B + 'productPropertyNumeric2', null);
  return products.find(a => products.some(b => !a.equals(b) && isSimilar(store, a, b))) ?? fallback;
}

export function exploreParameters(store) {
  const { type, features } = popularShape(store);
  const { any, english } = reviewedProducts(store);
  const offer = subjects(store, B + 'product', any)[0];
  const review = subjects(store, B + 'reviewFor', any)[0];
  const label = objects(store, any, LABEL)[0].value;
  return {
    ProductType: `<${type}>`,
    ProductFeature1: features[0],
    ProductFeature2: features[1],
    ProductFeature3: features[2],
    x: 0,
    y: 100000,
    ProductXYZ: iri(any),
    OfferXYZ: iri(offer),
    ReviewXYZ: iri(review),
    currentDate: '"2000-01-01T00:00:00"^^<http://www.w3.org/2001/XMLSchema#dateTime>',
    word1: label.split(' ')[0],
    perQuery: {
      // Q4 skips five rows (OFFSET 5), so match every product of the type that has the first feature.
      4: { ProductFeature2: features[0], ProductFeature3: features[0] },
      5: { ProductXYZ: iri(productWithSimilar(store, any)) },
      8: { ProductXYZ: iri(english) },
      10: { ProductXYZ: iri(usOfferProduct(store, any)) },
    },
  };
}

const formOf = text => /^\s*(?:PREFIX[^\n]*\n|\s)*(\w+)/i.exec(text)[1].toUpperCase();

/** @returns {Promise<{id: number, form: string, query: string}[]>} */
export async function exploreQueries(store) {
  const { perQuery, ...shared } = exploreParameters(store);
  const queries = [];
  for (let id = 1; id <= 12; id++) {
    const template = await readFile(`${TEMPLATES}/query${id}.txt`, 'utf8');
    const values = { ...shared, ...perQuery[id] };
    const query = template.replace(/%(\w+)%/g, (_, name) => values[name]);
    queries.push({ id, form: formOf(query), query });
  }
  return queries;
}
