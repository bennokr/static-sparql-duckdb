import { StaticRdfEngine } from '../src/index.browser.mjs';
import { encodeTerm } from '../src/terms.mjs';
const bundles = {
  mvp: { mainModule: '/dist/duckdb-mvp.wasm', mainWorker: '/dist/duckdb-browser-mvp.worker.js' },
  eh: { mainModule: '/dist/duckdb-eh.wasm', mainWorker: '/dist/duckdb-browser-eh.worker.js' },
};
window.runWorkloads = async function (database, workloads, cache) {
  const engine = await StaticRdfEngine.create({ database, bundles, cache });
  try {
    const results = [];
    for (const workload of workloads) {
      const before = engine.source.calls.length;
      const rows = await (await engine.queryBindings(workload.query)).toArray();
      const bag = rows
        .map(b =>
          JSON.stringify(
            [...b]
              .map(([v, t]) => [v.value, v.value === 'score' ? Number(t.value).toFixed(10) : encodeTerm(t)])
              .sort((a, b) => a[0].localeCompare(b[0])),
          ),
        )
        .sort();
      results.push({
        name: workload.name,
        rows: rows.length,
        bag,
        sqlCalls: engine.source.calls.length - before,
      });
    }
    return { results };
  } finally {
    await engine.close();
  }
};
