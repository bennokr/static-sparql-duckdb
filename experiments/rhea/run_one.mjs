// usage: node run_one.mjs DB.duckdb QUERY_FILE OUT_JSON
import { readFile, writeFile } from 'node:fs/promises';
import { StaticRdfEngine } from '../../src/index.node.mjs';
const [database, file, outFile] = process.argv.slice(2);
const engine = await StaticRdfEngine.create({ database });
const canon = t =>
  t === null || t === undefined
    ? null
    : t.termType === 'NamedNode'
      ? ['I', t.value]
      : t.termType === 'BlankNode'
        ? ['B', '_']
        : [
            'L',
            t.value,
            t.datatype?.value === 'http://www.w3.org/2001/XMLSchema#string' || t.language
              ? ''
              : (t.datatype?.value ?? ''),
            t.language ?? '',
          ];
const started = Date.now();
let rec;
try {
  const stream = await engine.queryBindings(await readFile(file, 'utf8'));
  const bindings = await stream.toArray();
  const vars = [...new Set(bindings.flatMap(b => [...b.keys()].map(k => k.value)))]; // unbound-only columns are not visible
  const rows = bindings.map(b => vars.map(v => canon(b.get(v))));
  rec = { status: 'ok', vars, rows };
} catch (e) {
  rec = { status: 'error', info: String(e.message).slice(0, 300) };
}
rec.ms = Date.now() - started;
rec.sqlStatements = engine.source.calls.length;
rec.fallbacks = engine.source.fallbacks.length;
await writeFile(outFile, JSON.stringify(rec));
process.exit(0);
