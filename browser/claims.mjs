import * as duckdb from '@duckdb/duckdb-wasm';
import { Parser } from '@traqula/parser-sparql-1-2';
import { claimsViewsEngine } from '../src/claims-layout.mjs';

const parser = new Parser();

/** `null` when the text is a SPARQL 1.2 query or update, else the parser's complaint (what it expected, the first lines of it). */
export function checkSparql(sparql) {
  try { parser.parse(sparql); return null; } catch (error) { return String(error.message).split('\n').map(s => s.trim()).filter(Boolean).slice(0, 2).join(': ').slice(0, 300); }
}

/**
 * SPARQL 1.2 in the browser over the claim tables of a Pocket Knowledge release, read by range requests as Parquet:
 *   const claims = await openClaims({ base, claim: [...], annotation: [...], term, text, typed, wasm });
 *   const result = await claims.comunica.query(sparql, claims.context);   // a Comunica result, as the playground reads it
 * `checkSparql(text)` is a SPARQL 1.2 syntax check for an editor: null, or a message.
 * The urls are relative to `base`; `wasm` is the url of the folder with the DuckDB-Wasm files (duckdb-eh.wasm, duckdb-browser-eh.worker.js, ...).
 */
export async function openClaims({ base, claim, annotation, term, text, typed, wasm = 'duckdb/' }) {
  const at = url => new URL(url, base).href, folder = new URL(wasm, base).href;
  const bundle = await duckdb.selectBundle({
    mvp: { mainModule: folder + 'duckdb-mvp.wasm', mainWorker: folder + 'duckdb-browser-mvp.worker.js' },
    eh: { mainModule: folder + 'duckdb-eh.wasm', mainWorker: folder + 'duckdb-browser-eh.worker.js' },
  });
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(bundle.mainWorker));
  await db.instantiate(bundle.mainModule);
  // The files are read whole, once (15 MB for the general release): range reads without a block cache fetch the same pages again for every
  // query (1.2 GB for five). The block cache of the graph demo (wasm-worker.mjs) is the way to ranges, if a release grows.
  const files = { claim: [].concat(claim), annotation: [].concat(annotation), term: [].concat(term), text: text ? [].concat(text) : [] };
  for (const [table, urls] of Object.entries(files))
    for (const [i, url] of urls.entries()) await db.registerFileURL(`${table}${i}.parquet`, at(url), duckdb.DuckDBDataProtocol.HTTP, false);
  const connection = await db.connect();
  const executor = {
    async query(sql, params = []) {
      if (!params.length) return (await connection.query(sql)).toArray().map(r => r.toJSON());
      const statement = await connection.prepare(sql);
      try { return (await statement.query(...params)).toArray().map(r => r.toJSON()); } finally { await statement.close(); }
    },
    async exec(sql) { await connection.query(sql); },
    async close() { await connection.close(); await db.terminate(); },
  };
  const list = (table, urls) => `read_parquet([${urls.map((_, i) => `'${table}${i}.parquet'`).join(',')}], union_by_name = true)`;
  await executor.exec(`CREATE VIEW claim AS SELECT * FROM ${list('claim', files.claim)};
    CREATE VIEW annotation AS SELECT * FROM ${list('annotation', files.annotation)};
    CREATE VIEW term AS SELECT * FROM ${list('term', files.term)};
    ${files.text.length ? `CREATE VIEW text AS SELECT * FROM ${list('text', files.text)};` : ''}`);
  const known = typed ? await (await fetch(at(typed))).json() : undefined;
  return claimsViewsEngine(executor, { claim: 'claim', annotation: 'annotation', term: 'term', text: files.text.length ? 'text' : null }, { typed: known });
}
