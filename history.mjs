// Numeric local accounting. Never query a model API or load a session transcript.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {LOCAL_MODELS} from './models.mjs';
// Data folder: BOARD_DATA_DIR, or ./logs/ai-usage next to this file.
export const directory = process.env.BOARD_DATA_DIR ? path.resolve(process.env.BOARD_DATA_DIR) : fileURLToPath(new URL('./logs/ai-usage/', import.meta.url));
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const names = new RegExp('^('+LOCAL_MODELS.map(m=>esc(m.id)).join('|')+')\\.([1-9]\\d{0,4})\\.json$');
const fields = ['requests','prompt','written','reused','decode_ms'];
const valid = (x,i) => Number.isFinite(x) && x >= 0 && x < 1e15 && (i===4 || Number.isSafeInteger(x));
const cli = new Set(['agy','claude','codex','omp']);
const quotaSources = new Map([['claude','claude'],['codex','codex'],['opencode','omp'],['gemini','agy']]);
export function openHistory(dir=directory) {
  fs.mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(path.join(dir,'history.sqlite'));
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS events(ts INTEGER, source TEXT, port INTEGER, n INTEGER, input INTEGER, output INTEGER, reused INTEGER, ms REAL, kind TEXT);
    CREATE INDEX IF NOT EXISTS bytime ON events(ts);
    CREATE TABLE IF NOT EXISTS cursors(name TEXT PRIMARY KEY, since REAL, n INTEGER, input INTEGER, output INTEGER, reused INTEGER, ms REAL);
    CREATE TABLE IF NOT EXISTS quotas(ts INTEGER, source TEXT, window TEXT, pct REAL, PRIMARY KEY(source,window,ts));`);
  const add=db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)');
  const cursor=db.prepare('SELECT * FROM cursors WHERE name=?');
  const save=db.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?,?,?,?,?,?)');
  const quota=db.prepare('INSERT OR IGNORE INTO quotas VALUES(?,?,?,?)');
  function atomic(f) {
    db.exec('BEGIN IMMEDIATE');
    try { f(); db.exec('COMMIT'); } catch(e){db.exec('ROLLBACK');throw e;}
  }
  function observe(name,raw,ts,seed=[]) {
    const m=names.exec(name);
    if(!m || +m[2]>65535 || !Number.isSafeInteger(ts) || ts<=0) throw Error('invalid source');
    const source=m[1], port=+m[2], values=fields.map(k=>raw[k]);
    if(!values.every(valid) || raw.reused>raw.prompt || !Number.isFinite(raw.since) || raw.since<=0) throw Error('invalid totals');
    atomic(()=>{
      const prev=cursor.get(name);
      const old=prev ? [prev.n,prev.input,prev.output,prev.reused,prev.ms] : [];
      const reset=!prev || prev.since!==raw.since || values.some((v,i)=>v<old[i]);
      const diff=values.map((v,i)=>reset?v:v-old[i]);
      if(!reset && !diff.some(Boolean)) return;
      if(seed.length && !prev) {
        if(seed.length!==raw.requests || !seed.every(r=>Number.isSafeInteger(r.ts) && r.ts>=raw.since*1000 && r.ts<=ts &&
            [r.input,r.output,r.reused].every(valid) && r.reused<=r.input && valid(r.ms,4)) ||
            ['input','output','reused'].some((k,i)=>seed.reduce((s,r)=>s+r[k],0)!==values[i+1])) throw Error('seed mismatch');
        for(const r of seed) add.run(r.ts,source,port,1,r.input,r.output,r.reused,r.ms,'import');
      } else if(diff[0]>0) {
        add.run(ts,source,port,...diff,reset && prev?'reset':diff[0]>1?'batch':'local');
      } else if(!reset) throw Error('invalid delta');
      save.run(name,raw.since,...values);
    });
  }
  const seen=new Map();
  let issues=0;
  function scan() {
    issues=0;
    for(const name of fs.readdirSync(dir)){
      if(!names.test(name)) continue;
      try {
        const f=path.join(dir,name), st=fs.lstatSync(f);
        if(!st.isFile() || st.size>8192) throw Error('invalid file');
        const tag=st.mtimeMs+':'+st.size+':'+st.ino;
        if(seen.get(name)===tag)continue;
        observe(name,JSON.parse(fs.readFileSync(f,'utf8')),Math.floor(st.mtimeMs));
        seen.set(name,tag);
      } catch {issues++;}
    }
  }
  function recordQuota(rows){
    for(const row of rows) {
      const source=quotaSources.get(row.id);
      if(!source||row.status!=='ok'||row.lookupFailed||!Number.isSafeInteger(row.checkedAt)) continue;
      for(const l of row.limits){
        if(!/^(5시간|주간|월간|사용 한도|\d{1,8}분)$/.test(l.title)||!Number.isFinite(l.usedPct)||l.usedPct<0||l.usedPct>100) continue;
        quota.run(row.checkedAt,source,l.title,l.usedPct);
      }
    }
  }
  function recordCLI(source,r){
    if(!cli.has(source) || ![r.input,r.output,r.reused].every(valid) || r.reused>r.input) throw Error('invalid CLI event');
    add.run(Date.now(),source,0,1,r.input,r.output,r.reused,0,r.countOnly?'count':'cli');
  }
  function report(){
    const aggregate=db.prepare(`SELECT source,port,strftime('%Y-%m-%d',ts/1000,'unixepoch','+9 hours') AS day,
      sum(n) n,sum(input) input,sum(output) output,sum(reused) reused,sum(ms) ms,
      sum(CASE WHEN kind='count' THEN n ELSE 0 END) missing
      FROM events GROUP BY source,port,day ORDER BY day DESC`).all();
    const latest=['port>0','port=0'].flatMap(where=>db.prepare('SELECT * FROM events WHERE '+where+' ORDER BY ts DESC,rowid DESC LIMIT 500').all());
    const quotas=db.prepare('SELECT * FROM quotas ORDER BY ts DESC LIMIT 1200').all();
    return {aggregate,latest,quotas,issues,now:Date.now()};
  }
  return {observe,scan,recordQuota,recordCLI,report,close:()=>db.close()};
}
