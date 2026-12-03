// Builds the browser bundle of the claims engine for a page (the data-catalog playground): build/claims/claims.js (an ES module that exports
// openClaims) and the DuckDB-Wasm files in build/claims/duckdb/.
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

const OUT = 'build/claims', WASM = 'node_modules/@duckdb/duckdb-wasm/dist';
await mkdir(`${OUT}/duckdb`, { recursive: true });
await build({ entryPoints: ['browser/claims.mjs'], bundle: true, platform: 'browser', format: 'esm', minify: true, outfile: `${OUT}/claims.js`, logLevel: 'warning' });
for (const file of ['duckdb-mvp.wasm', 'duckdb-eh.wasm', 'duckdb-browser-mvp.worker.js', 'duckdb-browser-eh.worker.js']) await copyFile(`${WASM}/${file}`, `${OUT}/duckdb/${file}`);
console.log(`built ${OUT}/claims.js`);
