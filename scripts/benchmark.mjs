import { readFile,writeFile } from 'node:fs/promises';
import { QueryEngine } from '@comunica/query-sparql';
import assert from 'node:assert/strict';
import { openGraph,storeFromFile } from '../test/helpers.mjs';
import { substituteSearchWithValues,scoreBag } from '../test/search-oracle.mjs';
import { executeWithComunica,DuckDBQuerySource } from '../src/query-source.mjs';
import { openWasm } from '../src/wasm-node.mjs';
const repetitions=Number(process.argv[2]??5);
if(!Number.isInteger(repetitions)||repetitions<1)throw new Error('Repetitions must be positive');
const validation=JSON.parse(await readFile('results/bsbm-32-validation.json'));
const graph=await openGraph('build/graph.duckdb'),wasm=await openWasm({path:'build/graph.duckdb'});
const store=await storeFromFile('fixtures/bsbm-32.nt');
const wasmSource=new DuckDBQuerySource(wasm,graph.manifest);
const nativeEngine=new QueryEngine(),wasmEngine=new QueryEngine(),referenceEngine=new QueryEngine();
const results=[];const plans=[];
function summarize(samples) {
  const sorted=[...samples].sort((a,b)=>a-b);
  return {medianMs:sorted[Math.floor(sorted.length/2)],minMs:sorted[0],maxMs:sorted.at(-1),samplesMs:samples};
}
try {
  for(const workload of validation.workloads) {
    const referenceQuery=substituteSearchWithValues(workload.query,store,graph.manifest);
    const samples={native:[],wasm:[],comunicaReference:[],nativeSQL:[],wasmSQL:[]};
    for(let i=-1;i<repetitions;i++) {
      let start=performance.now();
      const nativeRows=await executeWithComunica(workload.query,graph.source,nativeEngine);
      const nativeMs=performance.now()-start;
      start=performance.now();
      const wasmRows=await executeWithComunica(workload.query,wasmSource,wasmEngine);
      const wasmMs=performance.now()-start;
      start=performance.now();
      const referenceRows=await (await referenceEngine.queryBindings(referenceQuery,{sources:[store]})).toArray();
      const referenceMs=performance.now()-start;
      assert.deepEqual(scoreBag(nativeRows),workload.expected);assert.deepEqual(scoreBag(wasmRows),workload.expected);assert.deepEqual(scoreBag(referenceRows),workload.expected);
      if(i>=0) {samples.native.push(nativeMs);samples.wasm.push(wasmMs);samples.comunicaReference.push(referenceMs);samples.nativeSQL.push(graph.source.calls.at(-1).elapsedMs);samples.wasmSQL.push(wasmSource.calls.at(-1).elapsedMs);}
    }
    const result={name:workload.name,rows:workload.rows,...Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,summarize(v)]))};results.push(result);
    const call=graph.source.calls.at(-1);
    plans.push({name:workload.name,query:workload.query,sql:call.sql,params:call.params,explain:await graph.db.query('EXPLAIN '+call.sql,call.params)});
    console.log(JSON.stringify({name:result.name,rows:result.rows,nativeMs:result.native.medianMs,wasmMs:result.wasm.medianMs,referenceMs:result.comunicaReference.medianMs}));
  }
  await writeFile('results/benchmark.json',JSON.stringify({node:process.version,wasm:wasm.db.getVersion(),repetitions,warmupRuns:1,wasmInput:'local file buffer; no HTTP latency',reference:'Comunica RDF/JS source; text candidates and scores precomputed by independent RDF oracle (search time excluded)',results},null,2)+'\n');
  await writeFile('results/sql-plans.json',JSON.stringify(plans,null,2)+'\n');
} finally {wasm.close();graph.db.close();}
