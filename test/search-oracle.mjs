import { tokens,encodeTerm } from '../src/terms.mjs';
// Independent in-memory oracle from RDF literals, never from DuckDB's FTS tables.
export function searchOracle(store,manifest,query,mode='keyword') {
  const documents=new Map();
  for(const quad of store) {
    if(quad.object.termType!=='Literal') continue;
    const fields=Object.keys(manifest.config.search).filter(f=>manifest.config.search[f].includes(quad.predicate.value));
    if(!fields.length) continue;
    const key=encodeTerm(quad.subject);
    if(!documents.has(key)) documents.set(key,{term:quad.subject,keyword:[],prefix:[],fuzzy:[]});
    for(const field of fields) documents.get(key)[field].push(...tokens(quad.object.value));
  }
  const docs=[...documents.values()];
  const frequency=new Map();
  for(const doc of docs) {
    doc.all=[...doc.keyword,...doc.prefix,...doc.fuzzy];
    for(const word of new Set(doc.all)) frequency.set(word,(frequency.get(word)??0)+1);
  }
  const averageLength=docs.reduce((s,d)=>s+d.all.length,0)/docs.length;
  const queryTokens=[...new Set(tokens(query))];const results=[];
  for(const doc of docs) {
    let score;
    if(mode==='keyword') {
      const matches=queryTokens.filter(t=>doc.keyword.includes(t));
      if(!matches.length) continue;
      score=matches.reduce((sum,t)=>{
        const tf=doc.keyword.filter(w=>w===t).length,df=frequency.get(t),k=1.2,b=.75;
        return sum+Math.log10((docs.length-df+.5)/(df+.5)+1)*tf*(k+1)/(tf+k*(1-b+b*doc.all.length/averageLength));
      },0);
    } else if(mode==='prefix') {
      const matches=doc.prefix.filter(w=>w.startsWith(queryTokens[0]));
      if(!matches.length)continue;score=Math.max(...matches.map(w=>queryTokens[0].length/w.length));
    } else {
      const matches=doc.fuzzy.map(w=>distance(w,queryTokens[0])).filter(d=>d<=1);
      if(!matches.length)continue;score=1/(1+Math.min(...matches));
    }
    results.push({term:doc.term,score});
  }
  return results;
}
function distance(a,b) {
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++) {
    const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;
  }
  return row[b.length];
}
export function substituteSearchWithValues(query,store,manifest) {
  const block=query.match(/SERVICE <https:\/\/w3id.org\/yourproject\/textSearch>\s*\{[^}]*\}/);
  if(!block) return query;
  const text=JSON.parse(block[0].match(/ts:query\s+("(?:\\.|[^"\\])*")/)[1]);
  const mode=block[0].match(/ts:mode ts:(\w+)/)?.[1] ?? 'keyword';
  const variable=block[0].match(/ts:result\s+\?(\w+)/)[1];
  const candidates=searchOracle(store,manifest,text,mode);
  const values=candidates.map(({term,score})=>`(<${term.value}> "${score}"^^xsd:double)`).join('\n');
  return query.replace(block[0],`VALUES (?${variable} ?score) {${values}}`);
}
export function scoreBag(rows) {
  return rows.map(b=>JSON.stringify([...b].map(([v,t])=>[v.value,v.value==='score'?Number(t.value).toFixed(10):encodeTerm(t)]).sort((a,b)=>a[0].localeCompare(b[0])))).sort();
}
