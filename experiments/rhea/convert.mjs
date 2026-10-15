// usage: node experiments/rhea/convert.mjs rhea.nt out.duckdb [--layout lexical] [--term-index] [--block-size 65536] [--row-group-size 8192]
import { readFile } from 'node:fs/promises';
import { convert } from '../../src/convert.mjs';
const [input, output, ...flags] = process.argv.slice(2);
const config = JSON.parse(await readFile(new URL('./rhea.json', import.meta.url)));
for (const [flag, key] of [
  ['--layout', 'layout'],
  ['--block-size', 'blockSize'],
  ['--row-group-size', 'rowGroupSize'],
])
  if (flags.includes(flag))
    config[key] = isNaN(flags[flags.indexOf(flag) + 1])
      ? flags[flags.indexOf(flag) + 1]
      : Number(flags[flags.indexOf(flag) + 1]);
if (flags.includes('--term-index')) config.termIndex = true;
const t = Date.now();
const result = await convert({ input, output, config });
console.log(JSON.stringify({ ...result, seconds: (Date.now() - t) / 1000 }, null, 2));
