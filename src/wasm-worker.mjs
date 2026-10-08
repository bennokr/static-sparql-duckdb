import { installRangeCache } from './range-cache.mjs';
// Creates a DuckDB-Wasm worker whose HTTP range reads go through the block cache (src/range-cache.mjs).
// The cache is installed in a Blob worker that then importScripts() the real DuckDB-Wasm worker script.
export function createCachedWorker(workerUrl, cache = {}) {
  const absolute = new URL(workerUrl, globalThis.location?.href).href;
  const source = `(${installRangeCache.toString()})(self, ${JSON.stringify(cache)});\nimportScripts(${JSON.stringify(absolute)});`;
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return worker;
}
