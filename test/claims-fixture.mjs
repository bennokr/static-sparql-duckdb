import { openNative } from '../src/native.mjs';

// Entities 1 and 2, a class 10; terms from 2^31. A claim has no id: its key is (source, s, p, o, k) and its name is that key as a UUID.
// The first claim holds, the second is another source's voice for it, the third is a source's denial of "2 memberOf 10", the fourth says
// entity 1 is complete for birth place (mined, probability 0.95: a reifier and no triple of the base graph), the fifth is a peer negation
// of "3 memberOf 10" (mined, probability 0.2: a claim of a triple that probably does not hold, not a denial). The first claim has a note
// in a language: the string of that term is a row of the text file, not of `term`.
const MEMBER = 2147483649, COMPLETE = 2147483652, BIRTH = 2147483653, NOTE = 2147483654, HELLO = 2147483655;
export const PREFIXES = 'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX ed: <urn:pc:ed:> PREFIX schema: <http://schema.org/> PREFIX wd: <http://www.wikidata.org/entity/> ';
export async function claimDatabase() {
  const db = await openNative(':memory:');
  await db.exec(`
    CREATE TABLE term(id BIGINT, kind VARCHAR, lex VARCHAR, datatype VARCHAR, language VARCHAR);
    INSERT INTO term VALUES (${MEMBER}, 'iri', 'http://schema.org/memberOf', NULL, NULL), (${COMPLETE}, 'iri', 'urn:pc:ed:completeFor', NULL, NULL),
      (${BIRTH}, 'iri', 'http://schema.org/birthPlace', NULL, NULL), (${NOTE}, 'iri', 'urn:pc:ed:note', NULL, NULL),
      (${HELLO}, 'literal', NULL, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString', 'en');
    CREATE TABLE text(entity_id BIGINT, language VARCHAR, text VARCHAR, kind VARCHAR, key VARCHAR);
    INSERT INTO text VALUES (NULL, 'en', 'hello', 'term_literal', '${HELLO}');
    CREATE TABLE claim(s BIGINT, p BIGINT, o BIGINT, source INTEGER, k INTEGER, kind VARCHAR, polarity TINYINT, probability DOUBLE);
    INSERT INTO claim VALUES (1, ${MEMBER}, 10, 1, 0, 'asserted', 1, NULL), (1, ${MEMBER}, 10, 2, 0, 'derived', 1, NULL),
      (2, ${MEMBER}, 10, 3, 0, 'asserted', -1, NULL), (1, ${COMPLETE}, ${BIRTH}, 4, 0, 'mined', NULL, 0.95), (3, ${MEMBER}, 10, 5, 0, 'mined', NULL, 0.2);
    CREATE TABLE annotation(s BIGINT, p BIGINT, o BIGINT, source INTEGER, k INTEGER, ap BIGINT, ao BIGINT);
    INSERT INTO annotation VALUES (1, ${MEMBER}, 10, 1, 0, ${NOTE}, ${HELLO});`);
  return db;
}

/** The name of the claim with this key, as the release computes it (claim_key in compact-kb/sql/macros.sql). */
export async function claimName(db, { source, s, p, o, k = 0 }) {
  return (await db.query(`SELECT md5(concat_ws(chr(30), ?, ?, ?, ?, ?))::UUID::VARCHAR AS name`, [source, s, p, o, k]))[0].name;
}
