'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { access, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

async function startServer(t, { stats = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'party-games-test-'));
  const file = join(dir, 'stats.json');
  const child = spawn(process.execPath, [join(__dirname, '../server.js')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', STATS_ENABLED: stats ? '1' : '0', STATS_FILE: file,
      MATCH_SECONDS: '40', MATCH_REVEAL_SECONDS: '8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const port = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      const ready = output.match(/http:\/\/localhost:(\d+)/);
      if (ready) resolve(ready[1]);
    });
    closed.then(([code]) => reject(new Error(`服务提前退出 (${code})：${stderr}`)), reject);
  });
  const base = `http://127.0.0.1:${port}`;
  const post = async (route, body, expected = 200) => {
    const response = await fetch(base + '/api/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    const payload = await response.json();
    assert.equal(response.status, expected, JSON.stringify(payload));
    return payload;
  };
  return { base, file, post };
}

async function events(t, base, query) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(base + '/events?' + new URLSearchParams(query), {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
  });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async function waitFor(predicate) {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        const { value, done } = await reader.read();
        assert.equal(done, false, '等待房间状态时 SSE 已关闭');
        buffer += decoder.decode(value, { stream: true });
        continue;
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!frame.startsWith('data: ')) continue;
      const state = JSON.parse(frame.slice(6));
      if (predicate(state)) return state;
    }
  };
}

test('建房校验、房间隔离与房间码复用', { timeout: 10000 }, async (t) => {
  const { base, file, post } = await startServer(t);
  const page = await fetch(base, { signal: AbortSignal.timeout(3000) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>传声筒 · 默契挑战<\/title>/);
  await post('room/create', { code: '12345', name: '玩家甲' }, 400);
  const first = await post('room/create', { code: '123456', name: '玩家甲' });
  await post('room/create', { code: '123456', name: '玩家乙' }, 409);
  await post('room/create', { code: '456789', name: '玩家丙' });
  const view = await events(t, base, { room: '123456' });
  const state = await view((s) => s.phase === 'lobby');
  assert.equal(state.roomCode, '123456');
  assert.deepEqual(state.players.map((p) => p.name), ['玩家甲']);
  await post('reset', { pid: first.pid });
  await view((s) => s.noRoom);
  await post('room/create', { code: '123456', name: '玩家乙' });

  const stats = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stats.roomsCreated, 3);
  const statsPage = await fetch(base + '/stats', { signal: AbortSignal.timeout(3000) });
  assert.equal(statsPage.status, 200);
  assert.match(await statsPage.text(), /累计创建房间/);
});

test('默契挑战揭晓前按视角隐藏答案，关闭统计后照常游戏', { timeout: 10000 }, async (t) => {
  const { base, file, post } = await startServer(t, { stats: false });
  const host = await post('room/create', { code: '123456', name: '玩家甲' });
  const guest = await post('room/join', { code: '123456', name: '玩家乙' });
  const hostView = await events(t, base, { pid: host.pid });
  const guestView = await events(t, base, { pid: guest.pid });
  await hostView((s) => s.players.every((p) => p.online));
  await post('mode', { pid: host.pid, mode: 'match' });
  await post('start', { pid: host.pid });
  const joining = await post('room/join', { code: '123456', name: '旁观者' });
  assert.equal(joining.spectator, true);
  const spectatorView = await events(t, base, { room: '123456' });

  await post('match-submit', { pid: host.pid, word: '海风' });
  const oneWord = (s) => s.match?.stage === 'input' && s.match.submittedCount === 1;
  assert.equal((await hostView(oneWord)).match.myWord, '海风');
  for (const waitFor of [guestView, spectatorView]) {
    const state = await waitFor(oneWord);
    assert.equal(state.match.myWord, '');
    assert.deepEqual(state.match.history, []);
    assert.equal(state.match.reveal, undefined);
  }

  await post('match-submit', { pid: guest.pid, word: '海风' });
  const result = await spectatorView((s) => s.phase === 'matchresult');
  assert.equal(result.match.matched, true);
  assert.equal(result.match.rounds, 1);
  assert.deepEqual(result.match.history[0].words.map((w) => w.word), ['海风', '海风']);

  const response = await fetch(base + '/stats', { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 404);
  await response.text();
  await assert.rejects(access(file), { code: 'ENOENT' });
});

test('传声筒按棒次提交并揭晓完整接龙', { timeout: 10000 }, async (t) => {
  const { base, post } = await startServer(t, { stats: false });
  const code = '123456';
  const players = new Map();
  for (const [index, name] of ['玩家甲', '玩家乙', '玩家丙'].entries()) {
    const player = await post(index === 0 ? 'room/create' : 'room/join', { code, name });
    players.set(name, player.pid);
  }
  const view = await events(t, base, { room: code });
  await post('start', { pid: players.get('玩家甲') });
  const first = await view((s) => s.phase === 'playing' && s.step === 0);
  assert.equal(first.turn, undefined);
  assert.equal(first.originalWord, undefined);

  const [a, b, c] = first.order.map((name) => players.get(name));
  await post('submit', { pid: a, word: '海风', description: '从海边吹来' });
  const middle = await view((s) => s.phase === 'playing' && s.step === 1);
  assert.equal(middle.turn, undefined);
  assert.equal(middle.turns, undefined);
  await post('submit', { pid: b, guess: '海风', description: '海边吹来的清凉空气' });
  await post('submit', { pid: c, guess: '海风' });

  const vote = await view((s) => s.phase === 'vote');
  assert.equal(vote.originalWord, '海风');
  assert.equal(vote.perfect, true);
  assert.equal(vote.turns.length, 3);
});
