// Writes the projection of a Pocket Knowledge release's claim tables as a DuckDB file (a cache, built once per release):
//   node scripts/claims-project.mjs KB_TREE OUT.duckdb
// Open it with StaticRdfEngine.create({ database, backend: 'native' | 'wasm', engineOptions: { termId: claimsTermId } }).
import { unlink, stat } from 'node:fs/promises';
import { openNative } from '../src/native.mjs';
import { writeClaimsDatabase } from '../src/claims-layout.mjs';

const [tree, out] = process.argv.slice(2);
if (!tree || !out) throw new Error('Usage: node scripts/claims-project.mjs KB_TREE OUT.duckdb');
await unlink(out).catch(() => {});
const db = await openNative(':memory:'), started = performance.now();
await db.exec(`CREATE VIEW term AS SELECT * FROM read_parquet('${tree}/shared/term.parquet');
  CREATE VIEW claim AS SELECT * FROM read_parquet('${tree}/*/claim.parquet');
  CREATE VIEW annotation AS SELECT * FROM read_parquet('${tree}/*/annotation.parquet');`);
await writeClaimsDatabase(db, out);
db.close();
console.log(`wrote ${out}: ${((await stat(out)).size / 1e6).toFixed(1)} MB in ${Math.round(performance.now() - started)} ms`);
