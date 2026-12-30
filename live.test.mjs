import test from 'node:test';
import assert from 'node:assert/strict';
import {sanitize,createLive} from './live.mjs';

test('read and generation rates are separate from last request and from private fields',()=>{
  const src='local-model-a';
  const obj={model:src,state:'reading',prefill:108.2,decode:32,prompt:333,tail:'private',
    last:{at:123,prefill:999,decode:21,ttft:.5,extra:'private'}};
  const get=()=>sanitize(8080,src,obj);
  assert.equal(get().prefill,108.2);assert.equal(get().decode,null);
  assert(!JSON.stringify(get()).includes('private'));
  obj.state='generating';
  assert.equal(get().prefill,null);assert.equal(get().decode,32);
  obj.state='idle';
  assert.equal(get().prompt,null);assert.equal(get().decode,null);assert.equal(get().last.decode,21);
  obj.state='reading';obj.prefill=Infinity;
  assert.equal(get().prefill,null);
  obj.model='unknown';assert.equal(get().state,'unavailable');
});
test('one shared sample per engine across viewers',async()=>{
  let calls=0;
  const live=createLive(async(port,source)=>{calls++;return {port,source,state:'offline'}});
  const [a,b]=await Promise.all([live(),live()]);
  assert.deepEqual(a,b);assert.equal(calls,2);assert.deepEqual(a.rows.map(r=>r.port),[8080,8081]);
});
