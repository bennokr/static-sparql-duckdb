// Writes the projection of a Pocket Knowledge release's claim tables as a DuckDB file (a cache, built once per release):
//   node scripts/claims-project.mjs KB_TREE OUT.duckdb
// Open it with StaticRdfEngine.create({ database, backend: 'native' | 'wasm', engineOptions: { termId: claimsTermId } }).
import { unlink, stat, writeFile } from 'node:fs/promises';
import { openNative } from '../src/native.mjs';
import { typedValues } from '../src/claims-layout.mjs';
import { writeClaimsDatabase } from '../src/claims-database.mjs';

const [tree, out] = process.argv.slice(2);
if (!tree || !out) throw new Error('Usage: node scripts/claims-project.mjs KB_TREE OUT.duckdb');
await unlink(out).catch(() => {});
const db = await openNative(':memory:'), started = performance.now();
await db.exec(`CREATE VIEW term AS SELECT * FROM read_parquet('${tree}/shared/term.parquet');
  CREATE VIEW claim AS SELECT * FROM read_parquet('${tree}/*/claim.parquet');
  CREATE VIEW annotation AS SELECT * FROM read_parquet('${tree}/*/annotation.parquet');`);
await writeClaimsDatabase(db, out);
// The typed predicates of the release, for `claimsViewsEngine(executor, tables, { typed })`: a pass over the data that an open can skip.
const views = await openNative(':memory:');
await views.exec(`CREATE VIEW term AS SELECT * FROM read_parquet('${tree}/shared/term.parquet');
  CREATE VIEW claim AS SELECT * FROM read_parquet('${tree}/*/claim.parquet'); CREATE VIEW annotation AS SELECT * FROM read_parquet('${tree}/*/annotation.parquet');`);
await writeFile(out.replace(/\.duckdb$/, '') + '-typed.json', JSON.stringify(await typedValues(views, { claim: 'claim', annotation: 'annotation', term: 'term' })));
views.close();
db.close();
console.log(`wrote ${out}: ${((await stat(out)).size / 1e6).toFixed(1)} MB in ${Math.round(performance.now() - started)} ms`);
