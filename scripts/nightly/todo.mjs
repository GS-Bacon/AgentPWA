#!/usr/bin/env node
// AgentPWA の Todo（aidb の DB agentpwa）を読み書きする。夜の作業（run-night.mjs）と朝の報告のセッションが使う。
// 決まりは docs/night-work.md。DB は非公開の場所にあり（~/.aidb/registry.json に登録）、リポジトリには置かない。
//
//   node scripts/nightly/todo.mjs <コマンド> [--dry-run]
//
//   schema         todo と comment のスキーマを入れる（何度流しても同じ。変わった所だけ書く）
//   import-issues  開いている GitHub の Issue を Todo に移して閉じる（外の人が作った Issue の受け口。夜に毎回動かす）
//   wake           判断待ち（waiting）・確認待ち（review）で、いちばん新しいコメントが人のものを todo に戻す
//   list           今夜やる Todo を、コメントを付けて JSON で出す
//
// aidb に届かなければ exit 2。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DB = process.env.AGENTPWA_TODO_DB || 'agentpwa';
export const GH_REPO = 'GS-Bacon/AgentPWA';
const ACTOR = process.env.AIDB_ACTOR || 'script:night';

// ---- aidb の HTTP API（ai のトークン。~/.aidb/config.json） ----

function aidbBase() {
  const home = process.env.AIDB_HOME || path.join(os.homedir(), '.aidb');
  const conf = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const token = (conf.tokens ?? []).find((t) => t.name === 'ai')?.token;
  if (!token) throw new Error('aidb の ai のトークンが無い');
  return { url: `http://127.0.0.1:${conf.port ?? 7621}/api/db/${encodeURIComponent(DB)}`, token };
}

let base;
let fetchImpl = (...a) => fetch(...a);
/** 接続の失敗のときに試し直すまでの間（ミリ秒）。この数だけ試し直す */
let retryDelays = [2_000, 5_000, 10_000];

/** 試験用: fetch と試し直しの間を差し替える（引数を省けば元に戻す） */
export function _setTransport({ fetch: f, delays, url, token } = {}) {
  fetchImpl = f ?? ((...a) => fetch(...a));
  retryDelays = delays ?? [2_000, 5_000, 10_000];
  base = url ? { url, token: token ?? 'test' } : undefined;
}

/** fetch の失敗（HTTP の応答が無い）の原因（ECONNREFUSED・ECONNRESET・UND_ERR_SOCKET など）。分からなければ '' */
export function causeOf(e) {
  const c = e?.cause;
  const code = c?.code ?? c?.errors?.find?.((x) => x?.code)?.code;
  return String(code ?? c?.message ?? '');
}

/** 1 回だけ送る。HTTP の応答が無ければ connFailed（接続の失敗）か timeout の印を付けて投げる */
async function send(method, p, body, actor) {
  base ??= aidbBase();
  let res;
  try {
    res = await fetchImpl(base.url + p, {
      method,
      headers: {
        Authorization: `Bearer ${base.token}`,
        'X-Aidb-Actor': encodeURIComponent(actor),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const cause = timeout ? 'timeout' : causeOf(e);
    const err = new Error(`aidb ${method} ${p} に届かない: ${e?.message ?? e}${cause ? `（${cause}）` : ''}`, { cause: e });
    err.code = timeout ? 'AIDB_TIMEOUT' : 'AIDB_CONN';
    // 接続を断られた（何も届いていない）か
    err.refused = /ECONNREFUSED/.test(cause);
    throw err;
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`aidb ${method} ${p} → ${res.status} ${text.slice(0, 400)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/**
 * aidb の API を呼ぶ。接続の失敗（HTTP の応答が無い）のときは、aidb サーバーを確かめて（止まっていれば起こす）間をあけて試し直す。
 * POST は届いていると二重になるので、接続を断られた（ECONNREFUSED）ときだけ試し直す。時間切れは GET・PATCH だけ試し直す
 */
export async function api(method, p, body, actor = ACTOR) {
  for (let i = 0; ; i++) {
    try {
      return await send(method, p, body, actor);
    } catch (e) {
      const again = e.code === 'AIDB_CONN' || e.code === 'AIDB_TIMEOUT';
      const safe = method !== 'POST' || (e.code === 'AIDB_CONN' && e.refused);
      if (!again || !safe || i >= retryDelays.length) throw e;
      await new Promise((r) => setTimeout(r, retryDelays[i]));
      await ensureServer().catch(() => {});
    }
  }
}

/** aidb のサーバーが止まっていれば起こす。届かなければ code AIDB_DOWN で投げる */
export async function ensureServer() {
  try {
    await send('GET', '/describe', undefined, ACTOR);
    return;
  } catch {
    /* 起こす */
  }
  try {
    execSync('aidb start', { stdio: 'ignore', windowsHide: true });
  } catch {
    /* 下で確かめる */
  }
  let last;
  for (let i = 0; i < 30; i++) {
    try {
      await send('GET', '/describe', undefined, ACTOR);
      return;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const e = new Error(`aidb の DB ${DB} に届かない${last ? `: ${last.message}` : ''}`);
  e.code = 'AIDB_DOWN';
  throw e;
}

export async function query(collection, filter, { sort, limit = 500 } = {}) {
  const out = [];
  for (let offset = 0; ; offset += limit) {
    const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (filter) q.set('filter', JSON.stringify(filter));
    if (sort) q.set('sort', sort);
    const r = await api('GET', `/c/${collection}?${q}`);
    const items = r.items ?? [];
    out.push(...items);
    if (items.length < limit) break;
  }
  return out;
}

export async function ready(collection, filter) {
  const q = new URLSearchParams({ limit: '500', filter: JSON.stringify(filter) });
  return (await api('GET', `/c/${collection}/ready?${q}`)).items ?? [];
}

export const createTodo = (values, actor) => api('POST', '/c/todo', values, actor);
export const updateTodo = (id, values, actor) => api('PATCH', `/r/${id}`, values, actor);
export const addComment = (todo, body, actor) => api('POST', '/c/comment', { todo, body }, actor);
/**
 * Todo にコメントを足して項目を直す（夜の作業の後）。コメントが失敗しても項目の更新は試す（状態が doing のまま残らないように）。
 * 返り値: { ok, left?: { comment?, values? }, error? }。left は、まだ書けていないもの（retryTouch に渡す）
 */
export async function touchTodo(id, values, comment, actor) {
  const errors = [];
  let commentLeft = false;
  let valuesLeft = false;
  if (comment) {
    try {
      await addComment(id, comment, actor);
    } catch (e) {
      commentLeft = true;
      errors.push(e.message);
    }
  }
  try {
    await updateTodo(id, values, actor);
  } catch (e) {
    valuesLeft = true;
    errors.push(e.message);
  }
  if (!commentLeft && !valuesLeft) return { ok: true };
  return { ok: false, left: { id, actor, ...(commentLeft ? { comment } : {}), ...(valuesLeft ? { values } : {}) }, error: errors.join(' / ') };
}

/** touchTodo で書けなかったものを、もう一度まとめて書く。コメントは、同じ本文のものが付いていなければ足す（二重にしない） */
export async function retryTouch(left) {
  const errors = [];
  let comment = left.comment;
  let values = left.values;
  if (comment) {
    try {
      const have = await query('comment', { todo: left.id });
      if (!have.some((c) => c.body === comment)) await addComment(left.id, comment, left.actor);
      comment = undefined;
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (values) {
    try {
      await updateTodo(left.id, values, left.actor);
      values = undefined;
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!comment && !values) return { ok: true };
  return { ok: false, left: { ...left, comment, values }, error: errors.join(' / ') };
}

export const isHuman = (actor) => typeof actor === 'string' && actor.startsWith('human:');

// ---- スキーマ ----

export const QUESTION_STATUSES = ['todo', 'doing', 'waiting'];

export const TODO_SCHEMA = {
  name: 'todo',
  prefix: 'AP',
  label: 'Todo',
  description:
    'AgentPWA の後回しの作業・不具合・改善・夜の作業（GitHub の Issue の代わり。2026-12-01 から）。AI が足して更新し、人は状態・夜にやるか・優先度・答え・メモを直す。決まりは docs/night-work.md',
  human_create: true,
  fields: {
    title: { type: 'text', label: 'タイトル', required: true, human: 'rw' },
    area: {
      type: 'select',
      label: '場所',
      options: ['hub', 'web', 'driver-claude', 'driver-codex', 'runner', 'shared', 'nightly', 'docs', 'other'],
      default: 'other',
      human: 'rw',
      description: '直す場所（packages の名前。nightly は scripts/nightly）',
    },
    agent: {
      type: 'select',
      label: '担当の AI',
      options: ['claude', 'codex'],
      default: 'codex',
      human: 'rw',
      description: 'Web・Hub・Runner などの共通機能はどちらも担当可能。専用の Driver・表示は各 AI が担当',
    },
    kind: {
      type: 'select',
      label: '種類',
      options: ['不具合', '改善', '作業', '質問'],
      default: '作業',
      human: 'rw',
      description: '質問 = ユーザーが決めること（人に聞くものに出る）',
    },
    status: {
      type: 'select',
      label: '状態',
      options: ['todo', 'doing', 'waiting', 'review', 'done', 'canceled'],
      default: 'todo',
      human: 'rw',
      description: 'waiting = 判断待ち（コメントに問い）。review = 夜に作ったブランチ（branch）の取り込みの確認待ち',
    },
    night: {
      type: 'checkbox',
      label: '夜にやる',
      human: 'rw',
      description: '夜の自動作業がやってよい。人も付け外しできる',
    },
    night_mode: {
      type: 'select',
      label: '夜の取り込み',
      options: ['auto', 'ask'],
      default: 'ask',
      human: 'rw',
      description:
        'auto = 確かめて自動で本番に取り込んでよい（内部の処理・小さい不具合・UI の調整）。ask = 作るまで。取り込む前にユーザーに確認する（使い勝手が大きく変わる・packages/shared）',
    },
    priority: { type: 'select', label: '優先度', options: ['high', 'mid', 'low'], default: 'mid', human: 'rw' },
    due: { type: 'date', label: '期限', human: 'rw' },
    assignee: { type: 'text', label: '担当', human: 'rw', description: 'claim で会話の名前（claude:… / codex:…）。人なら名前' },
    parent: { type: 'relation', label: '親', target: 'todo' },
    blocked_by: { type: 'relation', label: '先に終わらせるもの', target: 'todo', multiple: true },
    detail: {
      type: 'longtext',
      label: '詳細',
      description: '会話の文脈が無くても分かるように: 起きていること・再現・関係するファイル・分かったこと・終わりの条件',
    },
    result: { type: 'longtext', label: '結果', description: '終わったときの記録（何をしたか・確かめたこと・残ったこと）' },
    branch: { type: 'text', label: 'ブランチ', description: '夜に作ったブランチ（night/AP-xxxx）' },
    commit: { type: 'text', label: 'コミット', description: 'main に取り込んだコミット' },
    done_on: { type: 'date', label: '終わった日', human: 'rw' },
    issue: { type: 'number', label: '元の Issue', description: 'GitHub の Issue から移したものの番号（古いコミットの #番号をたどる）' },
    answer: { type: 'longtext', label: '答え', ai: 'r', human: 'rw', description: '質問への答え。AI は読むだけ' },
    memo: { type: 'longtext', label: '人間のメモ', ai: 'r', human: 'rw', description: '人が AI に向けて書く。AI は読むだけ' },
  },
  workflow: {
    status: 'status',
    open: ['todo'],
    active: 'doing',
    done: ['done', 'canceled'],
    assignee: 'assignee',
    blocked_by: 'blocked_by',
    sort: 'priority,created_at',
  },
  ui: {
    title: 'title',
    columns: ['title', 'status', 'night', 'night_mode', 'kind', 'area', 'priority', 'assignee', 'answer', 'memo'],
    tree: 'parent',
    group_by: 'area',
    questions: {
      or: [
        { kind: '質問', status: { in: QUESTION_STATUSES } },
        { night: true, status: 'waiting' },
        { status: 'review' },
      ],
    },
    children: [{ collection: 'comment', via: 'todo' }],
    order: 1,
    'x-agentpwa': { tabs: 'agent', tab_labels: { claude: 'Claude', codex: 'Codex' } },
  },
};

export const COMMENT_SCHEMA = {
  name: 'comment',
  prefix: 'CM',
  label: 'コメント',
  description:
    'Todo へのコメント。夜の AI の報告・問いと、人の答えを何往復でも残す。書いた人は created_by（人は human:）。Issue から移したものは本文の先頭に元の書き手と日時がある',
  human_create: true,
  human_delete: false,
  fields: {
    todo: { type: 'relation', label: 'Todo', target: 'todo', required: true, human: 'rw' },
    body: { type: 'longtext', label: '本文', required: true, human: 'rw' },
  },
  ui: { title: 'body', columns: ['body'], order: 2 },
};

/** 比べるときにメタ（rev など）を除く */
function strip(s) {
  const { rev, updated_at, updated_by, created_at, created_by, ...rest } = s ?? {};
  return rest;
}

export async function cmdSchema({ dryRun = false } = {}) {
  const lines = [];
  // comment が todo を指すので、todo を先に入れる
  for (const want of [TODO_SCHEMA, COMMENT_SCHEMA]) {
    let cur = null;
    try {
      const raw = await api('GET', `/schemas/${want.name}`);
      cur = raw.schema ?? raw;
    } catch {
      /* まだ無い */
    }
    if (cur && JSON.stringify(strip(cur)) === JSON.stringify(want)) continue;
    if (!dryRun) await api('PUT', `/schemas/${want.name}`, want);
    lines.push(`${want.name} を${cur ? '直した' : '作った'}`);
  }
  return lines.length ? lines : ['スキーマは変える所なし'];
}

// ---- 今夜やる Todo ----

/** 夜の作業の担当の名前（claim の assignee） */
export const nightActor = (agent) => `${agent}:夜の作業`;

async function commentsOf(ids) {
  if (ids.length === 0) return new Map();
  const list = await query('comment', { todo: { in: ids } }, { sort: 'created_at' });
  const m = new Map();
  for (const c of list) {
    if (!m.has(c.todo)) m.set(c.todo, []);
    m.get(c.todo).push({ by: c.created_by, at: c.created_at, body: c.body });
  }
  return m;
}

/**
 * 今夜やるもの: night で、todo かつ止められていない（blocked_by が終わっている）もの、
 * と前の夜に doing のまま残ったもの（担当が夜の作業）
 */
export async function nightTodos() {
  const open = await ready('todo', { night: true });
  const left = await query('todo', { night: true, status: 'doing', assignee: { in: [nightActor('claude'), nightActor('codex')] } });
  const all = [...open, ...left.filter((t) => !open.some((o) => o.id === t.id))];
  const comments = await commentsOf(all.map((t) => t.id));
  return all
    .map((t) => ({
      id: t.id,
      title: t.title,
      detail: t.detail ?? '',
      memo: t.memo ?? '',
      answer: t.answer ?? '',
      area: t.area,
      agent: t.agent === 'codex' ? 'codex' : 'claude',
      kind: t.kind,
      mode: t.night_mode === 'auto' ? 'auto' : 'ask',
      priority: t.priority,
      issue: t.issue ?? null,
      createdAt: t.created_at,
      comments: comments.get(t.id) ?? [],
    }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** 判断待ち・確認待ちで、いちばん新しいコメントが人のものを todo に戻す（人が答えたので、今夜また進める） */
export async function cmdWake({ dryRun = false } = {}) {
  const list = await query('todo', { night: true, status: { in: ['waiting', 'review'] } });
  const comments = await commentsOf(list.map((t) => t.id));
  const lines = [];
  for (const t of list) {
    const cs = comments.get(t.id) ?? [];
    const last = cs[cs.length - 1];
    if (!last || !isHuman(last.by)) continue;
    if (!dryRun) await updateTodo(t.id, { status: 'todo', assignee: null });
    lines.push(`${t.id} を todo に戻した（${t.status} に人がコメント）`);
  }
  return lines;
}

// ---- GitHub の Issue の取り込み ----

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} が失敗: ${(r.stderr || String(r.error ?? '')).slice(-500)}`);
  return r.stdout;
}

/**
 * ラベル → Todo の項目。night が付くのは、ラベル night（リポジトリの持ち主しか付けられない）があるときだけ。
 * 外の人の Issue は night を付けない（中身をそのまま夜の AI に渡さないため。人が読んで付ける）
 */
export function mapLabels(names) {
  const has = (n) => names.includes(n);
  const v = {
    night: has('night') || has('night-blocked') || has('night-review'),
    night_mode: has('night-auto') ? 'auto' : 'ask',
    agent: has('agent:codex') ? 'codex' : 'claude',
    kind: has('bug') ? '不具合' : has('enhancement') ? '改善' : has('question') ? '質問' : '作業',
    status: has('night-blocked') ? 'waiting' : has('night-review') ? 'review' : 'todo',
  };
  return v;
}

export async function cmdImportIssues({ dryRun = false } = {}) {
  const issues = JSON.parse(gh(['issue', 'list', '--repo', GH_REPO, '--state', 'open', '--limit', '100', '--json', 'number,title,body,labels,author,createdAt,comments,url']));
  const lines = [];
  for (const i of issues.sort((a, b) => a.number - b.number)) {
    const labels = i.labels.map((l) => l.name);
    const v = mapLabels(labels);
    const already = await query('todo', { issue: i.number });
    if (dryRun) {
      lines.push(`#${i.number} → ${already[0]?.id ?? '(新しい Todo)'}（${JSON.stringify(v)}）`);
      continue;
    }
    let id = already[0]?.id;
    if (!id) {
      const detail = `${i.body ?? ''}\n\n---\nGitHub の Issue #${i.number}（${i.author?.login ?? '?'}、${i.createdAt}）から移した。${i.url}`;
      const rec = await createTodo({ title: i.title, detail: detail.trim(), issue: i.number, ...v });
      id = rec.id;
      for (const c of i.comments ?? []) {
        await addComment(id, `（Issue のコメント: ${c.author?.login ?? '?'}、${c.createdAt}）\n\n${c.body}`);
      }
    }
    gh(['issue', 'close', String(i.number), '--repo', GH_REPO, '--comment', `AgentPWA の作業は非公開の Todo で管理するようになったので、Todo ${id} に移して閉じます。`]);
    lines.push(`#${i.number} → ${id}（閉じた）`);
  }
  return lines;
}

// ---- コマンドとして動かしたとき ----

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const cmds = {
    schema: () => cmdSchema({ dryRun }),
    'import-issues': () => cmdImportIssues({ dryRun }),
    wake: () => cmdWake({ dryRun }),
    list: async () => [JSON.stringify(await nightTodos(), null, 2)],
  };
  const fn = cmds[args[0]];
  if (!fn) {
    console.error(`使い方: todo.mjs ${Object.keys(cmds).join('|')} [--dry-run]`);
    process.exit(2);
  }
  ensureServer()
    .then(fn)
    .then((lines) => {
      for (const l of lines.length ? lines : ['なし']) console.log(l);
    })
    .catch((e) => {
      console.error(e.message);
      process.exitCode = e.code === 'AIDB_DOWN' ? 2 : 1;
    });
}
