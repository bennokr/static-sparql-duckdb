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
// This function must stay self-contained (no references to module scope): browser code serializes it with
// toString() into a Blob worker that runs before DuckDB-Wasm's own worker script (see wasm-worker.mjs).
export function installRangeCache(scope, options = {}) {
  const blockSize = options.blockSize ?? 65536;
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const Real = scope.XMLHttpRequest;
  const files = new Map();
  const stats = { reads: 0, blockHits: 0, blockMisses: 0, networkRequests: 0, networkBytes: 0, passthrough: 0 };
  let cachedBytes = 0;

  const fetchRange = (url, headers, start, end) => {
    const xhr = new Real();
    xhr.open('GET', url, false);
    xhr.responseType = 'arraybuffer';
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Range', `bytes=${start}-${end}`);
    xhr.send(null);
    stats.networkRequests++;
    if (xhr.status === 206) stats.networkBytes += xhr.response.byteLength;
    return xhr;
  };
  const parseTotal = xhr => {
    const m = /\/(\d+)\s*$/.exec(xhr.getResponseHeader('Content-Range') ?? '');
    return m ? Number(m[1]) : NaN;
  };
  const metaFor = (url, headers) => {
    let file = files.get(url);
    if (file) return file;
    file = { size: NaN, blocks: new Map(), ok: true, info: {} };
    files.set(url, file);
    const xhr = fetchRange(url, headers, 0, blockSize - 1);
    const size = parseTotal(xhr);
    if (xhr.status !== 206 || !Number.isFinite(size)) { file.ok = false; return file; }
    file.size = size;
    for (const h of ['ETag', 'Last-Modified', 'Content-Type'])
      if (xhr.getResponseHeader(h) != null) file.info[h] = xhr.getResponseHeader(h);
    store(file, 0, new Uint8Array(xhr.response));
    return file;
  };
  const store = (file, index, bytes) => {
    if (file.blocks.has(index)) return;
    file.blocks.set(index, bytes);
    cachedBytes += bytes.byteLength;
    while (cachedBytes > maxBytes) {
      for (const f of files.values()) {
        const oldest = f.blocks.keys().next();
        if (!oldest.done) { cachedBytes -= f.blocks.get(oldest.value).byteLength; f.blocks.delete(oldest.value); break; }
      }
    }
  };
  const read = (url, headers, file, start, end) => {
    stats.reads++;
    const first = Math.floor(start / blockSize), last = Math.floor(end / blockSize);
    const missing = [];
    for (let i = first; i <= last; i++) {
      if (file.blocks.has(i)) { const b = file.blocks.get(i); file.blocks.delete(i); file.blocks.set(i, b); stats.blockHits++; }
      else { missing.push(i); stats.blockMisses++; }
    }
    // Group adjacent missing blocks into runs: one request each.
    const runs = [];
    for (const i of missing) {
      const run = runs.at(-1);
      if (run && i === run[1] + 1) run[1] = i; else runs.push([i, i]);
    }
    for (const [a, b] of runs) {
      const from = a * blockSize, to = Math.min((b + 1) * blockSize, file.size) - 1;
      const xhr = fetchRange(url, headers, from, to);
      if (xhr.status !== 206 || xhr.response.byteLength !== to - from + 1) throw new Error(`Range read failed (${xhr.status}) for ${url} bytes=${from}-${to}`);
      const data = new Uint8Array(xhr.response);
      for (let i = a; i <= b; i++) store(file, i, data.subarray((i - a) * blockSize, Math.min((i - a + 1) * blockSize, data.byteLength)));
    }
    const out = new Uint8Array(end - start + 1);
    for (let i = first; i <= last; i++) {
      const block = file.blocks.get(i), base = i * blockSize;
      const lo = Math.max(start, base), hi = Math.min(end, base + block.byteLength - 1);
      out.set(block.subarray(lo - base, hi - base + 1), lo - start);
    }
    return out;
  };

  class CachingXHR {
    constructor() { this._headers = {}; this._real = null; this.responseType = ''; this.readyState = 0; }
    open(method, url, async = true, ...rest) {
      this._method = method; this._url = String(url); this._async = async; this._rest = rest;
      this.readyState = 1;
    }
    setRequestHeader(k, v) { this._headers[k] = v; }
    overrideMimeType() {}
    _passthrough(body) {
      stats.passthrough++;
      const xhr = new Real();
      xhr.open(this._method, this._url, this._async, ...this._rest);
      xhr.responseType = this.responseType;
      for (const [k, v] of Object.entries(this._headers)) xhr.setRequestHeader(k, v);
      this._real = xhr;
      for (const ev of ['onload', 'onerror', 'onprogress', 'onreadystatechange', 'ontimeout', 'onabort'])
        if (this[ev]) xhr[ev] = (...a) => this[ev](...a);
      xhr.send(body);
    }
    send(body = null) {
      const cacheable = !this._async && (this._method === 'GET' || this._method === 'HEAD') && body == null;
      if (!cacheable) return this._passthrough(body);
      const { Range, range, ...other } = this._headers;
      const spec = /^bytes=(\d+)-(\d*)$/.exec(Range ?? range ?? '');
      if (this._method === 'GET' && !spec) return this._passthrough(body);
      const file = metaFor(this._url, other);
      if (!file.ok) return this._passthrough(body);
      const start = spec ? Number(spec[1]) : 0;
      const end = spec ? Math.min(spec[2] === '' ? file.size - 1 : Number(spec[2]), file.size - 1) : file.size - 1;
      if (start >= file.size || end < start) {
        this.status = 416; this.statusText = 'Range Not Satisfiable'; this._hdr = { 'Content-Range': `bytes */${file.size}` };
        this.response = new ArrayBuffer(0);
      } else {
        const length = end - start + 1;
        this.status = spec ? 206 : 200; this.statusText = spec ? 'Partial Content' : 'OK';
        this._hdr = { ...file.info, 'Accept-Ranges': 'bytes', 'Content-Length': String(length) };
        if (spec) this._hdr['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
        if (this._method === 'GET') { const data = read(this._url, other, file, start, end); this.response = data.buffer; }
        else this.response = new ArrayBuffer(0);
      }
      this._hdrLower = Object.fromEntries(Object.entries(this._hdr).map(([k, v]) => [k.toLowerCase(), v]));
      this.responseText = '';
      this.readyState = 4;
    }
    getResponseHeader(name) { return this._real ? this._real.getResponseHeader(name) : this._hdrLower?.[name.toLowerCase()] ?? null; }
    getAllResponseHeaders() { return this._real ? this._real.getAllResponseHeaders() : Object.entries(this._hdr ?? {}).map(([k, v]) => `${k.toLowerCase()}: ${v}\r\n`).join(''); }
    abort() { this._real?.abort(); }
    get status() { return this._real ? this._real.status : this._status; }
    set status(v) { this._status = v; }
    get statusText() { return this._real ? this._real.statusText : this._statusText; }
    set statusText(v) { this._statusText = v; }
    get response() { return this._real ? this._real.response : this._response; }
    set response(v) { this._response = v; }
    get responseText() { return this._real ? this._real.responseText : this._responseText; }
    set responseText(v) { this._responseText = v; }
    get responseURL() { return this._real ? this._real.responseURL : this._url; }
  }
  scope.XMLHttpRequest = CachingXHR;
  scope.__rangeCacheStats = stats;
  return { stats, restore() { scope.XMLHttpRequest = Real; } };
}
