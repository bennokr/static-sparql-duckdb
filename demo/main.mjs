import { StaticRdfEngine } from '../src/index.browser.mjs';

const WASM_DIST = './dist/';
const bundles = {
  eh: { mainModule: WASM_DIST + 'duckdb-eh.wasm', mainWorker: WASM_DIST + 'duckdb-browser-eh.worker.js' },
};

const $ = id => document.getElementById(id);
const text = (tag, content) => Object.assign(document.createElement(tag), { textContent: content });

function setRows(table, header, rows) {
  table.replaceChildren();
  const head = table.createTHead().insertRow();
  for (const name of header) head.appendChild(text('th', name));
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const cell of row) tr.appendChild(text('td', cell));
  }
}

const termText = term => (term ? term.value : '');

async function runBindings(engine, query) {
  const bindings = await (await engine.queryBindings(query)).toArray();
  const header = [...new Set(bindings.flatMap(b => [...b.keys()].map(v => v.value)))];
  return { header, rows: bindings.map(b => header.map(name => termText(b.get(name)))) };
}

async function runQuads(engine, query) {
  const quads = await (await engine.queryQuads(query)).toArray();
  return {
    header: ['subject', 'predicate', 'object'],
    rows: quads.map(q => [q.subject, q.predicate, q.object].map(termText)),
  };
}

const isGraphQuery = query => /^\s*(?:PREFIX[^\n]*\n|\s)*(DESCRIBE|CONSTRUCT)\b/i.test(query);

/** How the last query executed: DuckDB statements, and the subtrees Comunica had to evaluate itself. */
function describeExecution(container, source, from) {
  const calls = source.calls.slice(from.calls);
  const fallbacks = source.fallbacks.slice(from.fallbacks);
  container.replaceChildren(
    text('p', `${calls.length} DuckDB statement(s); ${fallbacks.length} subtree(s) evaluated by Comunica.`),
  );
  for (const { reason } of fallbacks) container.appendChild(text('p', `Comunica fallback: ${reason}`));
  for (const call of calls) {
    const details = document.createElement('details');
    details.appendChild(
      text('summary', `SQL (${call.rows ?? '?'} rows, ${Math.round(call.elapsedMs ?? 0)} ms)`),
    );
    details.appendChild(text('pre', call.sql));
    container.appendChild(details);
  }
}

async function execute(engine) {
  const query = $('query').value;
  const from = { calls: engine.source.calls.length, fallbacks: engine.source.fallbacks.length };
  const started = performance.now();
  $('status').textContent = 'Running…';
  try {
    const { header, rows } = await (isGraphQuery(query) ? runQuads : runBindings)(engine, query);
    setRows($('results'), header, rows);
    $('status').textContent = `${rows.length} rows in ${Math.round(performance.now() - started)} ms`;
  } catch (error) {
    $('results').replaceChildren();
    $('status').textContent = `Error: ${error.message}`;
  }
  describeExecution($('execution'), engine.source, from);
}

function fillQueryList(queries) {
  const select = $('query-select');
  for (const { label, title, query } of queries)
    select.appendChild(Object.assign(text('option', `${label}: ${title}`), { value: query }));
  const show = () => ($('query').value = select.value);
  select.addEventListener('change', show);
  show();
}

async function main() {
  const queries = await (await fetch('queries.json')).json();
  fillQueryList(queries);
  const engine = await StaticRdfEngine.create({ database: 'graph.duckdb', bundles });
  $('status').textContent = 'Ready.';
  $('run').disabled = false;
  $('run').addEventListener('click', () => execute(engine));
}

main().catch(error => {
  $('status').textContent = `Failed to start: ${error.message}`;
});
