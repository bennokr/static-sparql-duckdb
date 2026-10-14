// usage: node run_one.mjs DB.duckdb QUERY_FILE OUT_JSON
import { readFile, writeFile } from 'node:fs/promises';
import { StaticRdfEngine } from '../../src/index.node.mjs';
const [database, file, outFile] = process.argv.slice(2);
// the engine's own deadline fires before the harness kills the process
const engine = await StaticRdfEngine.create({
  database,
  timeoutMs: Number(process.env.Q_TIMEOUT ?? 60) * 1000 - 5000,
});
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const literalDatatype = t =>
  t.datatype?.value === XSD_STRING || t.language ? '' : (t.datatype?.value ?? '');
const canon = t => {
  if (t === null || t === undefined) return null;
  if (t.termType === 'NamedNode') return ['I', t.value];
  if (t.termType === 'BlankNode') return ['B', '_'];
  return ['L', t.value, literalDatatype(t), t.language ?? ''];
};
const started = Date.now();
let rec;
try {
  const stream = await engine.queryBindings(await readFile(file, 'utf8'));
  const bindings = await stream.toArray();
  const vars = [...new Set(bindings.flatMap(b => [...b.keys()].map(k => k.value)))]; // unbound-only columns are not visible
  const rows = bindings.map(b => vars.map(v => canon(b.get(v))));
  rec = { status: 'ok', vars, rows };
} catch (e) {
  rec = {
    status: e.name === 'QueryTimeoutError' ? 'timeout' : 'error',
    info: String(e.message).slice(0, 300),
  };
}
rec.ms = Date.now() - started;
rec.sqlStatements = engine.source.calls.length;
rec.fallbacks = engine.source.fallbacks.length;
await writeFile(outFile, JSON.stringify(rec));
process.exit(0);
