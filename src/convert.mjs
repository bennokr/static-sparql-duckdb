import { Parser } from 'n3';
import { mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openNative } from './native.mjs';
import { encodeTerm, XSD } from './terms.mjs';

export function expandConfig(config) {
  const expand = p => {
    if (p.startsWith('xsd:')) return XSD + p.slice(4);
    const [prefix, ...rest] = p.split(':');
    return config.prefixes?.[prefix] ? config.prefixes[prefix] + rest.join(':') : p;
  };
  return {
    search: Object.fromEntries(['keyword', 'prefix', 'fuzzy'].map(m => [m, (config.search?.[m] ?? []).map(expand)])),
    filters: Object.fromEntries(['numeric', 'integer', 'date', 'boolean'].map(m => [m, (config.filters?.[m] ?? []).map(expand)])),
    datatypeMappings: Object.fromEntries(Object.entries(config.datatypeMappings ?? {}).map(([a,b]) => [expand(a),expand(b)])),
  };
}
const sqlString = s => "'" + s.replaceAll("'", "''") + "'";
const integerTypes = ['integer','int','long','short','byte','nonNegativeInteger','positiveInteger','nonPositiveInteger','negativeInteger','unsignedInt','unsignedShort','unsignedByte'];
export async function convert({ input, output, config }) {
  const started = performance.now();
  const bytes = await readFile(input);
  const rdf = new Parser({ format: input.endsWith('.ttl') ? 'Turtle' : 'N-Triples', blankNodePrefix: '' }).parse(bytes.toString());
  const expanded = expandConfig(config);
  await mkdir(dirname(resolve(output)), { recursive: true });
  await unlink(output).catch(e => { if (e.code !== 'ENOENT') throw e; });
  const db = await openNative(output,false,{default_block_size:String(config.blockSize ?? 65536),storage_compatibility_version:config.storageVersion ?? 'latest'});
  let committed = false;
  try {
    await db.exec('INSTALL fts; LOAD fts; BEGIN;');
    await db.exec(`-- Lookup by md5 hash instead of UNIQUE(term): a string ART index costs ~3x the table itself. Rows are written
      -- ordered by h, so equality on h prunes via zonemaps; PRIMARY KEY(id) serves id -> term decoding.
      CREATE TABLE terms(id UINTEGER PRIMARY KEY, term VARCHAR NOT NULL, h UBIGINT NOT NULL);
      CREATE TEMP TABLE terms_raw(id UINTEGER, term VARCHAR);
      CREATE TABLE triples(s UINTEGER NOT NULL, p UINTEGER NOT NULL, o UINTEGER NOT NULL);
      CREATE TEMP TABLE term_meta(id UINTEGER, lexical VARCHAR, datatype VARCHAR, language VARCHAR);
      CREATE TABLE search_documents(id UINTEGER PRIMARY KEY, keyword VARCHAR, prefix VARCHAR, fuzzy VARCHAR);
      CREATE TABLE metadata(key VARCHAR PRIMARY KEY, value VARCHAR);`);
    const ta = await db.connection.createAppender('terms_raw');
    const ma = await db.connection.createAppender('term_meta');
    const qa = await db.connection.createAppender('triples');
    const ids = new Map(); const terms = new Map(); const seen = new Set();
    const id = term => {
      const key = encodeTerm(term);
      if (!ids.has(key)) {
        const value = ids.size + 1;
        ids.set(key, value); terms.set(value, term);
        ta.appendUInteger(value); ta.appendVarchar(key); ta.endRow();
        ma.appendUInteger(value); ma.appendVarchar(term.value);
        ma.appendVarchar(term.datatype?.value ?? ''); ma.appendVarchar(term.language ?? ''); ma.endRow();
      }
      return ids.get(key);
    };
    let duplicateTriples = 0;
    for (const q of rdf) {
      if (q.graph.termType !== 'DefaultGraph') throw new Error('Sprint 1 supports one default graph only');
      const row = [id(q.subject), id(q.predicate), id(q.object)];
      const key = row.join(',');
      if (seen.has(key)) { duplicateTriples++; continue; }
      seen.add(key); for (const n of row) qa.appendUInteger(n); qa.endRow();
    }
    ta.closeSync(); ma.closeSync(); qa.closeSync();
    await db.exec('INSERT INTO terms SELECT id, term, md5_number_lower(term) AS h FROM terms_raw ORDER BY h; DROP TABLE terms_raw;');
    await db.exec('CREATE TABLE sorted_triples AS SELECT * FROM triples ORDER BY p,s,o; DROP TABLE triples; ALTER TABLE sorted_triples RENAME TO triples;');
    const predicateIds = list => list.map(p => ids.get(JSON.stringify(['N', p]))).filter(Boolean);
    const eligible = list => predicateIds(list).join(',') || '0';
    await db.exec(`INSERT INTO search_documents SELECT s,
      string_agg(m.lexical, ' ' ORDER BY t.p,t.o) FILTER(WHERE p IN (${eligible(expanded.search.keyword)})),
      string_agg(m.lexical, ' ' ORDER BY t.p,t.o) FILTER(WHERE p IN (${eligible(expanded.search.prefix)})),
      string_agg(m.lexical, ' ' ORDER BY t.p,t.o) FILTER(WHERE p IN (${eligible(expanded.search.fuzzy)}))
      FROM triples t JOIN term_meta m ON m.id=t.o
      WHERE m.datatype<>'' AND p IN (${eligible([...expanded.search.keyword,...expanded.search.prefix,...expanded.search.fuzzy])}) GROUP BY s;`);
    const numeric = [...expanded.filters.numeric, ...expanded.filters.integer];
    const specs = [
      ['numeric_values', 'DOUBLE', numeric, `m.datatype IN ('${XSD}double','${XSD}float') AND regexp_full_match(m.lexical,'[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?')`],
      ['integer_values', 'BIGINT', numeric, `m.datatype IN (${integerTypes.map(t => sqlString(XSD+t)).join(',')}) AND regexp_full_match(m.lexical,'[+-]?[0-9]+') AND
        CASE m.datatype
          WHEN '${XSD}int' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN -2147483648 AND 2147483647
          WHEN '${XSD}short' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN -32768 AND 32767
          WHEN '${XSD}byte' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN -128 AND 127
          WHEN '${XSD}unsignedInt' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN 0 AND 4294967295
          WHEN '${XSD}unsignedShort' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN 0 AND 65535
          WHEN '${XSD}unsignedByte' THEN TRY_CAST(m.lexical AS BIGINT) BETWEEN 0 AND 255
          WHEN '${XSD}positiveInteger' THEN TRY_CAST(m.lexical AS BIGINT)>0
          WHEN '${XSD}negativeInteger' THEN TRY_CAST(m.lexical AS BIGINT)<0
          WHEN '${XSD}nonPositiveInteger' THEN TRY_CAST(m.lexical AS BIGINT)<=0
          WHEN '${XSD}nonNegativeInteger' THEN TRY_CAST(m.lexical AS BIGINT)>=0
          ELSE TRUE END`],
      ['decimal_values', 'DECIMAL(38,18)', expanded.filters.numeric, `m.datatype IN (${[XSD+'decimal',...Object.entries(expanded.datatypeMappings).filter(([,v])=>v===XSD+'decimal').map(([k])=>k)].map(sqlString).join(',')}) AND regexp_full_match(m.lexical,'[+-]?([0-9]{1,20}(\\.[0-9]{0,18})?|\\.[0-9]{1,18})')`],
      ['date_values', 'DATE', expanded.filters.date, `m.datatype='${XSD}date' AND regexp_full_match(m.lexical,'[0-9]{4}-[0-9]{2}-[0-9]{2}')`],
      ['time_values', 'TIMESTAMP', expanded.filters.date, `m.datatype='${XSD}dateTime' AND regexp_full_match(m.lexical,'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?')`],
      ['boolean_values', 'BOOLEAN', expanded.filters.boolean, `m.datatype='${XSD}boolean' AND m.lexical IN ('true','false','1','0')`],
    ];
    const typedPredicates = {};
    for (const [table,type,predicates,valid] of specs) {
      const value=table==='numeric_values'?`CASE WHEN m.datatype='${XSD}float' THEN TRY_CAST(TRY_CAST(m.lexical AS FLOAT) AS DOUBLE) ELSE TRY_CAST(m.lexical AS DOUBLE) END`:`TRY_CAST(m.lexical AS ${type})`;
      await db.exec(`CREATE TABLE ${table}(s UINTEGER, p UINTEGER, o UINTEGER, value ${type});
        INSERT INTO ${table} SELECT t.s,t.p,t.o,${value} FROM triples t JOIN term_meta m ON m.id=t.o
        WHERE p IN (${eligible(predicates)}) AND (${valid}) AND ${value} IS NOT NULL ORDER BY t.p,${value},t.s;`);
      for (const row of await db.query(`SELECT p,count(*) AS count FROM ${table} GROUP BY p`)) {
        const iri = terms.get(row.p).value;
        if (typedPredicates[iri]) throw new Error(`Mixed native types for ${iri} are outside sprint 1`);
        const datatypes = (await db.query(`SELECT DISTINCT m.datatype FROM ${table} v JOIN term_meta m ON m.id=v.o WHERE v.p=?`,[row.p])).map(r=>r.datatype);
        const totalObjects=Number((await db.query('SELECT count(*) AS n FROM triples WHERE p=?',[row.p]))[0].n);
        typedPredicates[iri] = { table, sqlType: type, datatypes, count: Number(row.count), totalObjects, complete:Number(row.count)===totalObjects };
      }
    }
    // One FTS schema for all fields; per-mode eligibility remains separate.
    await db.exec(`PRAGMA create_fts_index('search_documents','id','keyword','prefix','fuzzy',stemmer='none',stopwords='none');`);
    // Predicates whose objects are all xsd:string / rdf:langString literals: the compiler may ORDER BY their lexical form.
    const stringPredicates = (await db.query(`SELECT t.p FROM triples t JOIN term_meta m ON m.id=t.o GROUP BY t.p
      HAVING bool_and(m.datatype IN ('${XSD}string','http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'))`)).map(r => terms.get(r.p).value).sort();
    const counts = {};
    for (const table of ['terms','triples','search_documents',...specs.map(s => s[0])]) counts[table] = Number((await db.query(`SELECT count(*) AS n FROM ${table}`))[0].n);
    const metadata = { schemaVersion: 2, config: expanded, typedPredicates, stringPredicates, counts, duplicateTriples,
      inputSha256: createHash('sha256').update(bytes).digest('hex'),
      searchSemantics: { keyword: 'BM25 OR tokens; no stemming/stopwords', prefix: 'single normalized token prefix', fuzzy: 'single normalized token; Levenshtein distance <= 1' },
      nativeDuckdb: (await db.query('SELECT version() AS v'))[0].v };
    await db.connection.run('INSERT INTO metadata VALUES (?,?)', ['manifest', JSON.stringify(metadata)]);
    await db.exec('COMMIT; CHECKPOINT;'); committed = true;
    db.close();
    return { ...metadata, bytes: (await stat(output)).size, conversionMs: Math.round(performance.now()-started) };
  } catch (e) {
    if (!committed) await db.exec('ROLLBACK').catch(()=>{});
    db.close(); await unlink(output).catch(()=>{}); throw e;
  }
}
