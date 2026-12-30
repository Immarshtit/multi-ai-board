// AI 사용량 조회. CLI 원문은 파싱에만 쓰고 상태와 로그에는 고정 문구와 숫자만 보낸다.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCAL_MODELS } from './models.mjs';

const WINDOWS = process.platform === 'win32';
const TIMEOUT = 30_000;
const STALE = 30 * 60_000;
const OUTPUT_LIMIT = 256 * 1024;
const LOGIN = /\b(?:not (?:logged|signed) in|unauthenticated|(?:login|sign[- ]in|authentication) required|please (?:log in|sign in)|401 unauthorized)\b|(?:claude auth login|run \/login)/i;
const clean = (s) => stripVTControlCharacters(s).replace(/[\w.+%'-]+@[\w.-]+\.[a-z]{2,}/gi, '[이메일]');
const noData = (status, note) => ({ status, note, limits: [] });
const ok = (limits, note = '') => ({ status: 'ok', limits, note });
const OPENCODE_WINDOWS = [['rolling-5h', '5시간'], ['weekly', '주간'], ['monthly', '월간']];

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (!WINDOWS) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    return;
  }
  const system = process.env.SystemRoot || 'C:\\Windows';
  let kill;
  try {
    kill = spawn(path.join(system, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore'
    });
  } catch { child.kill(); return; }
  kill.on('error', () => child.kill());
  kill.on('exit', (code) => { if (code !== 0 && child.exitCode === null && child.signalCode === null) child.kill(); });
}

function run(exe, args, { cwd, conversation } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, args, { cwd, shell: false, windowsHide: true, detached: !WINDOWS }); }
    catch (error) { resolve({ stdout: '', stderr: '', failure: error.code }); return; }
    let stdout = '', stderr = '', bytes = 0, reply, failure, closeTimer;
    const stop = (reason) => {
      if (failure) return;
      failure = reason;
      killTree(child);
      // 부모가 먼저 끝나고 후손이 파이프를 쥔 경우에도 조회는 제시간에 끝난다.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => stop('timeout'), TIMEOUT);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');

    child.on('error', (error) => { failure ??= error.code; });
    child.stdin.on('error', () => {}); // 자식이 먼저 끝날 수 있다
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (failure || reply !== undefined) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > OUTPUT_LIMIT) return stop('output');
      stdout += chunk;
      if (!conversation) return;
      let next;
      while ((next = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, next);
        stdout = stdout.slice(next + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        reply = conversation.receive(message, send);
        if (reply === undefined) continue;
        child.stdin.end();
        closeTimer = setTimeout(() => killTree(child), 500);
        break;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (failure || reply !== undefined) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > OUTPUT_LIMIT) return stop('output');
      stderr += chunk;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(closeTimer);
      resolve({ code, stdout: clean(stdout), stderr: clean(stderr), reply, failure });
    });
    if (conversation) send(conversation.initial);
    else child.stdin.end();
  });
}

function cliError(result, name) {
  const reason = {
    ENOENT: '실행 파일 없음', EACCES: '실행 권한 없음', EPERM: '실행 권한 없음',
    timeout: '응답 시간 초과', output: '출력 크기 초과'
  }[result.failure];
  return noData('error', `${name} ${reason ?? '사용량 조회 실패'}`);
}

function parseOpenCode(text, now) {
  const titles = { '5 hour': '5시간', weekly: '주간', monthly: '월간' };
  const limits = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/\b(5[- ]hour|weekly|monthly)\s+limit\b.*?(\d+(?:\.\d+)?)\s*%\s*used\b(?:.*?resets?\s+in\s+(.+))?/i);
    if (!match) continue;
    const title = titles[match[1].toLowerCase().replace('-', ' ')];
    const units = { d: 864e5, h: 36e5, m: 60e3, s: 1000 };
    let resetAfter = 0;
    for (const [, n, unit] of (match[3] ?? '').matchAll(/(\d+)\s*([dhms])/gi)) resetAfter += Number(n) * units[unit.toLowerCase()];
    limits.set(title, { title, usedPct: Number(match[2]), resetsAt: resetAfter ? now + resetAfter : null });
  }
  return Object.values(titles).flatMap((title) => limits.has(title) ? [limits.get(title)] : []);
}

function parseOpenCodeReport(json) {
  const reports = Array.isArray(json) ? json : json?.reports;
  if (!Array.isArray(reports)) return null;
  const report = reports.filter((r) => r?.provider === 'opencode-go' && Array.isArray(r.limits))
    .sort((a, b) => (b.fetchedAt || 0) - (a.fetchedAt || 0))[0];
  if (!report) return null;
  const limits = [];
  for (const [id, title] of OPENCODE_WINDOWS) {
    const limit = report.limits.find((row) => row?.id === id);
    const usedPct = limit?.amount?.unit === 'percent' ? limit.amount.used : null;
    if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) return null;
    const reset = limit.window?.resetsAt;
    limits.push({ title, usedPct, resetsAt: Number.isFinite(reset) ? reset : null });
  }
  return { ...ok(limits), checkedAt: Number.isFinite(report.fetchedAt) && report.fetchedAt > 0 ? report.fetchedAt : undefined };
}

async function openCodeUsage() {
  const exe = WINDOWS && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'omp', 'omp.exe') : 'omp';
  const result = await run(exe, ['usage', '--provider', 'opencode-go', '--json', '--redact', '--no-extensions']);
  if (result.failure) return cliError(result, 'omp');
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* 글자 출력 호환 */ }
  if (result.code === 0) {
    const report = parseOpenCodeReport(json);
    if (report) return report;
  }
  const limits = parseOpenCode(result.stdout, Date.now());
  if (result.code === 0 && limits.length) return ok(limits);
  if (LOGIN.test(result.stdout + '\n' + result.stderr)) return noData('login', 'omp에서 OpenCode Go 로그인 필요');
  return result.code !== 0 ? cliError(result, 'omp') : noData('error', 'OpenCode Go 한도를 읽을 수 없음');
}

// Free-resource thresholds for starting a local model (override with BOARD_LOCAL_VRAM_GB / BOARD_LOCAL_RAM_GB).
const envNum = (name, d) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : d; };
const LOCAL_VRAM_GB = envNum('BOARD_LOCAL_VRAM_GB', 12);
const LOCAL_RAM_GB = envNum('BOARD_LOCAL_RAM_GB', 40);

function localPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(1500, () => done(false));
    socket.once('error', () => done(false));
    socket.once('connect', () => done(true));
  });
}

// A local OpenAI-compatible server counts as ready when GET /health answers 200 and,
// if it reports a model name, that name matches the registry entry.
async function localStatus(port, model) {
  if (!await localPortOpen(port)) return 'off';
  try {
    const response = await fetch('http://127.0.0.1:'+port+'/health', { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    let info = {};
    try { info = await response.json(); } catch { /* 본문이 JSON 이 아니어도 된다 */ }
    if (response.ok && info?.loaded !== false && (info?.model === undefined || info.model === model)) return 'ready';
  } catch { /* 포트는 열렸고 /health는 확인하지 못함 */ }
  return 'unhealthy';
}

async function localUsage() {
  const [gpu, ...states] = await Promise.all([
    run(WINDOWS ? 'nvidia-smi.exe' : 'nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits']),
    ...LOCAL_MODELS.map((m) => localStatus(m.port, m.id))
  ]);
  const free = gpu.stdout.trim().split(/\r?\n/).find((row) => /^\d+$/.test(row.trim()));
  const ramBytes = os.freemem();
  const vramMiB = gpu.code === 0 && free !== undefined ? Number(free) : null;
  const ramGiB = ramBytes / 1024 ** 3;
  const readyAt = states.indexOf('ready');
  const running = readyAt !== -1;
  const enoughVram = vramMiB !== null && vramMiB >= LOCAL_VRAM_GB * 1024;
  const enoughRam = ramGiB >= LOCAL_RAM_GB;
  const canStart = states.every((s) => s === 'off') && enoughVram && enoughRam;
  const resource = { running, canStart, vramFreeGB: vramMiB === null ? null : Math.floor(vramMiB / 1024 * 100) / 100,
    vramNeedGB: LOCAL_VRAM_GB, ramFreeGB: Math.floor(ramGiB * 100) / 100, ramNeedGB: LOCAL_RAM_GB };
  if (vramMiB === null) return { ...cliError(gpu, 'nvidia-smi'), resource };
  if (running) return { ...ok([], `${LOCAL_MODELS[readyAt].label} · ${LOCAL_MODELS[readyAt].port}`), resource };
  if (states.includes('unhealthy')) return { ...noData('error', '로컬 모델 로딩 중 또는 포트 확인 필요'), resource };
  if (canStart) return { ...ok([], '로컬 모델 기준 VRAM·RAM 여유 충족'), resource };
  const shortage = [!enoughVram && 'VRAM', !enoughRam && 'RAM'].filter(Boolean).join('·');
  return { ...ok([], `${shortage} 여유 부족`), resource };
}

// Bloom (MIT), ClaudeUsage.cs의 사용량 줄·초기화 시각 형식을 참고했다.
function claudeReset(text, now) {
  if (!text) return null;
  const utc = /\(\s*UTC\s*\)/i.test(text);
  const match = text.replace(/\([^)]*\)/g, '').trim()
    .match(/^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (!match) return null;
  const [, month, day, hour, minute = '0', meridiem] = match;
  const reset = new Date(now);
  reset[utc ? 'setUTCHours' : 'setHours'](Number(hour) % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0), Number(minute), 0, 0);
  if (!month) {
    if (+reset < now - 60_000) reset[utc ? 'setUTCDate' : 'setDate'](reset[utc ? 'getUTCDate' : 'getDate']() + 1);
  } else {
    const index = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(month.toLowerCase());
    if (index === -1) return null;
    reset[utc ? 'setUTCMonth' : 'setMonth'](index, Number(day));
    if (+reset < now - 3 * 864e5) reset[utc ? 'setUTCFullYear' : 'setFullYear'](reset[utc ? 'getUTCFullYear' : 'getFullYear']() + 1);
  }
  return +reset;
}

function parseClaude(text, now) {
  const limits = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^(current session|5[- ]?hour|current week(?:\s*\(all models\))?):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*[·•–-]\s*resets?\s+(.+))?\s*$/i);
    if (!match) continue;
    const title = /week/i.test(match[1]) ? '주간' : '5시간';
    limits.set(title, { title, usedPct: Number(match[2]), resetsAt: claudeReset(match[3], now) });
  }
  return [...limits.values()];
}

async function claudeUsage() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-board-claude-'));
  try {
    const settings = path.join(dir, 'settings.json');
    await fs.writeFile(settings, '{"disableAllHooks":true}');
    const result = await run(WINDOWS ? 'claude.exe' : 'claude', ['-p', '/usage', '--output-format', 'json',
      '--no-session-persistence', '--strict-mcp-config', '--settings', settings], { cwd: dir });
    if (result.failure) return cliError(result, 'Claude CLI');
    let json;
    try { json = JSON.parse(result.stdout); } catch { /* 로그인 안내가 일반 텍스트일 수 있다 */ }
    if ((json?.num_turns ?? 0) !== 0 || (json?.total_cost_usd ?? 0) !== 0) {
      return noData('error', 'Claude CLI 0턴·0비용이 아니어서 무시함');
    }
    const limits = parseClaude(typeof json?.result === 'string' ? json.result : result.stdout, Date.now());
    if (!limits.length) {
      if (LOGIN.test(result.stdout + '\n' + result.stderr)) return noData('login', '터미널에서 claude auth login 필요');
      return result.code !== 0 ? cliError(result, 'Claude CLI') : noData('error', 'Claude 한도를 읽을 수 없음');
    }
    if (result.code !== 0 || json?.num_turns !== 0 || json?.total_cost_usd !== 0) {
      return noData('error', 'Claude CLI 0턴·0비용 미확인');
    }
    return ok(limits);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function codexExecutable() {
  if (!WINDOWS) return 'codex';
  const paths = (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter).map((p) => p.trim().replace(/^"|"$/g, ''));
  const npmPaths = new Set(paths.filter((p) => path.isAbsolute(p)));
  if (process.env.APPDATA) npmPaths.add(path.join(process.env.APPDATA, 'npm'));
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const candidates = [];
  for (const dir of npmPaths) {
    candidates.push(path.join(dir, 'codex.exe'));
    const scope = path.join(dir, 'node_modules', '@openai');
    const pkg = path.join(scope, 'codex');
    for (const base of [path.join(pkg, 'node_modules', '@openai', `codex-win32-${arch}`), path.join(scope, `codex-win32-${arch}`), pkg]) {
      for (const folder of ['bin', 'codex', '']) candidates.push(path.join(base, 'vendor', target, folder, 'codex.exe'));
    }
  }
  let accessError;
  for (const candidate of candidates) {
    try { if ((await fs.stat(candidate)).isFile()) return candidate; }
    catch (error) { if (error.code === 'EACCES' || error.code === 'EPERM') accessError = error; }
  }
  if (accessError) throw accessError;
  return null;
}

function parseCodex(snapshot) {
  const limits = [];
  for (const window of [snapshot?.primary, snapshot?.secondary]) {
    if (!Number.isFinite(window?.usedPercent)) continue;
    const mins = window.windowDurationMins;
    const title = mins === 300 ? '5시간' : mins === 10080 ? '주간' : Number.isFinite(mins) && mins > 0 ? `${mins}분` : '사용 한도';
    limits.push({ title, usedPct: window.usedPercent, resetsAt: Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null });
  }
  return limits;
}

async function codexUsage() {
  let exe;
  try { exe = await codexExecutable(); }
  catch (error) { return cliError({ failure: error.code }, 'Codex CLI'); }
  if (!exe) return noData('error', 'Codex CLI 실행 파일 없음');
  // Bloom (MIT), CodexUsage.cs의 앱 서버 초기화·한도 요청 순서를 참고했다.
  const result = await run(exe, ['app-server'], { conversation: {
    initial: { id: 0, method: 'initialize', params: { clientInfo: { name: 'ai_board', version: '1' } } },
    receive(msg, send) {
      if (msg?.id === 1 || (msg?.id === 0 && msg.error)) return msg;
      if (msg?.id === 0 && msg.result) {
        send({ method: 'initialized' });
        send({ id: 1, method: 'account/rateLimits/read' });
      }
      return undefined;
    }
  } });
  const rpc = result.reply;
  const limits = parseCodex(rpc?.result?.rateLimits ?? rpc?.result?.rateLimitsByLimitId?.codex);
  if (limits.length) return ok(limits);
  if (LOGIN.test(result.stderr + '\n' + clean(String(rpc?.error?.message ?? '')))) {
    return noData('login', '터미널에서 Codex 로그인 필요');
  }
  return cliError(result, 'Codex CLI');
}

async function agyExecutable() {
  if (!WINDOWS) return 'agy';
  const paths = (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter).map((p) => p.trim().replace(/^"|"$/g, ''));
  const candidates = paths.filter((p) => path.isAbsolute(p)).map((p) => path.join(p, 'agy.exe'));
  if (process.env.LOCALAPPDATA) candidates.unshift(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));

  let accessError;
  for (const candidate of new Set(candidates)) {
    try { if ((await fs.stat(candidate)).isFile()) return candidate; }
    catch (error) { if (error.code === 'EACCES' || error.code === 'EPERM') accessError = error; }
  }
  if (accessError) throw accessError;
  return null;
}

const AGY_WINDOWS = [['5h', '5시간'], ['weekly', '주간']];
const AGY_LOGIN = /^\s*LOGIN(?:_REQUIRED)?\s*$/im;

function agyLimits(groups, name) {
  if (!Array.isArray(groups)) return [];
  const group = groups.find((row) => {
    const label = row?.name ?? row?.display_name ?? row?.label ?? row?.title;
    return typeof label === 'string' && label.toLowerCase() === name;
  });
  if (!Array.isArray(group?.buckets)) return [];

  const limits = [];
  for (const [window, title] of AGY_WINDOWS) {
    const bucket = group.buckets.find((row) => row?.window === window);
    const remaining = bucket?.remaining_fraction;
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
    const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : bucket.reset_time;
    limits.push({ title, usedPct: Number(((1 - remaining) * 100).toFixed(2)),
      resetsAt: Number.isFinite(reset) && reset > 0 && reset <= 8.64e15 ? reset : null });
  }
  return limits;
}

export async function agyUsage() {
  let exe;
  try { exe = await agyExecutable(); }
  catch (error) { return cliError({ failure: error.code }, 'Antigravity CLI'); }
  if (!exe) return cliError({ failure: 'ENOENT' }, 'Antigravity CLI');
  const result = await run(exe, ['usage', '--json']);
  if (result.failure) return cliError(result, 'Antigravity CLI');

  let data;
  try { data = JSON.parse(result.stdout); } catch { /* 로그인 안내는 일반 텍스트일 수 있다 */ }
  const groups = data?.command?.data?.groups;
  const zeroUsage = data?.num_turns === 0 && data?.usage?.total_tokens === 0;
  const loginStatus = typeof data?.status === 'string' && AGY_LOGIN.test(data.status);
  if (result.code === 0 && zeroUsage && !loginStatus) {
    const limits = agyLimits(groups, 'gemini models');
    if (limits.length === AGY_WINDOWS.length) {
      return { ...ok(limits), subLimits: agyLimits(groups, 'claude and gpt models') };
    }
  }

  const output = result.stdout + '\n' + result.stderr;
  if (loginStatus || AGY_LOGIN.test(output) || LOGIN.test(output) || /\b(?:not authenticated|run agy login)\b|로그인/i.test(output)) {
    return noData('login', '터미널에서 Antigravity CLI 로그인 필요');
  }
  if (result.code !== 0) return cliError(result, 'Antigravity CLI');
  if (data && !zeroUsage) return noData('error', 'Antigravity CLI 0턴·0토큰 미확인');
  return noData('error', 'Antigravity 한도를 읽을 수 없음');
}

const SERVICES = [
  ['claude', 'Claude Pro', claudeUsage],
  ['codex', 'ChatGPT Plus (Codex)', codexUsage],
  ['opencode', 'OpenCode Go (DeepSeek)', openCodeUsage],
  ['local', '로컬 모델', localUsage],
  ['gemini', 'Gemini AI Pro (Antigravity)', agyUsage]
];

const HANDOFF_SERVICES = [['claude', 'Claude'], ['codex', 'Codex'], ['opencode', 'DeepSeek'], ['gemini', 'Gemini']];
const resetClock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const resetDate = new Intl.DateTimeFormat('en-US', { month: 'numeric', day: 'numeric' });

export function describeQuotaHandoff(rows, handoffPct, now) {
  const threshold = Number.isFinite(handoffPct) && handoffPct > 0 && handoffPct <= 100 ? handoffPct : 90;
  const available = [];
  const exceeded = [];
  const excluded = [];

  for (const [index, [id, name]] of HANDOFF_SERVICES.entries()) {
    const row = rows.find((item) => item.id === id);
    if (!row) continue;
    const limits = row.limits.filter((limit) => Number.isFinite(limit.usedPct));
    if (row.lookupFailed || !['ok', 'stale'].includes(row.status) || !limits.length) {
      excluded.push(name);
      continue;
    }

    const highest = limits.reduce((max, limit) => limit.usedPct > max.usedPct ? limit : max);
    const stale = row.status === 'stale' ? ' (오래된 값)' : '';
    if (highest.usedPct < threshold) {
      available.push({ index, name, stale });
      continue;
    }

    const reset = Math.max(0, ...limits.filter((limit) => limit.usedPct >= threshold && Number.isFinite(limit.resetsAt))
      .map((limit) => limit.resetsAt));
    const date = reset && Math.abs(reset - now) > 864e5 ? `${resetDate.format(reset)} ` : '';
    const release = reset ? ` (${date}${resetClock.format(reset)} 풀림)` : '';
    exceeded.push({ index, name, detail: `${name} ${highest.title} ${highest.usedPct}%${release}${stale}` });
  }

  const note = excluded.length ? `· ${excluded.join('·')} 조회 실패로 제외` : '';
  if (!exceeded.length) return note ? { message: '', detail: '', note } : null;

  const next = available.find((item) => item.index > exceeded[0].index);
  const single = exceeded.length === 1;
  const summary = single ? exceeded[0].detail : `${exceeded.map((item) => item.name).join('·')} 한도 도달`;
  const details = single ? [] : exceeded.map((item) => item.detail);
  let message;
  if (next) {
    const action = single && exceeded[0].name === 'Codex' ? 'Codex 몫은' : '새 일은';
    message = `${summary} — ${action} ${next.name}로 넘기세요`;
    if (next.stale) details.push(`${next.name} 가용 한도${next.stale}`);
  } else {
    const localRow = rows.find((row) => row.id === 'local');
    const canUseLocal = localRow && !localRow.lookupFailed && ['ok', 'stale'].includes(localRow.status)
      && (localRow.resource?.running || localRow.resource?.canStart);
    const fallback = canUseLocal ? '로컬 모델 이용' : '한도 초기화 대기';
    const allExceeded = exceeded.length === HANDOFF_SERVICES.length;
    message = `${allExceeded ? '자동 조회 한도 모두 도달' : summary} — ${fallback}`;
    if (canUseLocal && localRow.status === 'stale') details.push('로컬 모델 자원 (오래된 값)');
  }
  return { message, detail: details.join(' · '), note };
}

export function createUsageCollector(log, services = SERVICES) {
  const successes = new Map();
  let latest = [], pending;

  async function collect() {
    const rows = [];
    for (const [id, name, read] of services) {
      let result;
      try { result = await read(); } catch { result = noData('error', '사용량 확인 중 오류'); }
      const now = Date.now();
      const row = { id, name, ...result, checkedAt: result.status === 'manual' ? 0 : Math.min(now, result.checkedAt ?? now) };
      rows.push(row);
      const pct = row.limits.map((limit) => `${limit.usedPct}%`).join('·');
      const label = { ok: '확인', login: '로그인 필요', error: '조회 실패', manual: '수동 확인' }[row.status];
      log(`${id}: ${label}${pct ? ` (${pct})` : ''}`);
      if (id !== 'local' && id !== 'gemini') await delay(2000);
    }
    for (const row of rows) if (row.status === 'ok') successes.set(row.id, row);
    latest = rows;
  }

  return {
    refresh() {
      pending ??= collect().finally(() => { pending = undefined; });
      return pending;
    },
    snapshot(now) {
      return latest.map((row) => {
        const last = successes.get(row.id);
        if (!last) return row;
        const stale = now - last.checkedAt > STALE;
        if (row.status === 'ok') return stale ? { ...last, status: 'stale', note: '이전 확인 값' } : row;
        // 카드에는 이전 값을 남겨도 최신 조회에 실패하면 넘겨주기 판단에서 제외한다.
        return { ...last, status: stale && row.status !== 'login' ? 'stale' : row.status,
          lookupFailed: true, note: `${row.note} (이전 값)` };
      });
    }
  };
}
