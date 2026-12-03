// The files a page needs to query a Pocket Knowledge release in the browser: the bundle and the DuckDB-Wasm files (build-claims.mjs),
// the release's Parquet tables (read by range requests), the typed predicates found once, and the manifest `claims.json` that tells
// `openClaims` where they are.   node scripts/claims-site.mjs KB_TREE OUT_DIR
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { openNative } from '../src/native.mjs';
import { typedValues } from '../src/claims-layout.mjs';

const [tree, out] = process.argv.slice(2);
if (!tree || !out) throw new Error('Usage: node scripts/claims-site.mjs KB_TREE OUT_DIR');
await mkdir(`${out}/kb`, { recursive: true });
await copyFile('build/claims/claims.js', `${out}/claims.js`);
await cp('build/claims/duckdb', `${out}/duckdb`, { recursive: true });
const manifest = { claim: [], annotation: [], term: 'kb/term.parquet' };
for (const folder of ['stated', 'links', 'inferred', 'mined']) {
  for (const table of ['claim', 'annotation']) {
    if (!existsSync(`${tree}/${folder}/${table}.parquet`)) continue;
    await copyFile(`${tree}/${folder}/${table}.parquet`, `${out}/kb/${table}-${folder}.parquet`);
    manifest[table].push(`kb/${table}-${folder}.parquet`);
  }
}
await copyFile(`${tree}/shared/term.parquet`, `${out}/kb/term.parquet`);
if (existsSync(`${tree}/lexical/en/text.parquet`)) { await copyFile(`${tree}/lexical/en/text.parquet`, `${out}/kb/text-en.parquet`); manifest.text = 'kb/text-en.parquet'; }
const db = await openNative(':memory:'), glob = table => `read_parquet('${tree}/*/${table}.parquet')`;
await db.exec(`CREATE VIEW term AS SELECT * FROM read_parquet('${tree}/shared/term.parquet'); CREATE VIEW claim AS SELECT * FROM ${glob('claim')}; CREATE VIEW annotation AS SELECT * FROM ${glob('annotation')};`);
await writeFile(`${out}/kb/typed.json`, JSON.stringify(await typedValues(db, { claim: 'claim', annotation: 'annotation', term: 'term' })));
manifest.typed = 'kb/typed.json';
db.close();
await writeFile(`${out}/claims.json`, JSON.stringify(manifest, null, 1));
console.log(`wrote ${out}: ${Object.values(manifest).flat().length} files`);
