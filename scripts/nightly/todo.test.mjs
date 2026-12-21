// todo.mjs の aidb の呼び出し: 接続の失敗の原因を文言に入れ、試し直す（AP-QE01）。
// fetch を差し替えて試す（本物の aidb サーバーには送らない）
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { _setTransport, api, retryTouch, touchTodo } from './todo.mjs';

const URL = 'http://127.0.0.1:1/api/db/test';

function failed(code) {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) });
}

const json = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * 偽の fetch。plan は「メソッド パス」→ 応答の列（Error なら投げる、関数なら呼ぶ）。列が尽きたら最後のものを繰り返す。
 * describe（ensureServer の確かめ）はいつも 200
 */
function fake(plan) {
  const calls = [];
  const f = async (url, init) => {
    const p = url.slice(URL.length);
    const key = `${init.method} ${p.split('?')[0]}`;
    calls.push({ key, body: init.body });
    if (key === 'GET /describe') return json(200, { db: 'test', collections: [] });
    const list = plan[key];
    if (!list) return json(404, { error: { message: key } });
    const next = list.length > 1 ? list.shift() : list[0];
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(init) : next;
  };
  return { f, calls, count: (key) => calls.filter((c) => c.key === key).length };
}

afterEach(() => _setTransport());

test('接続の失敗は原因のコードを文言に入れ、PATCH は試し直してから投げる', async () => {
  const { f, count } = fake({ 'PATCH /r/AP-1': [failed('ECONNRESET')] });
  _setTransport({ fetch: f, delays: [1, 1], url: URL });
  await assert.rejects(api('PATCH', '/r/AP-1', { status: 'done' }), (e) => {
    assert.match(e.message, /fetch failed（ECONNRESET）/);
    assert.equal(e.code, 'AIDB_CONN');
    return true;
  });
  assert.equal(count('PATCH /r/AP-1'), 3);
});

test('一時的に届かなくても、試し直して成功すればその結果を返す', async () => {
  const { f, count } = fake({ 'PATCH /r/AP-1': [failed('ECONNREFUSED'), failed('UND_ERR_SOCKET'), () => json(200, { id: 'AP-1', status: 'done' })] });
  _setTransport({ fetch: f, delays: [1, 1, 1], url: URL });
  assert.deepEqual(await api('PATCH', '/r/AP-1', { status: 'done' }), { id: 'AP-1', status: 'done' });
  assert.equal(count('PATCH /r/AP-1'), 3);
});

test('POST は、断られた（ECONNREFUSED）ときだけ試し直す。HTTP の応答（409 など）は試し直さない', async () => {
  const reset = fake({ 'POST /c/comment': [failed('ECONNRESET')] });
  _setTransport({ fetch: reset.f, delays: [1, 1], url: URL });
  await assert.rejects(api('POST', '/c/comment', { todo: 'AP-1', body: 'x' }), /ECONNRESET/);
  assert.equal(reset.count('POST /c/comment'), 1);

  const refused = fake({ 'POST /c/comment': [failed('ECONNREFUSED'), () => json(201, { id: 'CM-1' })] });
  _setTransport({ fetch: refused.f, delays: [1, 1], url: URL });
  assert.deepEqual(await api('POST', '/c/comment', { todo: 'AP-1', body: 'x' }), { id: 'CM-1' });
  assert.equal(refused.count('POST /c/comment'), 2);

  const conflict = fake({ 'PATCH /r/AP-1': [() => json(409, { error: { message: 'rev' } })] });
  _setTransport({ fetch: conflict.f, delays: [1, 1], url: URL });
  await assert.rejects(api('PATCH', '/r/AP-1', {}), /409/);
  assert.equal(conflict.count('PATCH /r/AP-1'), 1);
});

test('コメントが書けなくても状態は更新し、後でコメントを足す（同じ本文が付いていれば足さない）', async () => {
  const { f, count } = fake({
    'POST /c/comment': [failed('ECONNRESET'), () => json(201, { id: 'CM-2' })],
    'PATCH /r/AP-1': [() => json(200, { id: 'AP-1' })],
    'GET /c/comment': [() => json(200, { items: [] })],
  });
  _setTransport({ fetch: f, delays: [1], url: URL });
  const r = await touchTodo('AP-1', { status: 'done' }, '取り込んだ', 'claude:夜の作業');
  assert.equal(r.ok, false);
  assert.match(r.error, /ECONNRESET/);
  assert.deepEqual(r.left, { id: 'AP-1', actor: 'claude:夜の作業', comment: '取り込んだ' });
  assert.equal(count('PATCH /r/AP-1'), 1);

  assert.deepEqual(await retryTouch(r.left), { ok: true });
  assert.equal(count('POST /c/comment'), 2);

  // 届いていた（同じ本文のコメントがある）なら足さない
  const dup = fake({ 'GET /c/comment': [() => json(200, { items: [{ id: 'CM-3', todo: 'AP-1', body: '取り込んだ' }] })] });
  _setTransport({ fetch: dup.f, delays: [1], url: URL });
  assert.deepEqual(await retryTouch(r.left), { ok: true });
  assert.equal(dup.count('POST /c/comment'), 0);
});

test('試し直しでも書けなければ、書けなかったものを返す', async () => {
  const { f } = fake({ 'PATCH /r/AP-1': [failed('ECONNRESET')] });
  _setTransport({ fetch: f, delays: [1], url: URL });
  const r = await retryTouch({ id: 'AP-1', actor: 'a', values: { status: 'done' } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.left.values, { status: 'done' });
  assert.match(r.error, /ECONNRESET/);
});
