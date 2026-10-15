// One DuckDB-Wasm database per worker thread, as a browser has one worker per engine: DuckDB-Wasm binds its runtime
// through a process-wide global, so two databases cannot share a thread.
import { parentPort, workerData } from 'node:worker_threads';
import { openWasm } from '../../src/wasm-node.mjs';
import { installXhrTestTransport } from '../../test/xhr-test-transport.mjs';

const transport = installXhrTestTransport();
let reported = 0;
const requestsSinceLastReply = () =>
  transport.requests.slice(reported, (reported = transport.requests.length));

const executor = await openWasm({
  url: workerData.url,
  browserRuntime: true,
  name: workerData.name,
  extensionRepository: workerData.extensionRepository,
});
parentPort.postMessage({ ready: true, requests: requestsSinceLastReply() });
parentPort.on('message', async ({ id, sql, params, table }) => {
  try {
    const result = table
      ? await executor.queryTable(sql, params)
      : { rows: await executor.query(sql, params) };
    parentPort.postMessage({ id, ...result, requests: requestsSinceLastReply() });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error.message), requests: requestsSinceLastReply() });
  }
});
