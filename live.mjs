import http from 'node:http';
import { LOCAL_MODELS } from './models.mjs';

const models = LOCAL_MODELS.map(m=>[m.port,m.id]);
const states = new Set(['loading','reading','generating','idle','unloaded','asleep']);
const num = v => typeof v==='number' && Number.isFinite(v) && v>=0 && v<=1e12 ? v : null;

export function sanitize(port,source,value) {
  if(value?.model!==source || !states.has(value.state)) return {port,source,state:'unavailable'};
  const {state,last}=value;
  const busy=state==='reading'||state==='generating';
  return {port,source,state,active:num(value.active),queued:num(value.queued),
    prompt:busy?num(value.prompt):null,output:busy?num(value.output):null,elapsed:busy?num(value.elapsed):null,
    prefill:state==='reading'?num(value.prefill):null,decode:state==='generating'?num(value.decode):null,
    last:last && num(last.at)?{at:num(last.at),prefill:num(last.prefill),decode:num(last.decode),ttft:num(last.ttft)}:null};
}

function read(port,source) {
  return new Promise(resolve=>{
    let done=false;
    const fail=state=>finish({port,source,state});
    function finish(result){
      if(done)return;
      done=true;clearTimeout(timer);resolve(result);
    }
    const timer=setTimeout(()=>{fail('unavailable');req.destroy()},850);
    // Fixed loopback targets only. Never send keys, cookies, redirects or user data.
    const req=http.get({hostname:'127.0.0.1',port,path:'/board/live',agent:false},res=>{
      if(res.statusCode!==200){
        fail(res.statusCode===503?'loading':'unavailable');res.destroy();return;
      }
      let s='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{s+=chunk;if(s.length>4096){fail('unavailable');res.destroy()}});
      res.on('error',()=>fail('unavailable'));
      res.on('end',()=>{try{finish(sanitize(port,source,JSON.parse(s)))}catch{fail('unavailable')}});
    });
    req.on('error',e=>fail(e.code==='ECONNREFUSED'?'offline':'unavailable'));
  });
}

export function createLive(reader=read){
  let next=0,pending;
  return function snapshot(){
    if(!pending || Date.now()>=next){
      next=Date.now()+950;
      pending=Promise.all(models.map(([port,id])=>reader(port,id))).then(rows=>({now:Date.now(),rows}));
    }
    return pending;
  };
}
