import { factory, tokens } from '../src/terms.mjs';
import { workloads } from '../src/workloads.mjs';
const B = 'http://www4.wiwiss.fu-berlin.de/bizer/bsbm/v01/vocabulary/';
const L = 'http://www.w3.org/2000/01/rdf-schema#label';
const TITLE = 'http://purl.org/dc/elements/1.1/title';
export function deriveQueries(store) {
  const candidates = [...store.match(null, factory.namedNode(B + 'productPropertyNumeric1'), null)].filter(
    q => Number(q.object.value) >= 100 && Number(q.object.value) < 500,
  );
  const product = candidates.find(
    q => tokens(store.getQuads(q.subject, factory.namedNode(L), null)[0].object.value)[0].length >= 3,
  ).subject;
  const label = store.getQuads(product, factory.namedNode(L), null)[0].object.value;
  const review = [...store.match(null, factory.namedNode(B + 'rating1'), null)].find(
    q =>
      Number(q.object.value) >= 4 &&
      store.getQuads(q.subject, factory.namedNode(B + 'reviewDate'), null)[0].object.value >= '2007-01-01',
  ).subject;
  const title = store.getQuads(review, factory.namedNode(TITLE), null)[0].object.value;
  const keyword = tokens(label)[0],
    reviewWord = tokens(title)[0];
  const params = { prefix: keyword.slice(0, 3), keyword, review: reviewWord, nativeBSBM: true };
  return { params, queries: workloads(params) };
}
