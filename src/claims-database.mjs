import { openNative } from './native.mjs';
import { projectClaims, INDEXES, TERMS_VIEW } from './claims-layout.mjs';

// Node only: the materialized projection as a DuckDB file.
/**
 * The projection as a DuckDB file (a cache, built once per release): the tables of `projectClaims` and the same `terms` view, for
 * `StaticRdfEngine.create({ database, backend, engineOptions: { termId: claimsTermId } })`, natively or in DuckDB-Wasm (range reads on
 * the file in a browser). `executor` is the connection holding the claim tables; it runs the projection in its own database.
 */
export async function writeClaimsDatabase(executor, path, tables, options) {
  await projectClaims(executor, tables, options);
  await executor.exec(`ATTACH '${path.replaceAll("'", "''")}' AS out`);
  for (const table of ['triples', 'triple_terms', 'term_dict', 'reifier', 'metadata']) await executor.exec(`CREATE TABLE out.${table} AS SELECT * FROM ${table}`);
  await executor.exec('DETACH out');
  const file = await openNative(path);
  await file.exec(`${INDEXES} ${TERMS_VIEW}; CHECKPOINT;`);
  file.close();
}

