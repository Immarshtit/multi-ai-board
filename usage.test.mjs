import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { agyUsage, createUsageCollector, describeQuotaHandoff } from './usage.mjs';

const WINDOWS = process.platform === 'win32';
const resetTime = '2026-12-20T15:00:00Z';
const privateMarker = 'account-marker@example.com';
const bucket = (window, remaining_fraction, reset_time = resetTime) => ({ window, remaining_fraction, reset_time });

function report() {
  return {
    status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, email: privateMarker,
    command: { data: { groups: [
      { display_name: 'Gemini Models', buckets: [bucket('weekly', 0.9275), bucket('5h', 1)] },
      { name: 'Claude and GPT models', buckets: [bucket('5h', 0), bucket('weekly', 0.5)] },
      { name: privateMarker, buckets: [bucket('5h', 0)] }
    ] } }
  };
}

const respond = (data) => ({ stdout: `\x1b[32m${JSON.stringify(data)}\x1b[0m` });

function mockAgy(t) {
  const local = path.join(os.tmpdir(), 'board-test-local');
  const bin = path.join(os.tmpdir(), 'board-test-path');
  const localExe = path.join(local, 'agy', 'bin', 'agy.exe');
  const pathExe = path.join(bin, 'agy.exe');
  const files = new Set([localExe, pathExe]);
  const replies = [];
  const calls = [];

  if (WINDOWS) {
    const env = { LOCALAPPDATA: process.env.LOCALAPPDATA, Path: process.env.Path };
    process.env.LOCALAPPDATA = local;
    process.env.Path = `"${bin}"`;
    t.after(() => {
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    t.mock.method(fs, 'stat', async (file) => {
      if (files.has(file)) return { isFile: () => true };
      throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
    });
  }

  const spawn = t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    calls.push({ exe, args, options });
    assert.ok(replies.length, 'every spawn must have a mock response');
    const { stdout = '', stderr = '', code = 0, failure } = replies.shift();
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      if (failure) child.emit('error', Object.assign(new Error(privateMarker), { code: failure }));
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return { calls, files, localExe, pathExe, replies };
}

test('official agy command projects both quota pools, preferring the local executable', async (t) => {
  const { calls, files, localExe, pathExe, replies } = mockAgy(t);
  replies.push(respond(report()), respond(report()));
  const expected = {
    status: 'ok', note: '',
    limits: [{ title: '5시간', usedPct: 0, resetsAt: Date.parse(resetTime) },
      { title: '주간', usedPct: 7.25, resetsAt: Date.parse(resetTime) }],
    subLimits: [{ title: '5시간', usedPct: 100, resetsAt: Date.parse(resetTime) },
      { title: '주간', usedPct: 50, resetsAt: Date.parse(resetTime) }]
  };
  assert.deepEqual(await agyUsage(), expected);
  files.delete(localExe);
  assert.deepEqual(await agyUsage(), expected);
  assert.deepEqual(calls.map((call) => call.exe), WINDOWS ? [localExe, pathExe] : ['agy', 'agy']);
  for (const { args, options } of calls) {
    assert.deepEqual(args, ['usage', '--json']);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
  }
});

test('agy requires explicit numeric zero and two valid Gemini windows', async (t) => {
  const { replies } = mockAgy(t);
  for (const changes of [
    { num_turns: undefined }, { num_turns: 1 }, { num_turns: '0' },
    { usage: undefined, total_tokens: 0 }, { usage: {} },
    { usage: { total_tokens: 1 } }, { usage: { total_tokens: '0' } }
  ]) {
    replies.push(respond({ ...report(), ...changes }));
    assert.deepEqual(await agyUsage(), { status: 'error', note: 'Antigravity CLI 0턴·0토큰 미확인', limits: [] });
  }
  for (const remaining of [-0.001, 1.001, '0.5', null, undefined]) {
    const data = report();
    data.command.data.groups[0].buckets[0].remaining_fraction = remaining;
    replies.push(respond(data));
    assert.deepEqual(await agyUsage(), { status: 'error', note: 'Antigravity 한도를 읽을 수 없음', limits: [] });
  }
});

test('agy handles missing optional quotas and invalid reset metadata', async (t) => {
  const { replies } = mockAgy(t);
  const data = report();
  const [main] = data.command.data.groups;
  main.buckets = [bucket('5h', 0.001, privateMarker), bucket('weekly', 0.9, 8.64e15 + 1)];
  data.command.data.groups = [main];
  replies.push(respond(data));
  assert.deepEqual(await agyUsage(), { status: 'ok', note: '',
    limits: [{ title: '5시간', usedPct: 99.9, resetsAt: null }, { title: '주간', usedPct: 10, resetsAt: null }], subLimits: [] });
});

test('agy login, missing executable and command errors expose fixed messages', async (t) => {
  const { files, replies } = mockAgy(t);
  const login = { status: 'login', note: '터미널에서 Antigravity CLI 로그인 필요', limits: [] };
  replies.push({ ...respond({ status: 'LOGIN', email: privateMarker }), code: 1 });
  assert.deepEqual(await agyUsage(), login);
  replies.push({ code: 1, stderr: `\x1b[31mPlease sign in ${privateMarker}\x1b[0m` });
  assert.deepEqual(await agyUsage(), login);
  replies.push({ ...respond(report()), code: 2, stderr: privateMarker });
  assert.deepEqual(await agyUsage(), { status: 'error', note: 'Antigravity CLI 사용량 조회 실패', limits: [] });
  replies.push({ stdout: `\x1b[31m${privateMarker}\x1b[0m` });
  assert.deepEqual(await agyUsage(), { status: 'error', note: 'Antigravity 한도를 읽을 수 없음', limits: [] });
  files.clear();
  if (!WINDOWS) replies.push({ failure: 'ENOENT' });
  assert.deepEqual(await agyUsage(), { status: 'error', note: 'Antigravity CLI 실행 파일 없음', limits: [] });
});

test('the Gemini cache retains both pools and marks failed lookups', async (t) => {
  const { replies, calls } = mockAgy(t);
  const logs = [];
  const collector = createUsageCollector((line) => logs.push(line), [['gemini', 'Gemini', agyUsage]]);
  assert.deepEqual(collector.snapshot(Date.now()), []);
  replies.push(respond(report()));
  await Promise.all([collector.refresh(), collector.refresh()]);
  assert.equal(calls.length, 1);
  const [first] = collector.snapshot(Date.now());
  const age = first.checkedAt + 30 * 60_000;
  assert.equal(collector.snapshot(age)[0].status, 'ok');
  assert.equal(collector.snapshot(age + 1)[0].status, 'stale');

  replies.push({ code: 1, stderr: privateMarker });
  await collector.refresh();
  const [failed] = collector.snapshot(age + 1);
  assert.deepEqual(failed, { ...first, status: 'stale', lookupFailed: true, note: 'Antigravity CLI 사용량 조회 실패 (이전 값)' });
  assert.equal(collector.snapshot(age)[0].status, 'error');

  replies.push(respond({ status: 'LOGIN', email: privateMarker }));
  await collector.refresh();
  assert.deepEqual(collector.snapshot(age + 1), [{ ...first, status: 'login', lookupFailed: true,
    note: '터미널에서 Antigravity CLI 로그인 필요 (이전 값)' }]);
  replies.push(respond(report()));
  await collector.refresh();
  assert.equal(collector.snapshot(Date.now())[0].lookupFailed, undefined);
  assert.deepEqual(logs, ['gemini: 확인 (0%·7.25%)', 'gemini: 조회 실패', 'gemini: 로그인 필요', 'gemini: 확인 (0%·7.25%)']);
});

const service = (id, usedPct, extra = {}) => ({ id, status: 'ok', limits: [{ title: '5시간', usedPct }], ...extra });
const localModel = { id: 'local', status: 'ok', limits: [], resource: { running: true } };

test('handoff follows provider order and uses only Gemini primary quotas', () => {
  const gemini = service('gemini', 89.99, { subLimits: [{ title: '주간', usedPct: 100 }] });
  const now = +new Date(2026, 11, 20, 12);
  const reached = [service('claude', 90), service('codex', 90), service('opencode', 90)];
  const rows = [...reached, gemini, localModel];
  assert.match(describeQuotaHandoff([rows[0], service('codex', 89), ...rows.slice(2)], 90, now).message, /Codex로 넘기세요/);
  assert.match(describeQuotaHandoff([rows[0], rows[1], service('opencode', 89), ...rows.slice(3)], 90, now).message, /DeepSeek로 넘기세요/);
  assert.match(describeQuotaHandoff(rows, 90, now).message, /Gemini로 넘기세요/);
  assert.equal(describeQuotaHandoff([gemini], 90, now), null);

  const full = { ...gemini, limits: [
    { title: '5시간', usedPct: 100, resetsAt: +new Date(2026, 11, 20, 15, 30) },
    { title: '주간', usedPct: 90, resetsAt: +new Date(2026, 11, 22, 16, 45) }
  ] };
  const all = describeQuotaHandoff([...reached, full, localModel], 90, now);
  assert.equal(all.message, '자동 조회 한도 모두 도달 — 로컬 모델 이용');
  assert.match(all.detail, /Gemini 5시간 100% \(12\/22 16:45 풀림\)/);
  assert.match(describeQuotaHandoff([full], 90, now).message, /Gemini .*한도 초기화 대기/);
});

test('unavailable Gemini lookups fall through to the local model or reset', () => {
  const now = Date.now();
  const reached = service('opencode', 90);
  for (const gemini of [undefined, service('gemini', 20, { status: 'login' }),
    service('gemini', 20, { status: 'error' }), service('gemini', 20, { status: 'stale', lookupFailed: true }),
    { id: 'gemini', status: 'ok', limits: [] }]) {
    const rows = gemini ? [reached, gemini] : [reached];
    const wait = describeQuotaHandoff(rows, 90, now);
    assert.equal(wait.message, 'DeepSeek 5시간 90% — 한도 초기화 대기');
    if (gemini) assert.match(wait.note, /Gemini 조회 실패로 제외/);
    assert.equal(describeQuotaHandoff([...rows, localModel], 90, now).message, 'DeepSeek 5시간 90% — 로컬 모델 이용');
  }
  const stale = describeQuotaHandoff([reached, service('gemini', 20, { status: 'stale' })], 90, now);
  assert.match(stale.message, /Gemini로 넘기세요/);
  assert.match(stale.detail, /오래된 값/);
});
