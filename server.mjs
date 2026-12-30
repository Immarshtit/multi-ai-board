// Multi-AI progress board — lights each task from handoff documents and Board-Mark marks only.
// Read-only HTTP (127.0.0.1 only). It writes only under the state folder (notification log, task marks).
// Usage: node server.mjs                      (config: --config <file>, BOARD_CONFIG, or board.json next to this file)
//        node server.mjs --once               (compute once, print a table, exit)
//        node server.mjs --once --no-usage    (same, without calling any AI CLI for quotas)
//        node server.mjs --test-notify        (send one Discord test notification)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUsageCollector, describeQuotaHandoff } from './usage.mjs';
import { openHistory } from './history.mjs';
import { createLive } from './live.mjs';
import { LOCAL_MODELS } from './models.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const configArg = args.indexOf('--config');
const CONFIG_FILE = path.resolve(configArg >= 0 ? (args[configArg + 1] ?? '') : (process.env.BOARD_CONFIG || path.join(HERE, 'board.json')));
let CFG;
try { CFG = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); }
catch (e) {
  console.error(`설정 파일을 읽지 못함: ${CONFIG_FILE} (${e.code ?? 'JSON 오류'}) — board.example.json 을 board.json 으로 복사해 고치세요.`);
  process.exit(1);
}
const CONFIG_DIR = path.dirname(CONFIG_FILE);
CFG.projects ??= [];
// 프로젝트 root 는 설정 파일 기준 상대 경로도 된다
for (const pj of CFG.projects) pj.root = path.resolve(CONFIG_DIR, pj.root ?? '.');
const portArg = args.indexOf('--port');
const PORT = portArg < 0 ? CFG.port : Number(args[portArg + 1]);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('--port에는 1~65535 사이의 포트를 지정하세요.');
  process.exit(1);
}
const notificationsEnabled = !args.includes('--no-notify');
const usageInterval = (Number.isFinite(CFG.usageMinutes) && CFG.usageMinutes > 0 ? CFG.usageMinutes : 15) * 60e3;
const STATE_DIR = path.resolve(CONFIG_DIR, process.env.BOARD_STATE_DIR || CFG.stateDir || 'logs/board');
const TASKS_DIR = path.join(STATE_DIR, 'tasks');
const NOTIFIED = path.join(STATE_DIR, 'notified.json');
fs.mkdirSync(TASKS_DIR, { recursive: true });

const STALL_MS = (CFG.stallMinutes ?? 90) * 60e3;
const SCAN_MS = (CFG.autoScanDays ?? 7) * 864e5;
const HIDE_MS = (CFG.doneHideHours ?? 24) * 36e5;
const AGENTS = [...(CFG.agents ?? [])].sort((a, b) => b.length - a.length); // 긴 이름 먼저 (Claude-Opus > Claude)

// 비밀값 파일은 열지 않는다 (판정 줄 읽기용). 일반 목록 + 설정의 denyNames
const DENY_NAME = new Set(['token.txt', '.credentials.yaml', '.credentials.json', 'credentials.json', '.env', 'auth.json',
  'oauth_creds.json', 'google_accounts.json', '.netrc', 'id_rsa', 'id_ed25519',
  ...(CFG.denyNames ?? []).map((n) => String(n).toLowerCase())]);
const DENY_PART = new Set(['.omp', '.codex', '.ssh', '.gnupg', '.aws', '.gemini']);
const isDenied = (p) => {
  const l = p.toLowerCase();
  const name = path.basename(l);
  return DENY_NAME.has(name) || /^\.env(?!(?:\.(?:example|sample|template))$)/.test(name) || /token.*\.txt$/.test(name) || name.includes('credential')
    || l.split(/[\\/]/).some((part) => DENY_PART.has(part)) || /\.(pem|key|pfx|p12)$/.test(l);
};

const log = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), ...a);
const usage = createUsageCollector(log);
const safeStat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch { return d; } };

// 프로젝트 루트 안쪽인지 (실제 경로 기준)
function inside(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return null;
  try {
    const base = fs.realpathSync.native(root);
    let full = root;
    for (const part of rel.split(/[\\/]/)) {
      if (!part || part === '.') continue;
      if (part.includes(':')) return null;
      full = path.join(full, part);
      if (isDenied(full) || fs.lstatSync(full).isSymbolicLink()) return null;
    }
    const real = fs.realpathSync.native(full);
    const relative = path.relative(base, real);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
    return isDenied(real) ? null : real;
  } catch { return null; }
}

// 보고·리뷰 앞부분에서 판정 한 줄
function verdictOf(file) {
  let txt = '';
  try {
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    txt = buf.subarray(0, n).toString('utf8');
  } catch { return ''; }
  const lines = txt.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^#+\s*판정\s*$/.test(l.trim())) { // "## 판정" 다음 줄
      const nx = lines.slice(i + 1).find((x) => x.trim());
      if (nx) return clean(nx);
    }
    if (/판정\s*[:：]/.test(l) || /^-?\s*\*\*판정/.test(l.trim())) return clean(l.replace(/^.*?판정\s*[:：]?\s*/, ''));
    if (/^-?\s*(상태|결과)\s*[:：]/.test(l.trim())) return clean(l.replace(/^.*?(상태|결과)\s*[:：]\s*/, ''));
  }
  return '';
}
const clean = (s) => s.replace(/[*`#>|_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
const short = (s) => s.split(/\s+—\s+|\s+\(/)[0].trim().slice(0, 30);
const titleOf = (file) => {
  try {
    const t = fs.readFileSync(file, 'utf8').split(/\r?\n/).find((l) => l.startsWith('# '));
    return t ? clean(t.slice(2)) : '';
  } catch { return ''; }
};

// ---------- 작업 모으기 ----------
function autoTasks(pj) {
  const out = [];
  if (!pj.autoScan) return out;
  const dir = inside(pj.root, pj.autoScan);
  if (!dir) return out;
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md') && !n.startsWith('_')); } catch { return out; }
  const now = Date.now();
  for (const n of names) {
    const full = inside(pj.root, path.join(pj.autoScan, n));
    if (!full) continue;
    const st = safeStat(full);
    if (!st?.isFile()) continue;
    const opened = st.birthtimeMs || st.mtimeMs;
    if (now - opened > SCAN_MS) continue;
    const base = n.slice(0, -3);
    const agents = {};
    let id = null;
    const joint = base.match(/^(.+)-(검수|시안|조사)$/); // 여럿이 같이 받는 지시서
    if (joint) {
      id = joint[1];
      // 머리말의 "**Codex** → `handoff\review\T-1-Codex.md`" 줄
      let head;
      try { head = fs.readFileSync(full, 'utf8').split(/\r?\n/).slice(0, 25); }
      catch { continue; }
      for (const l of head) {
        const m = l.match(/\*\*([^*]+)\*\*\s*→\s*`([^`]+)`/);
        if (m) agents[m[1].trim()] = { expect: [m[2].trim()], openedAt: opened };
      }
    } else {
      const ag = AGENTS.find((a) => base.endsWith('-' + a) || base.match(new RegExp(`-${a.replace(/[-]/g, '\\-')}\\(.+\\)$`)));
      if (!ag) continue;
      id = base.slice(0, base.lastIndexOf('-' + ag));
      agents[ag] = { expect: (pj.outDirs ?? []).map((d) => path.join(d, `${id}-${ag}.md`)), openedAt: opened };
    }
    if (!id || !Object.keys(agents).length) continue;
    const key = `${pj.name}|${id}`;
    const t = out.find((x) => x.key === key);
    if (t) { Object.assign(t.agents, agents); t.openedAt = Math.max(t.openedAt, opened); }
    const title = titleOf(full).replace(/^지시서\s*/, '').replace(id, '').replace(/^[\s—\-:]+/, '');
    if (t) { if (!t.title) t.title = title; }
    else out.push({ key, project: pj.name, id, title, session: pj.session ?? '', openedAt: opened, agents, source: path.join(pj.autoScan, n) });
  }
  return out;
}

function markTasks() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(TASKS_DIR).filter((n) => n.endsWith('.json')); } catch { return out; }
  for (const n of names) {
    const j = readJson(path.join(TASKS_DIR, n), null);
    if (!j || !j.project || !j.id) continue;
    out.push({ key: `${j.project}|${j.id}`, project: j.project, id: String(j.id), title: j.title ?? '', session: j.session ?? '',
      openedAt: Date.parse(j.openedAt) || 0, closed: !!j.closed, agents: j.agents ?? {} });
  }
  return out;
}

function agentState(pj, a, openedAt, now) {
  if (a.openedAt) openedAt = a.openedAt; // 담당마다 지시서 시각이 다를 수 있다
  const r = { light: 'red', label: '대기', verdict: '', file: '', note: a.note ?? '', mark: a.mark ?? null };
  for (const rel of a.expect ?? []) {
    const f = inside(pj.root, rel); if (!f) continue;
    const st = safeStat(f);
    if (st && st.mtimeMs >= openedAt - 60e3) { r.light = 'green'; r.label = '완료'; r.file = rel; r.verdict = short(verdictOf(f)); r.at = st.mtimeMs; return r; }
  }
  const markAt = Date.parse(a.markAt ?? '') || 0;
  if (a.mark === 'done') { r.light = 'green'; r.label = '완료(표시)'; r.at = markAt; return r; }
  if (a.mark === 'blocked') { r.light = 'amber'; r.label = '막힘'; r.at = markAt; return r; }
  const last = Math.max(openedAt, markAt);
  if (a.mark === 'working') r.label = '작업 중';
  if (now - last > STALL_MS) { r.light = 'amber'; r.label = a.mark === 'working' ? '작업 중 · 멈춤?' : '멈춤?'; }
  r.idleMin = Math.round((now - last) / 60e3);
  return r;
}

function compute() {
  const now = Date.now();
  const byKey = new Map();
  for (const pj of CFG.projects) for (const t of autoTasks(pj)) byKey.set(t.key, t);
  for (const m of markTasks()) {
    const t = byKey.get(m.key);
    if (!t) { byKey.set(m.key, m); continue; }
    // 자동 작업에 표시가 붙은 경우: 담당별로 합친다 (표시가 이긴다, 기대 파일은 합집합)
    for (const [ag, v] of Object.entries(m.agents)) {
      const base = t.agents[ag] ?? { expect: [] };
      t.agents[ag] = { ...base, ...v, expect: [...new Set([...(base.expect ?? []), ...(v.expect ?? [])])] };
    }
    if (m.closed) t.closed = true;
    if (m.title) t.title = m.title;
    if (m.session) t.session = m.session;
  }
  const projects = [];
  for (const pj of CFG.projects) {
    const tasks = [];
    for (const t of byKey.values()) {
      if (t.project !== pj.name || t.closed) continue;
      const agents = Object.entries(t.agents).map(([name, a]) => ({ name, ...agentState(pj, a, t.openedAt, now) }));
      if (!agents.length) continue;
      const allGreen = agents.every((a) => a.light === 'green');
      const light = allGreen ? 'green' : agents.some((a) => a.light === 'amber') ? 'amber' : 'red';
      const doneAt = allGreen ? Math.max(...agents.map((a) => a.at || 0)) : 0;
      tasks.push({ key: t.key, id: t.id, title: t.title, session: t.session, openedAt: t.openedAt, light, doneAt,
        old: allGreen && now - doneAt > HIDE_MS, agents, source: t.source ?? '' });
    }
    tasks.sort((a, b) => (a.old - b.old) || ({ amber: 0, red: 1, green: 2 }[a.light] - { amber: 0, red: 1, green: 2 }[b.light]) || b.openedAt - a.openedAt);
    projects.push({ name: pj.name, tasks });
  }
  const usageRows = usage.snapshot(now);
  return { at: now, stallMinutes: CFG.stallMinutes ?? 90, projects, usage: usageRows,
    quotaHandoff: describeQuotaHandoff(usageRows, CFG.handoffPct, now) };
}

// ---------- 디스코드 ----------
function webhookUrl() {
  let u = '';
  for (const e of CFG.webhookEnv ?? []) if (process.env[e]) { u = process.env[e].trim(); break; }
  if (!u && CFG.webhookFile) { try { u = fs.readFileSync(CFG.webhookFile, 'utf8').trim(); } catch { /* 없음 */ } }
  if (!u) return null;
  return /^https:\/\/((ptb\.|canary\.)?discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(u) ? u : 'BAD';
}
async function notify(text) {
  const u = webhookUrl();
  if (!u) { log('디스코드: 웹훅이 설정되지 않아 건너뜀 —', text); return false; }
  if (u === 'BAD') { log('디스코드: 웹훅 주소 모양이 discord.com/api/webhooks/… 가 아니라 보내지 않음'); return false; }
  try {
    const res = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text.slice(0, 1900), allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(10e3) });
    log(`디스코드: ${res.ok ? '보냄' : '실패 (상태 ' + res.status + ')'} — ${text.split('\n')[0]}`);
    return res.ok;
  } catch (e) { log('디스코드: 보내기 실패 —', e.name); return false; }
}

let notified = readJson(NOTIFIED, null);
function checkDone(state, seed) {
  if (!notificationsEnabled) return;
  const first = notified === null;
  if (first) notified = {};
  let changed = false;
  for (const p of state.projects) for (const t of p.tasks) {
    const k = `${t.key}|${t.openedAt}`;
    if (t.light !== 'green' || notified[k]) continue;
    notified[k] = new Date().toISOString(); changed = true;
    if (seed || first) continue; // 처음 켤 때 이미 끝난 것은 알리지 않는다
    const who = t.agents.map((a) => `${a.name}${a.verdict ? ' (' + a.verdict + ')' : ''}`).join(', ');
    notify(`🟢 [${p.name}] ${t.id} 모두 완료 — ${t.title || ''}\n${who}\n사용자 조율 차례입니다.`);
  }
  if (changed) { try { fs.writeFileSync(NOTIFIED, JSON.stringify(notified, null, 1)); } catch (e) { log('알림 기록 저장 실패', e.code); } }
}

const aboveUsageAlert = new Set();
async function checkUsageAlerts(rows) {
  const threshold = CFG.usageAlertPct;
  if (!notificationsEnabled || !Number.isFinite(threshold) || threshold <= 0 || threshold > 100) return;
  for (const row of rows) {
    if (row.status !== 'ok') continue;
    for (const limit of row.limits) {
      const key = `${row.id}|${limit.title}`;
      if (limit.usedPct < threshold) { aboveUsageAlert.delete(key); continue; }
      if (aboveUsageAlert.has(key)) continue;
      if (await notify(`⚠️ ${row.name} ${limit.title} 사용량 ${limit.usedPct}% (알림 기준 ${threshold}%)`)) {
        aboveUsageAlert.add(key);
      }
    }
  }
}

// ---------- 실행 ----------
if (args.includes('--test-notify')) {
  const ok = await notify('🔔 진행판 시험 알림입니다.');
  process.exit(ok ? 0 : 1);
}
if (args.includes('--once')) {
  if (!args.includes('--no-usage')) await usage.refresh();
  const s = compute();
  for (const p of s.projects) {
    console.log(`== ${p.name}`);
    for (const t of p.tasks) console.log(`  [${t.light}] ${t.id} ${t.title.slice(0, 40)} — ` + t.agents.map((a) => `${a.name}:${a.label}${a.verdict ? '(' + a.verdict + ')' : ''}`).join(' · ') + (t.old ? ' (지난 일)' : ''));
  }
  process.exit(0);
}

const live = createLive();
const widget = fs.readFileSync(path.join(HERE,'live.html'),'utf8');
const modelsJson = JSON.stringify(LOCAL_MODELS).replace(/</g, '\\u003c');
const page = file => fs.readFileSync(path.join(HERE,file),'utf8').replace('<!-- live-models -->',()=>widget)
  .replaceAll('/*BOARD_MODELS*/[]',()=>modelsJson);
const PAGE = page('page.html');
const HISTORY_PAGE = page('history.html');
let history;
function sampleHistory() {
  try { history ??= openHistory(); history.scan(); }
  catch { history?.close(); history = null; log('사용 기록 저장소를 확인하세요'); }
}
let state = compute();
checkDone(state, true);
let stateJson = JSON.stringify(state);
const clients = new Set();

function refresh() {
  const s = compute();
  checkDone(s, false);
  const j = JSON.stringify({ ...s, at: 0 });
  if (j === JSON.stringify({ ...state, at: 0 })) { state = s; stateJson = JSON.stringify(s); return; }
  state = s; stateJson = JSON.stringify(s);
  for (const c of clients) c.write(`data: ${stateJson}\n\n`);
}
let timer = null;
const kick = () => { clearTimeout(timer); timer = setTimeout(refresh, 400); };
const watchDirs = new Set([TASKS_DIR]);
for (const pj of CFG.projects) {
  for (const rel of pj.watch ?? [pj.autoScan, ...(pj.outDirs ?? [])].filter(Boolean)) {
    const dir = inside(pj.root, rel);
    if (dir) watchDirs.add(dir);
  }
}
for (const d of watchDirs) {
  try { fs.watch(d, { recursive: true }, (_e, f) => { if (!f || /\.(md|json)$/i.test(f)) kick(); }); }
  catch (e) { log('감시 못 함:', d, e.code); }
}
setInterval(refresh, 30e3); // 멈춤 판정은 시간으로 바뀌므로

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/^\/board(?=\/|$)/, '') || '/';
  const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
  if (req.method !== 'GET') { res.writeHead(405, sec); return res.end(); }
  const usageRoute = ['/usage', '/api/usage', '/api/live'].includes(p);
  if (usageRoute || ['/state', '/api/state', '/events'].includes(p)) {
    const host = req.headers.host;
    if (!['127.0.0.1:'+PORT, 'localhost:'+PORT].includes(host)
        || req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-forwarded-host']
        || (usageRoute && u.pathname !== p) || (p !== '/usage' && req.headers['sec-fetch-site'] === 'cross-site')) {
      res.writeHead(403,sec); return res.end();
    }
  }
  if (usageRoute) {
    if (p === '/api/live') {
      if (Object.keys(req.headers).some(k=>/^(?:forwarded|via|x-real-ip|x-forwarded)/.test(k)) ||
          !['same-origin','none',undefined].includes(req.headers['sec-fetch-site'])) {
        res.writeHead(403,sec);return res.end();
      }
      live().then(data=>{
        res.writeHead(200,{...sec,'content-type':'application/json; charset=utf-8','cross-origin-resource-policy':'same-origin'});
        res.end(JSON.stringify(data));
      }).catch(()=>{res.writeHead(503,sec);res.end()});
      return;
    }
    if (p === '/usage') {
      res.writeHead(200,{...sec,'content-type':'text/html; charset=utf-8',
        'content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'"});
      return res.end(HISTORY_PAGE);
    }
    try {
      const body=JSON.stringify(history.report());
      res.writeHead(200,{...sec,'content-type':'application/json; charset=utf-8'});
      return res.end(body);
    } catch { res.writeHead(503,sec); return res.end(); }
  }
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { ...sec, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:" });
    return res.end(PAGE);
  }
  if (p === '/api/state') { res.writeHead(200, { ...sec, 'content-type': 'application/json; charset=utf-8' }); return res.end(stateJson); }
  if (p === '/events') {
    res.writeHead(200, { ...sec, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
    res.write(`retry: 5000\ndata: ${stateJson}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  res.writeHead(404, sec); res.end();
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`포트 ${PORT} 를 이미 쓰는 중 — 진행판이 이미 떠 있을 수 있음. 끝냄.`);
  else console.error('서버 오류:', e.code);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  sampleHistory();
  setInterval(sampleHistory, 1500);
  const w = notificationsEnabled ? webhookUrl() : null;
  log(`진행판: http://127.0.0.1:${PORT}/  (멈춤 기준 ${CFG.stallMinutes}분, 디스코드 ${w === 'BAD' ? '주소 모양 이상' : w ? '설정됨' : '없음'}, 감시 폴더 ${watchDirs.size}개)`);
  let updatingUsage = false;
  const updateUsage = async () => {
    if (updatingUsage) return;
    updatingUsage = true;
    try {
      await usage.refresh();
      refresh();
      try { history?.recordQuota(state.usage); } catch { log('한도 이력 저장 실패'); }
      await checkUsageAlerts(state.usage);
    } catch { log('AI 사용량 조회 실패'); }
    finally { updatingUsage = false; }
  };
  void updateUsage();
  setInterval(updateUsage, usageInterval);
});
