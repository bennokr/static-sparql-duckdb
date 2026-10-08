import * as duckdb from '@duckdb/duckdb-wasm';
import { QueryEngine } from '@comunica/query-sparql';
import { DuckDBQuerySource,executeWithComunica } from '../src/query-source.mjs';
import { encodeTerm } from '../src/terms.mjs';
window.runPoc=async function(databaseOrigin,workloads) {
  const bundles={mvp:{mainModule:'/dist/duckdb-mvp.wasm',mainWorker:'/dist/duckdb-browser-mvp.worker.js'},eh:{mainModule:'/dist/duckdb-eh.wasm',mainWorker:'/dist/duckdb-browser-eh.worker.js'}};
  const bundle=await duckdb.selectBundle(bundles);
  const worker=new Worker(bundle.mainWorker);
  const db=new duckdb.AsyncDuckDB(new duckdb.VoidLogger(),worker);
  try {
    await db.instantiate(bundle.mainModule);
    await db.registerFileURL('graph.duckdb',databaseOrigin+'/graph.duckdb',duckdb.DuckDBDataProtocol.HTTP,true);
    await db.open({path:'graph.duckdb',accessMode:duckdb.DuckDBAccessMode.READ_ONLY,useDirectIO:true,
      filesystem:{allowFullHTTPReads:false,forceFullHTTPReads:false,reliableHeadRequests:true}});
    const c=await db.connect();
    const executor={async query(sql,params=[]) {
      if(params.length){const p=await c.prepare(sql);try{return (await p.query(...params)).toArray().map(r=>r.toJSON());}finally{await p.close();}}
      return (await c.query(sql)).toArray().map(r=>r.toJSON());
    }};
    const manifest=JSON.parse((await executor.query("SELECT value FROM metadata WHERE key='manifest'"))[0].value);
    const source=new DuckDBQuerySource(executor,manifest),engine=new QueryEngine(),results=[];
    for(const workload of workloads) {
      const before=source.calls.length;
      const rows=await executeWithComunica(workload.query,source,engine);
      const bag=rows.map(b=>JSON.stringify([...b].map(([v,t])=>[v.value,v.value==='score'?Number(t.value).toFixed(10):encodeTerm(t)]).sort((a,b)=>a[0].localeCompare(b[0])))).sort();
      results.push({name:workload.name,rows:rows.length,bag,sqlCalls:source.calls.length-before});
    }
    await c.close();return {results};
  } finally {await db.terminate();worker.terminate();}
};
