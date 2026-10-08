import { QueryEngine } from '@comunica/query-sparql';
import { ActionContext } from '@comunica/core';
import { KeysQueryOperation } from '@comunica/context-entries';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import { ArrayIterator, TransformIterator } from 'asynciterator';
import { compile } from './compiler.mjs';
import { factory, decodeTerm, XSD } from './terms.mjs';

export class DuckDBQuerySource {
  // options.collation: DuckDB collation (e.g. 'en') for string ORDER BY; default is binary (Unicode codepoint) order.
  constructor(executor,manifest,options={}) {
    this.executor=executor; this.manifest=manifest; this.options=options;
    this.referenceValue='urn:static-rdf:duckdb';
    this.calls=[]; this.bindingsFactory=new BindingsFactory(factory);
  }
  async getFilterFactor() { return 1; }
  async getSelectorShape() {
    return {type:'disjunction',children:['pattern','bgp','join','filter','project','slice','orderby','distinct','union','service','expression'].map(type=>({
      type:'operation',operation:{operationType:'type',type,...(type==='expression'?{extensionFunctions:[XSD+'decimal']}: {})},
    }))};
  }
  queryBindings(operation,context,options) {
    if(options?.joinBindings || options?.filterBindings) throw new Error('Bound joins are not advertised');
    const plan=compile(operation,this.manifest,this.options);
    const call={...plan,started:performance.now()}; this.calls.push(call);
    const it=new TransformIterator(async()=> {
      try {
        const rows=await this.executor.query(plan.sql,plan.params);
        call.rows=rows.length; call.elapsedMs=performance.now()-call.started;
        return new ArrayIterator(rows.map(row=>this.bindingsFactory.bindings(plan.columns.filter(c=>row[c.column]!==null&&row[c.column]!==undefined).map(c=>[
          factory.variable(c.name),c.kind==='score'?factory.literal(String(row[c.column]),factory.namedNode(XSD+'double')):decodeTerm(row[c.column]),
        ]))),{autoStart:false});
      } catch(e) { call.error=e.message; throw e; }
    },{autoStart:false});
    it.setProperty('metadata',{
      state:new MetadataValidationState(),cardinality:{type:'estimate',value:this.manifest.counts.triples},
      variables:plan.columns.map(c=>({variable:factory.variable(c.name),canBeUndef:c.nullable})),requestTime:0,
    });
    return it;
  }
  queryQuads() { throw new Error('CONSTRUCT is outside sprint 1'); }
  queryBoolean() { throw new Error('ASK is outside sprint 1'); }
  queryVoid() { throw new Error('Immutable database'); }
  toString() { return 'DuckDBQuerySource'; }
}

// Internal wiring only; the product-facing StaticRdfEngine API is deferred.
export function sourceContext(source) {
  return new ActionContext().set(KeysQueryOperation.querySources,[{source}]);
}
export async function executeWithComunica(sparql,source,engine=new QueryEngine()) {
  const stream=await engine.queryBindings(sparql,sourceContext(source));
  return stream.toArray();
}
