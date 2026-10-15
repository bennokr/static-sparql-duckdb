// usage: node experiments/rhea/convert.mjs rhea.nt out.duckdb [--layout lexical]
import { readFile } from 'node:fs/promises';
import { convert } from '../../src/convert.mjs';
const [input, output, ...flags] = process.argv.slice(2);
const config = JSON.parse(await readFile(new URL('./rhea.json', import.meta.url)));
if (flags.includes('--layout')) config.layout = flags[flags.indexOf('--layout') + 1];
const t = Date.now();
const result = await convert({ input, output, config });
console.log(JSON.stringify({ ...result, seconds: (Date.now() - t) / 1000 }, null, 2));
