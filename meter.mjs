// Pass through a single CLI's JSON/JSONL stdout. Only numeric usage goes to SQLite.
import { openHistory } from './history.mjs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { once } from 'node:events';
const sources=['agy','claude','codex','omp'];
const isCount=n=>Number.isSafeInteger(n) && n>=0 && n<1e14;

export function extract(source, event){
  if(!event || typeof event!=='object')return;
  const empty={input:0,output:0,reused:0,countOnly:true};
  let u, input,output,reused;
  switch(source){
    case 'agy': {
      const r=event.event==='result'?event.result:event;
      if(r?.status!=='SUCCESS')return;
      u=r.usage; input=u?.input_tokens; output=u?.output_tokens; reused=u?.cache_read_tokens??0;
      break;
    }
    case 'claude':
      if(event.type!=='result'||event.is_error)return;
      u=event.usage; input=u?.input_tokens; output=u?.output_tokens; reused=u?.cache_read_input_tokens??0;
      if(isCount(input)&&isCount(reused)&&isCount(u?.cache_creation_input_tokens??0))
        input+=reused+(u?.cache_creation_input_tokens??0);
      else return empty;
      break;
    case 'codex':
      if(event.type!=='turn.completed')return;
      u=event.usage; input=u?.input_tokens;output=u?.output_tokens;reused=u?.cached_input_tokens??0;
      break;
    case 'omp':
      if(event.type!=='message_end'||event.message?.role!=='assistant')return;
      u=event.message.usage; input=u?.input;output=u?.output;reused=u?.cacheRead??0;
      if(isCount(input)&&isCount(reused)&&isCount(u?.cacheWrite??0))input+=reused+(u?.cacheWrite??0);
      else return empty;
      break;
    default:return;
  }
  return [input,output,reused].every(isCount)&&reused<=input?{input,output,reused}:empty;
}
async function main(){
  const source=process.argv[2];
  if(!sources.includes(source)){console.error('meter.mjs agy|claude|codex|omp');process.exitCode=2;return}
  const decoder=new StringDecoder('utf8');
  let db,partial='',overflow=false,last,matched=0,errors=0;
  function write(r){
    try{db??=openHistory();db.recordCLI(source,r);matched++}catch{errors++}
  }
  function line(s){
    if(!s.trim())return;
    let event;
    try{event=JSON.parse(s)}catch{return}
    const r=extract(source,event);
    if(!r)return;
    // agy result events can be cumulative in a stream. Keep the last one only.
    if(source==='agy')last=r;
    else write(r);
  }
  function feed(s){
    const parts=s.split('\n');
    for(let i=0;i<parts.length;i++){
      if(!overflow && partial.length+parts[i].length<=8*1024*1024)partial+=parts[i];
      else overflow=true;
      if(i+1<parts.length){
        if(!overflow)line(partial);else errors++;
        partial='';overflow=false;
      }
    }
  }
  for await(const chunk of process.stdin){
    if(!process.stdout.write(chunk))await once(process.stdout,'drain');
    feed(decoder.write(chunk));
  }
  feed(decoder.end()+'\n');
  if(last)write(last);
  db?.close();
  if(!matched||errors){console.error('AI 사용 기록: 확인 가능한 완료 이벤트가 없거나 일부 수집 실패');process.exitCode=1}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
