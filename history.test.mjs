import assert from 'node:assert/strict';
import test from 'node:test';
import {openHistory} from './history.mjs';
import {extract} from './meter.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const sample={since:1,requests:2,prompt:30,written:10,reused:4,decode_ms:500};
const name='local-model-a.8080.json';
const dir=()=>fs.mkdtempSync(path.join(os.tmpdir(),'board-history-'));
test('port / restart / reset / duplicate / numeric projection',()=>{
 const d=dir();let h=openHistory(d);
 h.observe(name,sample,1000);
 h.close();h=openHistory(d);h.observe(name,sample,2000);
 h.observe(name,{...sample,requests:3,prompt:45,written:20},3000);
 h.observe(name.replace('8080','18255'),sample,3000);
 h.observe(name,{...sample,since:4},4000);
 h.observe('local-model-b.8081.json',sample,5000);
 assert.throws(()=>h.observe('../input',sample,1000));
 assert.throws(()=>h.observe(name,{...sample,prompt:'sensitive'},1000));
 assert.equal(h.report().latest.length,5);
 const ds=h.report().aggregate.find(r=>r.port===8080);
 assert.deepEqual([ds.n,ds.input,ds.output],[5,75,30]);
 assert.equal(h.report().aggregate.length,3);h.close();
});
test('disk snapshot survives malformed read, catches up once',()=>{
 const d=dir(),h=openHistory(d),f=path.join(d,name);
 fs.writeFileSync(f,'{');h.scan();assert.equal(h.report().issues,1);
 fs.writeFileSync(f,JSON.stringify({...sample,content:'private'}));h.scan();h.scan();
 assert.equal(h.report().issues,0);
 assert.equal(h.report().latest.length,1);
 assert(!JSON.stringify(h.report()).includes('private'));
 h.close();
});
test('import exact history, no duplicate on subsequent scan',()=>{
 const h=openHistory(dir());
 const one={input:15,output:5,reused:2,ts:1100,ms:250};
 assert.throws(()=>h.observe(name,sample,1500,[one]));
 h.observe(name,sample,1500,[one,one]);h.observe(name,sample,2000);
 assert.equal(h.report().latest.length,2);h.close();
});
test('CLI and quota events project fixed numeric fields only',()=>{
 const h=openHistory(dir());
 const cases={
 agy:{status:'SUCCESS',usage:{input_tokens:10,output_tokens:4,cache_read_tokens:2}},
 codex:{type:'turn.completed',usage:{input_tokens:10,output_tokens:4,cached_input_tokens:2}},
 claude:{type:'result',usage:{input_tokens:7,output_tokens:4,cache_read_input_tokens:2,cache_creation_input_tokens:1}},
 omp:{type:'message_end',message:{role:'assistant',usage:{input:7,output:4,cacheRead:2,cacheWrite:1}}}
 };
 for(const [id,v] of Object.entries(cases)){
  const n=extract(id,{...v,content:'private'});
  assert.deepEqual(n,{input:10,output:4,reused:2});h.recordCLI(id,n);
  assert.equal(extract(id,{type:'delta',content:'private'}),undefined);
 }
 // A completed event without usable token counts is stored as a count-only row.
 h.recordCLI('claude',extract('claude',{type:'result',usage:{input_tokens:'private'}}));
 assert.equal(h.report().latest.length,5);
 const item={status:'ok',checkedAt:100,id:'opencode',limits:[{title:'주간',usedPct:5},{title:'private',usedPct:10}]};
 h.recordQuota([item,item,{...item,status:'stale',checkedAt:101}]);
 assert.equal(h.report().quotas.length,1);assert(!JSON.stringify(h.report()).includes('private'));
 h.close();
});
test('agy quota history keeps Gemini windows and skips failed or display-only values',(t)=>{
 const d=dir(),h=openHistory(d);
 t.after(()=>{
  h.close();
  fs.unlinkSync(path.join(d,'history.sqlite'));
  fs.rmdirSync(d);
 });
 const gemini={id:'gemini',status:'ok',checkedAt:100,limits:[{title:'5시간',usedPct:0},{title:'주간',usedPct:100}],
  subLimits:[{title:'5시간',usedPct:95},{title:'주간',usedPct:96},{title:'월간',usedPct:80}]};
 h.recordQuota([gemini,gemini,{...gemini,checkedAt:101,status:'stale'},{...gemini,checkedAt:102,status:'login'},
  {...gemini,checkedAt:103,status:'error'},{...gemini,checkedAt:104,lookupFailed:true}]);
 const quotas=h.report().quotas.sort((a,b)=>a.pct-b.pct).map((row)=>({...row}));
 assert.deepEqual(quotas,[{ts:100,source:'agy',window:'5시간',pct:0},{ts:100,source:'agy',window:'주간',pct:100}]);
 assert.deepEqual(h.report().latest,[]);
});
