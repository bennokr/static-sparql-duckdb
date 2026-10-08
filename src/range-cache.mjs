// Block cache + request coalescing for DuckDB-Wasm's synchronous HTTP range reads.
//
// DuckDB-Wasm performs database reads with synchronous XMLHttpRequest inside its worker and (with direct I/O)
// keeps no cache of its own, so overlapping reads are fetched repeatedly. installRangeCache() wraps
// scope.XMLHttpRequest so that, per URL:
//   - the file size/validators are learned once (HEAD requests are answered locally),
//   - data is cached in fixed-size blocks (LRU, bounded by maxBytes),
//   - the missing blocks of one read are merged into as few ranged GETs as possible (each run of adjacent
//     missing blocks becomes a single request; blocks already cached are never refetched).
// Anything that is not a synchronous GET/HEAD, or a server without 206 support, passes through untouched.
//
// BlockCache and CachingXhr are printed with toString() into a Blob worker that runs before DuckDB-Wasm's own
// worker script (see wasm-worker.mjs). They must not refer to module scope or to each other by name, because
// bundlers rename (and may rewrite) declarations: they reach each other through `this` and arguments only.

/** Per-URL block store with LRU eviction bounded by maxBytes across all files. */
class BlockCache {
  constructor(RealXhr, { blockSize = 65536, maxBytes = 256 * 1024 * 1024 } = {}) {
    this.Real = RealXhr;
    this.blockSize = blockSize;
    this.maxBytes = maxBytes;
    this.files = new Map();
    this.cachedBytes = 0;
    this.stats = {
      reads: 0,
      blockHits: 0,
      blockMisses: 0,
      networkRequests: 0,
      networkBytes: 0,
      passthrough: 0,
    };
  }

  /** Replaces scope.XMLHttpRequest with a caching implementation; returns {stats, restore()}. */
  static install(scope, options, CachingXhr) {
    const Real = scope.XMLHttpRequest;
    const cache = new this(Real, options);
    scope.XMLHttpRequest = CachingXhr.withCache(cache);
    scope.__rangeCacheStats = cache.stats;
    return {
      stats: cache.stats,
      restore() {
        scope.XMLHttpRequest = Real;
      },
    };
  }

  /** Groups sorted block indexes into [first, last] runs of adjacent blocks. */
  adjacentRuns(indexes) {
    const runs = [];
    for (const i of indexes) {
      const run = runs.at(-1);
      if (run && i === run[1] + 1) run[1] = i;
      else runs.push([i, i]);
    }
    return runs;
  }

  fetchRange(url, headers, start, end) {
    const xhr = new this.Real();
    xhr.open('GET', url, false);
    xhr.responseType = 'arraybuffer';
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Range', `bytes=${start}-${end}`);
    xhr.send(null);
    this.stats.networkRequests++;
    if (xhr.status === 206) this.stats.networkBytes += xhr.response.byteLength;
    return xhr;
  }

  /** Learns a file's size and validators from its first block; `ok` is false if ranges are unsupported. */
  file(url, headers) {
    if (this.files.has(url)) return this.files.get(url);
    const file = { size: NaN, blocks: new Map(), ok: true, info: {} };
    this.files.set(url, file);
    const xhr = this.fetchRange(url, headers, 0, this.blockSize - 1);
    const total = /\/(\d+)\s*$/.exec(xhr.getResponseHeader('Content-Range') ?? '');
    if (xhr.status !== 206 || !total) {
      file.ok = false;
      return file;
    }
    file.size = Number(total[1]);
    for (const name of ['ETag', 'Last-Modified', 'Content-Type']) {
      const value = xhr.getResponseHeader(name);
      if (value !== null) file.info[name] = value;
    }
    this.store(file, 0, new Uint8Array(xhr.response));
    return file;
  }

  store(file, index, bytes) {
    if (file.blocks.has(index)) return;
    file.blocks.set(index, bytes);
    this.cachedBytes += bytes.byteLength;
    while (this.cachedBytes > this.maxBytes) this.evictOldest();
  }

  evictOldest() {
    for (const file of this.files.values()) {
      const [oldest] = file.blocks.keys();
      if (oldest === undefined) continue;
      this.cachedBytes -= file.blocks.get(oldest).byteLength;
      file.blocks.delete(oldest);
      return;
    }
  }

  /** Marks cached blocks as recently used and returns the indexes that are not cached. */
  touch(file, first, last) {
    const missing = [];
    for (let i = first; i <= last; i++) {
      const block = file.blocks.get(i);
      if (block) {
        file.blocks.delete(i);
        file.blocks.set(i, block);
        this.stats.blockHits++;
      } else {
        missing.push(i);
        this.stats.blockMisses++;
      }
    }
    return missing;
  }

  /** One ranged GET per run of adjacent missing blocks. */
  fetchMissing(url, headers, file, missing) {
    for (const [a, b] of this.adjacentRuns(missing)) {
      const from = a * this.blockSize;
      const to = Math.min((b + 1) * this.blockSize, file.size) - 1;
      const xhr = this.fetchRange(url, headers, from, to);
      if (xhr.status !== 206 || xhr.response.byteLength !== to - from + 1) {
        throw new Error(`Range read failed (${xhr.status}) for ${url} bytes=${from}-${to}`);
      }
      const data = new Uint8Array(xhr.response);
      for (let i = a; i <= b; i++) {
        const offset = (i - a) * this.blockSize;
        this.store(file, i, data.subarray(offset, Math.min(offset + this.blockSize, data.byteLength)));
      }
    }
  }

  read({ url, headers, file }, start, end) {
    this.stats.reads++;
    const first = Math.floor(start / this.blockSize);
    const last = Math.floor(end / this.blockSize);
    this.fetchMissing(url, headers, file, this.touch(file, first, last));
    const out = new Uint8Array(end - start + 1);
    for (let i = first; i <= last; i++) {
      const block = file.blocks.get(i);
      const base = i * this.blockSize;
      const lo = Math.max(start, base);
      const hi = Math.min(end, base + block.byteLength - 1);
      out.set(block.subarray(lo - base, hi - base + 1), lo - start);
    }
    return out;
  }
}

/** XMLHttpRequest replacement: serves ranged GET/HEAD from `CachingXhr.cache`, passes the rest through. */
class CachingXhr {
  static FORWARDED_EVENTS = ['onload', 'onerror', 'onprogress', 'onreadystatechange', 'ontimeout', 'onabort'];

  /** A subclass bound to `cache`. */
  static withCache(cache) {
    return class extends this {
      static cache = cache;
    };
  }

  constructor() {
    this._headers = {};
    this._real = null;
    this.responseType = '';
    this.readyState = 0;
  }

  open(method, url, async = true, ...rest) {
    Object.assign(this, { _method: method, _url: String(url), _async: async, _rest: rest, readyState: 1 });
  }

  setRequestHeader(name, value) {
    this._headers[name] = value;
  }

  overrideMimeType() {}

  _passthrough(body) {
    this.constructor.cache.stats.passthrough++;
    const xhr = new this.constructor.cache.Real();
    xhr.open(this._method, this._url, this._async, ...this._rest);
    xhr.responseType = this.responseType;
    for (const [k, v] of Object.entries(this._headers)) xhr.setRequestHeader(k, v);
    this._real = xhr;
    for (const event of this.constructor.FORWARDED_EVENTS)
      if (this[event]) xhr[event] = (...args) => this[event](...args);
    xhr.send(body);
  }

  /** The cacheable request {file, spec, headers}, or null if it must pass through. */
  _plan(body) {
    const cacheable = !this._async && (this._method === 'GET' || this._method === 'HEAD') && body === null;
    if (!cacheable) return null;
    const { Range, range, ...headers } = this._headers;
    const spec = /^bytes=(\d+)-(\d*)$/.exec(Range ?? range ?? '');
    if (this._method === 'GET' && !spec) return null;
    const file = this.constructor.cache.file(this._url, headers);
    return file.ok ? { file, spec, headers } : null;
  }

  send(body = null) {
    const plan = this._plan(body);
    if (!plan) return this._passthrough(body);
    const { file, spec } = plan;
    const start = spec ? Number(spec[1]) : 0;
    const end = Math.min(spec?.[2] ? Number(spec[2]) : file.size - 1, file.size - 1);
    if (start >= file.size || end < start) this._respondUnsatisfiable(file);
    else this._respond(plan, start, end);
    this.readyState = 4;
  }

  _respondUnsatisfiable(file) {
    this._setResponse(
      416,
      'Range Not Satisfiable',
      { 'Content-Range': `bytes */${file.size}` },
      new ArrayBuffer(0),
    );
  }

  _respond({ file, spec, headers }, start, end) {
    const length = end - start + 1;
    const responseHeaders = { ...file.info, 'Accept-Ranges': 'bytes', 'Content-Length': String(length) };
    if (spec) responseHeaders['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
    const body =
      this._method === 'GET'
        ? this.constructor.cache.read({ url: this._url, headers, file }, start, end).buffer
        : new ArrayBuffer(0);
    this._setResponse(spec ? 206 : 200, spec ? 'Partial Content' : 'OK', responseHeaders, body);
  }

  _setResponse(status, statusText, headers, body) {
    Object.assign(this, {
      _status: status,
      _statusText: statusText,
      _hdr: headers,
      _response: body,
      _responseText: '',
    });
    this._hdrLower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  }

  getResponseHeader(name) {
    return this._real ? this._real.getResponseHeader(name) : (this._hdrLower?.[name.toLowerCase()] ?? null);
  }

  getAllResponseHeaders() {
    if (this._real) return this._real.getAllResponseHeaders();
    return Object.entries(this._hdr ?? {})
      .map(([k, v]) => `${k.toLowerCase()}: ${v}\r\n`)
      .join('');
  }

  abort() {
    this._real?.abort();
  }

  get status() {
    return this._real ? this._real.status : this._status;
  }

  get statusText() {
    return this._real ? this._real.statusText : this._statusText;
  }

  get response() {
    return this._real ? this._real.response : this._response;
  }

  get responseText() {
    return this._real ? this._real.responseText : this._responseText;
  }

  get responseURL() {
    return this._real ? this._real.responseURL : this._url;
  }
}

/** Installs the block cache over `scope.XMLHttpRequest`; returns {stats, restore()}. */
export function installRangeCache(scope, options = {}) {
  return BlockCache.install(scope, options, CachingXhr);
}

/** Worker script source: the cache classes, installed in `self`, then DuckDB-Wasm's own worker script. */
export function rangeCacheWorkerSource(workerUrl, options = {}) {
  return [
    `const BlockCache = (${BlockCache});`,
    `const CachingXhr = (${CachingXhr});`,
    `BlockCache.install(self, ${JSON.stringify(options)}, CachingXhr);`,
    `importScripts(${JSON.stringify(workerUrl)});`,
  ].join('\n');
}
