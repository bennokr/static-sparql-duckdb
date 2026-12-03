import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsEngine } from '../src/claims-layout.mjs';
import { claimDatabase, PREFIXES } from './claims-fixture.mjs';

// Triple terms (RDF 1.2): a reifier's object, bound as a value, matched by its parts, joined on, taken apart and compared.
const Q = n => `http://www.wikidata.org/entity/Q${n}`, MEMBER = 'http://schema.org/memberOf';
const db = await claimDatabase(), engine = await claimsEngine(db);
const query = async sparql => (await (await engine.queryBindings(PREFIXES + sparql)).toArray());
const values = (rows, name) => rows.map(b => b.get(name)).map(v => (v.termType === 'Quad' ? `<<${v.subject.value} ${v.predicate.value} ${v.object.value}>>` : v.value)).sort();

test('a variable bound to a triple term comes back as a quoted triple', async () => {
  const rows = await query('SELECT ?t WHERE { ?r ed:negates ?t }');
  assert.deepEqual(values(rows, 't'), [`<<${Q(2)} ${MEMBER} ${Q(10)}>>`]);
  assert.equal(rows[0].get('t').termType, 'Quad');
});

test('two reifiers of one triple term join on it, a reifier and a denial of different triples do not', async () => {
  const same = await query('SELECT ?a ?b WHERE { ?a rdf:reifies ?t . ?b rdf:reifies ?t . FILTER(?a != ?b) }');
  assert.equal(same.length, 2);  // the asserted and the derived voice of one claim, in both orders
  assert.equal((await query('SELECT ?a WHERE { ?a rdf:reifies ?t . ?b ed:negates ?t }')).length, 0);
});

test('a triple term is a ground constant, a pattern of constants and variables, or both in one query', async () => {
  assert.equal((await query(`SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf wd:Q10 )>> }`)).length, 2);
  assert.equal((await query(`SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q1 schema:memberOf ?o )>> }`)).length, 2);
  assert.equal((await query(`SELECT ?r WHERE { ?r rdf:reifies <<( wd:Q2 schema:memberOf ?o )>> }`)).length, 0);  // Q2's is a denial
  assert.deepEqual(values(await query(`SELECT ?o WHERE { ?r ed:negates <<( wd:Q2 schema:memberOf ?o )>> . wd:Q1 schema:memberOf ?o }`), 'o'), [Q(10)]);
});

test('the triple-term functions take a triple term apart (evaluated by Comunica over the compiled patterns)', async () => {
  assert.deepEqual(values(await query('SELECT ?s WHERE { ?r ed:negates ?t . BIND(SUBJECT(?t) AS ?s) }'), 's'), [Q(2)]);
  assert.deepEqual(values(await query('SELECT ?o WHERE { ?r ed:negates ?t . BIND(OBJECT(?t) AS ?o) }'), 'o'), [Q(10)]);
  assert.equal((await query('SELECT ?r WHERE { ?r rdf:reifies ?t . FILTER(isTRIPLE(?t)) }')).length, 3);
});
