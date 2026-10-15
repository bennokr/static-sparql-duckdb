// usage: node experiments/rhea/run_queries.mjs EXAMPLES_DIR DB.duckdb OUT.json [only,nums]
// Runs each non-federated sparql-examples SELECT query in its own process (hard timeout); comparison with the
// oracle happens in compare_static.py.
import { readdir, readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const [dir, database, out, only] = process.argv.slice(2);
const timeout = Number(process.env.Q_TIMEOUT ?? 60) * 1000;
const tmp = await mkdtemp(`${tmpdir()}/rq-`);
const here = new URL(process.env.RUNNER ?? './run_one.mjs', import.meta.url).pathname;
const results = [];
for (const f of (await readdir(dir)).filter(f => f.endsWith('.ttl')).sort()) {
  const m = (await readFile(`${dir}/${f}`, 'utf8')).match(/sh:(select|ask|construct)\s+"""([\s\S]*?)"""/);
  const name = f.slice(0, -4);
  const num = name.split('_')[0];
  if (!m || m[1] !== 'select' || /\bSERVICE\b/i.test(m[2])) continue;
  if (only && !only.split(',').includes(num)) continue;
  const qf = `${tmp}/${num}.rq`;
  await writeFile(qf, m[2]);
  const of = `${tmp}/${num}.json`;
  const r = spawnSync('node', ['--max-old-space-size=4000', here, database, qf, of], {
    timeout,
    encoding: 'utf8',
  });
  let rec;
  if (r.error?.code === 'ETIMEDOUT') rec = { status: 'timeout' };
  else {
    try {
      rec = JSON.parse(await readFile(of, 'utf8'));
    } catch {
      rec = { status: 'crash', info: (r.stderr || '').slice(-200) };
    }
  }
  rec.query = name;
  results.push(rec);
  console.log(
    num,
    rec.status,
    rec.rows?.length ?? '',
    rec.ms ?? '',
    'sql',
    rec.sqlStatements ?? '',
    'fb',
    rec.fallbacks ?? '',
    (rec.info ?? '').slice(0, 80),
  );
}
await writeFile(out, JSON.stringify(results));
