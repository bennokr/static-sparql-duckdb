import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { convert } from '../src/convert.mjs';
const input = process.argv[2] ?? 'fixtures/bsbm-32.nt';
const output = process.argv[3] ?? 'build/graph.duckdb';
const result = await convert({ input, output, config: JSON.parse(await readFile('config/bsbm.json')) });
await mkdir('results', { recursive: true });
await writeFile(
  output.includes('bsbm-100') ? 'results/conversion-100.json' : 'results/conversion.json',
  JSON.stringify(result, null, 2) + '\n',
);
console.log(JSON.stringify(result, null, 2));
