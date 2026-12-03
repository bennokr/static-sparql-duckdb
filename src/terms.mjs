import { DataFactory } from 'n3';
export const XSD = 'http://www.w3.org/2001/XMLSchema#';
export const TS = 'https://w3id.org/yourproject/textSearch';
export const factory = DataFactory;
// A stable, lossless dictionary key (lexical form, language and datatype included).
export function encodeTerm(t) {
  if (t.direction) throw new Error('Directional language strings are not supported');
  if (t.termType === 'Literal') return JSON.stringify(['L', t.value, t.language, t.datatype.value]);
  if (t.termType === 'NamedNode') return JSON.stringify(['N', t.value]);
  if (t.termType === 'BlankNode') return JSON.stringify(['B', t.value]);
  // A triple term: its three components' keys (so decoding it needs no other row)
  if (t.termType === 'Quad') return JSON.stringify(['Q', encodeTerm(t.subject), encodeTerm(t.predicate), encodeTerm(t.object)]);
  throw new Error(`Unsupported RDF term: ${t.termType}`);
}
export function decodeTerm(s) {
  const [type, value, language, datatype] = JSON.parse(s);
  if (type === 'N') return factory.namedNode(value);
  if (type === 'B') return factory.blankNode(value);
  if (type === 'L') return factory.literal(value, language || factory.namedNode(datatype));
  if (type === 'Q') return factory.quad(decodeTerm(value), decodeTerm(language), decodeTerm(datatype));
  throw new Error('Invalid dictionary term');
}
export function normalizeText(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}
export function tokens(s) {
  return normalizeText(s).match(/[a-z]+/g) ?? [];
}
