import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
const require=createRequire(import.meta.url);
export async function openWasm({path,url,browserRuntime=false}) {
  const d=require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  let runtime=d.NODE_RUNTIME;
  if(browserRuntime) {
    const oldWindow=globalThis.window,oldSelf=globalThis.self,oldFlag=globalThis.JS_SHA256_NO_NODE_JS;
    globalThis.window=globalThis;globalThis.self=globalThis;globalThis.JS_SHA256_NO_NODE_JS=true;
    runtime=require(resolve('node_modules/@duckdb/duckdb-wasm/dist/duckdb-browser-blocking.cjs')).BROWSER_RUNTIME;
    globalThis.window=oldWindow;globalThis.self=oldSelf;globalThis.JS_SHA256_NO_NODE_JS=oldFlag;
    runtime._fileInfoCache.clear();runtime._files.clear();runtime._globalFileInfo=null;
  }
  const root=resolve('node_modules/@duckdb/duckdb-wasm/dist');
  const db=await d.createDuckDB({mvp:{mainModule:root+'/duckdb-mvp.wasm'},eh:{mainModule:root+'/duckdb-eh.wasm'}},new d.VoidLogger(),runtime);
  await db.instantiate();
  if(url) db.registerFileURL('graph.duckdb',url,d.DuckDBDataProtocol.HTTP,true);
  else db.registerFileBuffer('graph.duckdb',new Uint8Array(await readFile(path)));
  db.open({path:'graph.duckdb',accessMode:d.DuckDBAccessMode.READ_ONLY,
    ...(url?{useDirectIO:true,filesystem:{allowFullHTTPReads:false,forceFullHTTPReads:false,reliableHeadRequests:true}}:{})});
  const connection=db.connect();
  return {
    db,connection,
    async query(sql,params=[]) {
      let result;
      if(params.length) {const statement=connection.prepare(sql);try{result=statement.query(...params);}finally{statement.close();}}
      else result=connection.query(sql);
      return result.toArray().map(r=>r.toJSON());
    },
    close(){connection.close();db.reset();},
  };
}
