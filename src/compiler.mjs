import { encodeTerm, normalizeText, tokens, XSD, TS } from './terms.mjs';
const quote = s => '"' + s.replaceAll('"','""') + '"';
const kinds = { numeric_values:'numeric',integer_values:'numeric',decimal_values:'numeric',date_values:'date',time_values:'dateTime',boolean_values:'boolean' };
export class UnsupportedAlgebraError extends Error {}

// A deliberately bounded compiler: conjunctive default-graph SELECT, optionally a top-level UNION of such blocks.
// It receives Comunica algebra, never parses SPARQL syntax or rewrites query text.
export function compile(operation, manifest, options = {}) {
  const params=[];
  let projection, ordering=[], limit, offset=0, distinct=false, wrappers=0, nativeJoins=0;
  const parameter = value => { params.push(value); return '$'+params.length; };
  const termId = term => { const key=encodeTerm(term); return `(SELECT id FROM terms WHERE h=md5_number_lower(${parameter(key)}) AND term=${parameter(key)})`; };
  const unsupported = message => { throw new UnsupportedAlgebraError(message); };

  // A block is one flat SELECT: triple/search relations joined by shared variables, plus its FILTERs.
  function makeBlock() {
    const from=[], conditions=[], bindings=new Map(), filters=[];
    const bind = (term,ref) => {
      if (term.termType !== 'Variable') { conditions.push(`${ref.id}=${termId(term)}`); return; }
      const old=bindings.get(term.value);
      if (old) {
        if (old.kind==='score' || ref.kind==='score') unsupported('Joining computed scores as RDF terms is outside sprint 1');
        conditions.push(`${old.id}=${ref.id}`);
        if (!old.typed && ref.typed) bindings.set(term.value,{...old,typed:ref.typed,owner:ref.owner,plain:old.plain||ref.plain});
        else if (!old.plain && ref.plain) bindings.set(term.value,{...old,plain:true});
      } else bindings.set(term.value,ref);
    };
    function pattern(p) {
      if (p.graph.termType!=='DefaultGraph') unsupported('Named graphs are outside sprint 1');
      const alias='t'+from.length;
      const owner={ sql:`triples ${alias}`,alias };
      from.push(owner);
      for (const [key,column] of [['subject','s'],['predicate','p'],['object','o']]) {
        const typed=column==='o' && p.predicate.termType==='NamedNode' ? manifest.typedPredicates[p.predicate.value] : undefined;
        const plain=column==='o' && p.predicate.termType==='NamedNode' && (manifest.stringPredicates ?? []).includes(p.predicate.value);
        bind(p[key],{id:`${alias}.${column}`,kind:'term',typed,owner,plain});
      }
    }
    function service(op) {
      if (op.name.termType!=='NamedNode' || op.name.value!==TS) unsupported('Only the reserved local textSearch SERVICE is supported');
      if (op.silent) unsupported('SERVICE SILENT is outside sprint 1');
      const descriptorPatterns=[];
      function descriptor(input) {
        if(input.type==='bgp') descriptorPatterns.push(...input.patterns);
        else if(input.type==='pattern') descriptorPatterns.push(input);
        else if(input.type==='join') input.input.forEach(descriptor);
        else unsupported('Text SERVICE must contain one descriptor BGP');
      }
      descriptor(op.input);
      const attributes=new Map(); let subject;
      for (const p of descriptorPatterns) {
        if (p.predicate.termType!=='NamedNode' || !p.predicate.value.startsWith(TS+'#')) unsupported('Invalid textSearch descriptor');
        if (subject && !subject.equals(p.subject)) unsupported('Only one textSearch descriptor is supported');
        subject=p.subject;
        const key=p.predicate.value.slice((TS+'#').length);
        if (!['query','mode','result','score'].includes(key) || attributes.has(key)) unsupported('Invalid or duplicate textSearch attribute');
        attributes.set(key,p.object);
      }
      const query=attributes.get('query'); const result=attributes.get('result'); const score=attributes.get('score');
      if (query?.termType!=='Literal' || query.datatype.value!==XSD+'string' || !result) unsupported('Text query must be a constant xsd:string and result is required');
      const modeTerm=attributes.get('mode');
      if (modeTerm && (modeTerm.termType!=='NamedNode' || ![TS+'#keyword',TS+'#prefix',TS+'#fuzzy'].includes(modeTerm.value))) unsupported('Unknown search mode');
      const mode=modeTerm?.value.slice((TS+'#').length) ?? 'keyword';
      if (!manifest.config.search[mode]?.length) unsupported(`Search mode ${mode} is not configured`);
      let sql;
      if (mode==='keyword') {
        const words=[...new Set(tokens(query.value))];
        if(!words.length) sql='SELECT id,0::DOUBLE AS score FROM search_documents WHERE FALSE';
        else {
          // Equivalent to DuckDB's persisted match_bm25 macro for this conversion
          // profile (no stemming/stopwords). Uses core SQL, so runtime queries do
          // not need to download a second FTS Wasm binary to evaluate stem().
          const wordParams=words.map(parameter).join(',');
          sql=`SELECT d.name AS id,sum(log((st.num_docs-di.df+0.5)/(di.df+0.5)+1)*
            (tf.tf*2.2)/(tf.tf+1.2*(0.25+0.75*d.len/st.avgdl))) AS score
            FROM (SELECT tt.docid,tt.termid,count(*) AS tf FROM fts_main_search_documents.terms tt
              JOIN fts_main_search_documents.fields f USING(fieldid)
              JOIN fts_main_search_documents.dict di USING(termid)
              WHERE f.field='keyword' AND di.term IN (${wordParams}) GROUP BY tt.docid,tt.termid) tf
            JOIN fts_main_search_documents.docs d USING(docid)
            JOIN fts_main_search_documents.dict di USING(termid)
            CROSS JOIN fts_main_search_documents.stats st GROUP BY d.name`;
        }
      } else {
        const word=tokens(query.value);
        if (word.length!==1 || normalizeText(query.value).trim()!==word[0]) unsupported('Prefix/fuzzy search requires one alphabetic token');
        const q=parameter(word[0]);
        const predicate=mode==='prefix' ? `starts_with(di.term,${q})` : `levenshtein(di.term,${q})<=1`;
        const scoring=mode==='prefix' ? `length(${q})::DOUBLE/length(di.term)` : `1.0/(1+levenshtein(di.term,${q}))`;
        // Uses the persisted FTS postings, with a per-field predicate restriction.
        sql=`SELECT d.name AS id,max(${scoring}) AS score FROM fts_main_search_documents.dict di
          JOIN fts_main_search_documents.terms tt USING(termid)
          JOIN fts_main_search_documents.docs d USING(docid)
          JOIN fts_main_search_documents.fields f USING(fieldid)
          WHERE f.field='${mode}' AND ${predicate} GROUP BY d.name`;
      }
      const alias='search'+from.length; from.push({sql:`(${sql}) ${alias}`,alias});
      bind(result,{id:alias+'.id',kind:'term'});
      if (score) {
        if (score.termType!=='Variable') unsupported('Score must be a variable');
        bind(score,{id:alias+'.score',kind:'score'});
      }
    }
    function nativeValue(ref,cast=false) {
      if(ref.kind==='score') return {sql:ref.id,type:'numeric',numericType:'double'};
      if(ref.nativeProvider) return ref.nativeProvider(cast);
      if(!ref.typed) unsupported('Typed filter/order requires a configured predicate');
      if(!ref.typed.complete) unsupported('Incomplete native materialization: mixed/invalid/out-of-range values require Comunica fallback');
      if(ref.typed.datatypes.includes(XSD+'float')&&ref.typed.datatypes.includes(XSD+'double')) unsupported('Mixed float/double predicates are outside sprint 1');
      if(!ref.valueSql) {
        const alias='v'+nativeJoins++;
        ref.owner.sql+=` LEFT JOIN ${ref.typed.table} ${alias} ON ${alias}.s=${ref.owner.alias}.s AND ${alias}.p=${ref.owner.alias}.p AND ${alias}.o=${ref.owner.alias}.o`;
        ref.valueSql=alias+'.value';
      }
      const custom=ref.typed.datatypes.some(d=>!d.startsWith(XSD));
      const numericType=ref.typed.table==='decimal_values'?'decimal':ref.typed.table==='integer_values'?'integer':ref.typed.datatypes.includes(XSD+'float')?'float':'double';
      return {sql:ref.valueSql,type:custom && !cast ? 'custom' : kinds[ref.typed.table],numericType};
    }
    function constant(t) {
      if(t.termType!=='Literal') return {sql:termId(t),type:'rdf'};
      const dt=t.datatype.value;
      const numeric= /^(integer|int|long|short|byte|nonNegativeInteger|positiveInteger|nonPositiveInteger|negativeInteger|unsignedInt|unsignedShort|unsignedByte|decimal|float|double)$/.test(dt.slice(XSD.length)) && dt.startsWith(XSD);
      if(numeric) {
        let cast=dt===XSD+'decimal' ? 'DECIMAL(38,18)' : ['float','double'].some(x=>dt===XSD+x) ? 'DOUBLE' : 'HUGEINT';
        if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t.value)) unsupported('Invalid numeric filter literal');
        return {sql:`CAST(${parameter(t.value)} AS ${cast})`,type:'numeric',numericType:dt===XSD+'float'?'float':dt===XSD+'double'?'double':dt===XSD+'decimal'?'decimal':'integer'};
      }
      if(dt===XSD+'date' || dt===XSD+'dateTime') {
        const type=dt.slice(XSD.length);
        const re=type==='date' ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;
        if(!re.test(t.value)) unsupported('Timezone-bearing temporal comparisons are outside sprint 1');
        return {sql:`TRY_CAST(${parameter(t.value)} AS ${type==='date'?'DATE':'TIMESTAMP'})`,type};
      }
      if(dt===XSD+'boolean') return {sql:`TRY_CAST(${parameter(t.value)} AS BOOLEAN)`,type:'boolean'};
      unsupported('Unsupported filter literal datatype');
    }
    function expression(e,cast=false) {
      const expressionType=e.subType ?? e.expressionType;
      if(expressionType==='term') {
        if(e.term.termType==='Variable') {
          const ref=bindings.get(e.term.value);
          if(!ref) unsupported('Unknown variable in filter/order');
          return nativeValue(ref,cast);
        }
        return constant(e.term);
      }
      const fn=e.name?.value ?? e.function?.value;
      if(expressionType==='named' && (fn===XSD+'decimal' || fn===XSD+'double')) {
        const target=fn===XSD+'double'?'double':'decimal';
        const arg=e.args[0];
        if(e.args.length!==1 || arg.operator!=='str' || arg.args?.length!==1) unsupported(`Only xsd:${target}(STR(?value)) casts are supported`);
        const inner=arg.args[0], ref=(inner.subType ?? inner.expressionType)==='term' && inner.term.termType==='Variable' ? bindings.get(inner.term.value) : undefined;
        const value=expression(inner,true);
        if(value.type!=='numeric') unsupported(`xsd:${target} cast requires a materialized numeric predicate`);
        if(target==='decimal') return {sql:`CAST(${value.sql} AS DECIMAL(38,18))`,type:'numeric',numericType:'decimal'};
        // Parse the lexical form: DECIMAL(38,18) -> DOUBLE can be off by an ulp, the string parse is correctly rounded.
        if(ref && ref.kind==='term' && value.numericType==='decimal') return {sql:`TRY_CAST((SELECT json_extract_string(term,'$[1]') FROM terms WHERE id=${ref.id}) AS DOUBLE)`,type:'numeric',numericType:'double'};
        return {sql:`CAST(${value.sql} AS DOUBLE)`,type:'numeric',numericType:'double'};
      }
      if(expressionType!=='operator') unsupported('Unsupported SPARQL expression');
      const op=e.operator;
      if(['&&','||'].includes(op)) {
        const a=expression(e.args[0]),b=expression(e.args[1]);
        if(a.type!=='boolean'||b.type!=='boolean') unsupported('Boolean connective requires boolean expressions');
        return {sql:`(${a.sql} ${op==='&&'?'AND':'OR'} ${b.sql})`,type:'boolean'};
      }
      if(op==='!') { const a=expression(e.args[0]); if(a.type!=='boolean') unsupported('Unsupported EBV');return {sql:`NOT (${a.sql})`,type:'boolean'}; }
      if(['=','!=','<','<=','>','>='].includes(op)) {
        const a=expression(e.args[0]),b=expression(e.args[1]);
        // SPARQL type error is an unbound/error result, so FILTER removes it.
        if(a.type==='custom'||b.type==='custom'||a.type!==b.type) return {sql:'NULL::BOOLEAN',type:'boolean'};
        if(a.type==='numeric') {
          const promotion=[a.numericType,b.numericType].includes('double')?'DOUBLE':[a.numericType,b.numericType].includes('float')?'FLOAT':null;
          if(promotion)return {sql:`(CAST(${a.sql} AS ${promotion}) ${op==='!='?'<>':op} CAST(${b.sql} AS ${promotion}))`,type:'boolean'};
        }
        return {sql:`(${a.sql} ${op==='!='?'<>':op} ${b.sql})`,type:'boolean'};
      }
      unsupported(`Unsupported expression operator: ${op}`);
    }
    const applyFilters=()=>{
      for(const filter of filters.splice(0)) {
        const value=expression(filter);
        if(value.type!=='boolean') unsupported('Unsupported FILTER effective boolean value');
        conditions.push(value.sql);
      }
    };
    return {from,conditions,bindings,filters,pattern,service,expression,applyFilters};
  }

  // Top-level solution modifiers wrap the body.
  let body=operation;
  (function peel(op) {
    switch(op.type) {
      case 'slice':
        if(limit!==undefined || offset) unsupported('Nested slices are outside sprint 1');
        offset=op.start ?? 0; limit=op.length; return peel(op.input);
      case 'project':
        if(projection) unsupported('Subqueries are outside sprint 1');
        projection=op.variables.map(v=>v.value); wrappers++; return peel(op.input);
      case 'distinct': if(distinct) unsupported('Nested DISTINCT is outside sprint 1'); distinct=true; return peel(op.input);
      case 'orderby': if(ordering.length) unsupported('Nested ordering is outside sprint 1'); ordering=op.expressions; return peel(op.input);
      default: body=op;
    }
  })(operation);

  function visitFlat(op,block) {
    switch(op.type) {
      case 'filter': block.filters.push(op.expression); return visitFlat(op.input,block);
      case 'join': for (const input of op.input) visitFlat(input,block); return;
      case 'bgp': for (const p of op.patterns) block.pattern(p); return;
      case 'pattern': return block.pattern(op);
      case 'service': return block.service(op);
      case 'union': unsupported('UNION nested inside joins or filters is outside sprint 1');
      default: unsupported(`Unsupported algebra: ${op.type}`);
    }
  }
  const flatBlock=op=>{ const block=makeBlock(); visitFlat(op,block); block.applyFilters(); return block; };
  const unionBranches=op=>op.type==='union'?op.input.flatMap(unionBranches):[op];

  // rel: what the outer SELECT reads from. `refs` maps variables to id expressions; `expr` compiles expressions over them.
  let rel;
  if(body.type!=='union') {
    const block=flatBlock(body);
    rel={refs:block.bindings,expr:block,nullable:()=>false,conditions:block.conditions,
      fromSql:()=>block.from.length?block.from.map(f=>f.sql).join(' CROSS JOIN '):''};
  } else {
    // UNION ALL of flat blocks, exposed as one derived table `u` with id columns (and native-value columns on demand).
    const blocks=unionBranches(body).map(flatBlock);
    const names=[...new Set(blocks.flatMap(b=>[...b.bindings.keys()]))];
    const outer=makeBlock(), extras=new Map();
    names.forEach((name,i)=> {
      const present=blocks.map(b=>b.bindings.get(name)), everywhere=present.every(Boolean);
      if(present.some(r=>r?.kind==='score')) unsupported('Text-search scores inside UNION branches are outside sprint 1');
      outer.bindings.set(name,{id:`u."id${i}"`,kind:'term',plain:everywhere && present.every(r=>r.plain),nullable:!everywhere,
        nativeProvider:cast=> {
          if(!everywhere) unsupported('Typed filter/order on a variable missing from a UNION branch is outside sprint 1');
          const natives=blocks.map((b,k)=>b.expression({termType:'Variable',value:name,expressionType:'term',term:{termType:'Variable',value:name}},cast));
          const [first]=natives;
          if(natives.some(n=>n.type!==first.type||n.numericType!==first.numericType)) unsupported('UNION branches bind the variable with different native types');
          const column=`n${i}${cast?'c':''}`;
          extras.set(column,natives.map(n=>n.sql));
          return {sql:`u."${column}"`,type:first.type,numericType:first.numericType};
        }});
    });
    rel={refs:outer.bindings,expr:outer,nullable:name=>outer.bindings.get(name)?.nullable ?? false,conditions:[],
      fromSql:()=>'('+blocks.map((b,k)=>{
        const cols=[...names.map((name,i)=>`${b.bindings.get(name)?.id ?? 'CAST(NULL AS UINTEGER)'} AS "id${i}"`),...[...extras].map(([column,sqls])=>`${sqls[k]} AS "${column}"`)];
        return `SELECT ${cols.join(',')}\n`+(b.from.length?`FROM ${b.from.map(f=>f.sql).join(' CROSS JOIN ')}\n`:'')+
          (b.conditions.length?`WHERE ${b.conditions.map(x=>'('+x+')').join(' AND ')}\n`:'');
      }).join('UNION ALL\n')+') u'};
  }
  const bindings=rel.refs, expression=(e,cast)=>rel.expr.expression(e,cast);
  const mentioned=(e,out=new Set())=> { if(e.term?.termType==='Variable') out.add(e.term.value); for(const x of e.args ?? []) mentioned(x,out); return out; };
  const orderKeys=ordering.map(e=> {
    const descending=(e.subType ?? e.expressionType)==='operator' && e.operator==='desc';
    const inner=descending?e.args[0]:e;
    const ref=(inner.subType ?? inner.expressionType)==='term' && inner.term.termType==='Variable' ? bindings.get(inner.term.value) : undefined;
    // Plain (xsd:string / rdf:langString only) predicates: order by lexical form, i.e. codepoint order as in SPARQL.
    const value=ref?.kind==='term' && !ref.typed && ref.plain
      ? {sql:`(SELECT json_extract_string(term,'$[1]') FROM terms WHERE id=${ref.id})`,type:'string'}
      : expression(inner);
    if(value.type==='custom') unsupported('ORDER BY custom datatype requires an explicit cast');
    return {sql:value.sql,descending,variables:mentioned(inner),collate:value.type==='string' && options.collation ? ' COLLATE '+collationName(options.collation) : ''};
  });
  const orderSql=orderKeys.map((k,i)=>`${distinct?'"o'+i+'"':k.sql}${k.collate} ${k.descending?'DESC':'ASC'} NULLS ${k.descending?'LAST':'FIRST'}`);
  projection ??= [...bindings.keys()];
  const columns=projection.map((name,index)=> {
    const ref=bindings.get(name);
    if(!ref) unsupported('Unbound projection is outside sprint 1');
    return {name,column:'c'+index,kind:ref.kind,nullable:rel.nullable(name),sql:ref.kind==='score'?ref.id:`(SELECT term FROM terms WHERE id=${ref.id})`};
  });
  // DISTINCT + ORDER BY: sort keys join the DISTINCT select list, which is only equivalent when every key is a
  // function of projected variables (otherwise ORDER BY would see rows that DISTINCT collapses).
  if(distinct && orderKeys.some(k=>[...k.variables].some(v=>!projection.includes(v)))) unsupported('DISTINCT with ORDER BY on non-projected variables is outside sprint 1');
  const selectList=[...columns.map(c=>`${c.sql} AS ${quote(c.column)}`),...(distinct?orderKeys.map((k,i)=>`${k.sql} AS "o${i}"`):[])];
  let sql=`SELECT ${distinct?'DISTINCT ':''}${selectList.join(',') || '1 AS __unit'}\n`+
    (rel.fromSql()?`FROM ${rel.fromSql()}\n`:'')+
    (rel.conditions.length?`WHERE ${rel.conditions.map(x=>'('+x+')').join(' AND ')}\n`:'')+
    (orderSql.length?`ORDER BY ${orderSql.join(',')}\n`:'')+
    (limit!==undefined?`LIMIT ${checkedInteger(limit)}\n`:'')+
    (offset?`OFFSET ${checkedInteger(offset)}\n`:'');
  // Type-error branches may discard expressions and their constants. Bind only
  // parameters present in the final SQL, with contiguous indexes for both clients.
  const renumbered=new Map(),usedParams=[];
  sql=sql.replace(/\$(\d+)\b/g,(_,index)=>{
    if(!renumbered.has(index)){usedParams.push(params[Number(index)-1]);renumbered.set(index,usedParams.length);}
    return '$'+renumbered.get(index);
  });
  return {sql,params:usedParams,columns,variables:projection,operationType:operation.type,nativeJoins};
}
// Collation names are interpolated into SQL, so only plain identifiers are accepted.
function collationName(name) {
  if(!/^[A-Za-z][A-Za-z0-9_.\-]*$/.test(name)) throw new UnsupportedAlgebraError('Invalid collation name');
  return '"'+name+'"';
}
function checkedInteger(n) {
  if(!Number.isSafeInteger(n)||n<0) throw new UnsupportedAlgebraError('Invalid LIMIT/OFFSET');
  return n;
}
