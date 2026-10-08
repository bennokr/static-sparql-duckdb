import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localizeTextSearch } from '../src/text-search-syntax.mjs';

const TS = 'https://w3id.org/yourproject/textSearch';

test('the reserved SERVICE becomes a plain group; other text is untouched', () => {
  const query = `SELECT * WHERE { SERVICE <${TS}> { [] ts:query "a}b"; ts:result ?s } ?s ?p ?o }`;
  assert.equal(localizeTextSearch(query), `SELECT * WHERE { { [] ts:query "a}b"; ts:result ?s } ?s ?p ?o }`);
  const other = 'SELECT * WHERE { SERVICE <http://example.org/sparql> { ?s ?p ?o } }';
  assert.equal(localizeTextSearch(other), other);
});

test('several services, SILENT, comments and IRIs containing braces-like text', () => {
  const query = [
    `SELECT * WHERE {`,
    `  { SERVICE <${TS}> { [] ts:query "x"; # } in a comment`,
    `      ts:result ?a } }`,
    `  UNION { SERVICE SILENT <${TS}> { [] ts:query 'y'; ts:result ?a } }`,
    `}`,
  ].join('\n');
  const localized = localizeTextSearch(query);
  assert.doesNotMatch(localized, /SERVICE/);
  assert.equal(localized.split('{').length, query.split('{').length);
});
