import { build } from 'esbuild';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { resolve,extname } from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
const tmp=resolve('build/browser-tmp');await mkdir(tmp,{recursive:true});process.env.TMPDIR=tmp;
await build({entryPoints:['browser/entry.mjs'],bundle:true,platform:'browser',format:'esm',outfile:'build/browser/poc.js'});
const {chromium:playwright}=await import('playwright');
let browser,pageServer,dataServer;
const requests=[];
function uniqueBytes(gets){const iv=gets.map(r=>r.range.match(/(\d+)-(\d*)/).slice(1).map(Number)).sort((x,y)=>x[0]-y[0]);let total=0,end=-1;for(const [a,b] of iv){if(b<=end)continue;total+=b-Math.max(a,end+1)+1;end=b;}return total;}
try {
  // Uses CHROMIUM_EXECUTABLE_PATH if set, otherwise the system Chrome.
  const executable=process.env.CHROMIUM_EXECUTABLE_PATH;
  try {browser=await playwright.launch({...(executable?{executablePath:executable}:{channel:'chrome'}),args:['--no-sandbox'],headless:true});}
  catch(e) {
    await writeFile('results/browser.json',JSON.stringify({status:'blocked',bundleBuild:'passed',corsVerified:false,reason:e.message.slice(0,2000)},null,2)+'\n');
    console.log('BLOCKED: Chromium failed during startup; browser CORS/worker behavior remains unverified.');process.exitCode=2;
  }
  if(browser) {
    const file=await readFile('build/graph.duckdb');
    dataServer=http.createServer((req,res)=> {
      if(req.url!=='/graph.duckdb'){res.writeHead(404);res.end();return;}
      const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/),start=range?Number(range[1]):0,end=range?.[2]?Math.min(Number(range[2]),file.length-1):file.length-1;
      const headers={'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'Content-Length,Content-Range,Accept-Ranges','Accept-Ranges':'bytes','Cache-Control':'no-store','Content-Type':'application/octet-stream','Content-Length':String(end-start+1),'Last-Modified':'Thu, 08 Oct 2026 00:00:00 GMT'};
      if(range)headers['Content-Range']=`bytes ${start}-${end}/${file.length}`;
      requests.push({method:req.method,range:req.headers.range??null,bytes:req.method==='HEAD'?0:end-start+1,status:range?206:200});
      res.writeHead(range?206:200,headers);res.end(req.method==='HEAD'?undefined:file.subarray(start,end+1));
    });
    dataServer.listen(0,'127.0.0.1');await once(dataServer,'listening');
    pageServer=http.createServer(async(req,res)=> {
      try {
        if(req.url==='/'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>PoC browser test</title><script type="module" src="/poc.js"></script>');return;}
        const path=req.url==='/poc.js'?'build/browser/poc.js':req.url.startsWith('/dist/')?'node_modules/@duckdb/duckdb-wasm'+req.url:null;
        if(!path) {res.writeHead(404);res.end();return;}
        res.setHeader('Content-Type',extname(path)==='.wasm'?'application/wasm':'text/javascript');res.end(await readFile(path));
      }catch(e){res.writeHead(500);res.end(e.message);}
    });
    pageServer.listen(0,'127.0.0.1');await once(pageServer,'listening');
    const page=await browser.newPage();await page.goto(`http://127.0.0.1:${pageServer.address().port}`);await page.waitForFunction(()=>typeof window.runPoc==='function');
    const validation=JSON.parse(await readFile('results/bsbm-32-validation.json'));
    const runs={};
    for(const [name,cache] of [['uncached',false],['cached',{}]]) {
      requests.length=0;
      const result=await page.evaluate(async({origin,workloads,cache})=>window.runPoc(origin,workloads,cache),{origin:`http://127.0.0.1:${dataServer.address().port}/graph.duckdb`,workloads:validation.workloads,cache});
      for(let i=0;i<result.results.length;i++){assert.deepEqual(result.results[i].bag,validation.workloads[i].expected);assert.equal(result.results[i].sqlCalls,1);}
      const gets=requests.filter(r=>r.method==='GET');
      assert.ok(gets.length>0&&gets.every(r=>r.status===206&&r.range&&r.bytes<file.length));
      runs[name]={results:result.results,requests:requests.length,gets:gets.length,heads:requests.length-gets.length,bytes:gets.reduce((n,r)=>n+r.bytes,0),uniqueBytes:uniqueBytes(gets)};
    }
    console.log(JSON.stringify(Object.fromEntries(Object.entries(runs).map(([k,v])=>[k,{requests:v.requests,gets:v.gets,heads:v.heads,bytes:v.bytes,uniqueBytes:v.uniqueBytes}]))));
    assert.equal(runs.cached.bytes,runs.cached.uniqueBytes,'cache must never refetch a byte');
    assert.ok(runs.cached.requests<runs.uncached.requests&&runs.cached.bytes<=runs.uncached.bytes);
    await writeFile('results/browser.json',JSON.stringify({status:'passed',browser:browser.version(),corsVerified:true,runs},null,2)+'\n');console.log('PASS: cross-origin browser workers, Wasm, four workloads, and partial HTTP reads.');
  }
} finally {await browser?.close();await new Promise(r=>pageServer?pageServer.close(r):r());await new Promise(r=>dataServer?dataServer.close(r):r());}
