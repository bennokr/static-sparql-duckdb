import { openNative } from '../src/native.mjs';

// Entities 1 and 2, a class 10; terms from 2^31. Claim 1 holds, 4 is a second voice for it, 2 denies "2 memberOf 10" (mined, with a
// probability), 3 says entity 1 is complete for birth place (mined: it is a reifier and no triple of the base graph).
const MEMBER = 2147483649, PROBABILITY = 2147483650, COMPLETE = 2147483652, BIRTH = 2147483653, TWO_TENTHS = 2147483651;
const id = n => `00000000-0000-0000-0000-00000000000${n}`;
export const PREFIXES = 'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX ed: <urn:pc:ed:> PREFIX schema: <http://schema.org/> PREFIX wd: <http://www.wikidata.org/entity/> ';
export async function claimDatabase() {
  const db = await openNative(':memory:');
  await db.exec(`
    CREATE TABLE term(id BIGINT, kind VARCHAR, lex VARCHAR, datatype VARCHAR);
    INSERT INTO term VALUES (${MEMBER}, 'iri', 'http://schema.org/memberOf', NULL), (${PROBABILITY}, 'iri', 'urn:pc:ed:tripleProbability', NULL),
      (${TWO_TENTHS}, 'literal', '0.2', 'http://www.w3.org/2001/XMLSchema#double'), (${COMPLETE}, 'iri', 'urn:pc:ed:completeFor', NULL),
      (${BIRTH}, 'iri', 'http://schema.org/birthPlace', NULL);
    CREATE TABLE claim(id UUID, s BIGINT, p BIGINT, o BIGINT, polarity TINYINT, kind VARCHAR);
    INSERT INTO claim VALUES ('${id(1)}', 1, ${MEMBER}, 10, 1, 'asserted'), ('${id(4)}', 1, ${MEMBER}, 10, 1, 'derived'),
      ('${id(2)}', 2, ${MEMBER}, 10, -1, 'mined'), ('${id(3)}', 1, ${COMPLETE}, ${BIRTH}, 1, 'mined');
    CREATE TABLE annotation(claim UUID, p BIGINT, o BIGINT);
    INSERT INTO annotation VALUES ('${id(2)}', ${PROBABILITY}, ${TWO_TENTHS});`);
  return db;
}

