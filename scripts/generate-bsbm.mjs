import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
const run = promisify(execFile);
const directory = resolve('build/generator');
await mkdir(directory, { recursive: true });
const zip = resolve('build/bsbmtools-v0.2.zip');
if (!existsSync(zip))
  await run('curl', [
    '-LsS',
    '--fail',
    '-o',
    zip,
    'https://downloads.sourceforge.net/project/bsbmtools/bsbmtools/bsbmtools-0.2/bsbmtools-v0.2.zip',
  ]);
await run('python3', ['-m', 'zipfile', '-e', zip, directory]);
const generator = resolve(directory, 'bsbmtools-0.2');
const products = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [32, 100];
await mkdir('fixtures', { recursive: true });
const manifest = [];
for (const n of products) {
  if (!Number.isInteger(n) || n <= 0) throw new Error('Product count must be positive');
  const output = resolve(`fixtures/bsbm-${n}`);
  const result = await run(
    process.env.BSBM_JAVA ?? 'java',
    [
      '-cp',
      resolve(generator, 'lib/*'),
      'benchmark.generator.Generator',
      '-pc',
      String(n),
      '-s',
      'nt',
      '-fn',
      output,
      '-dir',
      resolve(directory, `parameters-${n}`),
    ],
    { cwd: generator, maxBuffer: 8 * 1024 * 1024 },
  );
  console.log(result.stdout);
  const bytes = await readFile(output + '.nt');
  manifest.push({
    products: n,
    file: `bsbm-${n}.nt`,
    triples: bytes
      .toString()
      .split('\n')
      .filter(l => l.trim()).length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    generator: 'bsbmtools-v0.2',
    seed: 53223436,
    timezone: process.env.TZ ?? 'runtime default (set TZ=UTC for repeatability)',
  });
}
await writeFile('fixtures/generation.json', JSON.stringify(manifest, null, 2) + '\n');
