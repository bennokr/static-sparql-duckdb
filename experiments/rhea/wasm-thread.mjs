import { Worker } from 'node:worker_threads';

/**
 * A static database read over HTTP range requests by DuckDB-Wasm in a worker thread. `log` collects the range
 * requests the worker made (url, range, status, bytes), including those of opening the file.
 */
export async function openWasmThread(url, name, extensionRepository) {
  const worker = new Worker(new URL('./wasm-thread-worker.mjs', import.meta.url), {
    workerData: { url, name, extensionRepository },
  });
  const log = [];
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.on('message', message => {
      log.push(...(message.requests ?? []));
      if (message.ready) return resolve();
      const { resolve: done, reject: fail } = pending.get(message.id);
      pending.delete(message.id);
      return message.error ? fail(new Error(message.error)) : done(message.rows);
    });
  });
  await ready;
  return {
    log,
    query: (sql, params = []) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, sql, params });
      }),
    close: () => worker.terminate(),
  };
}
