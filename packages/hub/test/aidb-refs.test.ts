// 入力欄の @ID（aidb のレコードの参照）: 読み方の段落を足す・参照したセッションを覚える・@ の候補。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { splitAidbRefs, type AgentDriver, type DriverSession, type UserAction } from '@agentpwa/shared';
import type { AidbHub } from '../src/aidb.ts';
import { AidbRefs, filterRefRecords } from '../src/aidb-refs.ts';
import type { HubConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { SessionManager } from '../src/sessions.ts';

let dir: string;
let store: Store | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-refs-'));
});

afterEach(() => {
  store?.close();
  store = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** aidb の中継の代わり（describe と一覧だけ。どのコレクションでも同じに扱えることを確かめるため、2 つ持つ） */
function fakeAidb(project: string) {
  const hub = new EventEmitter() as EventEmitter & Pick<AidbHub, 'dbForPath' | 'call'>;
  const calls: string[] = [];
  const describe = {
    db: 'demo',
    meta_fields: ['id', 'updated_at'],
    collections: [
      {
        name: 'todo',
        prefix: 'TD',
        label: 'Todo',
        count: 2,
        human_create: true,
        human_delete: true,
        fields: { title: { type: 'text', required: true, ai: 'rw', human: 'rw' }, status: { type: 'select', options: ['todo', 'done'], ai: 'rw', human: 'rw' } },
        workflow: { status: 'status', open: ['todo'], active: 'todo', done: ['done'] },
      },
      {
        name: 'part',
        prefix: 'PT',
        count: 1,
        human_create: true,
        human_delete: true,
        fields: { name: { type: 'text', ai: 'rw', human: 'rw' } },
        ui: { title: 'name' },
      },
    ],
  };
  const rows: Record<string, Record<string, unknown>[]> = {
    todo: [
      { id: 'TD-0001', title: 'ブラケットの板厚を見直す', status: 'done', updated_at: '2026-12-01T00:00:00Z' },
      { id: 'TD-0002', title: 'ブラケットの穴位置', status: 'todo', updated_at: '2026-11-01T00:00:00Z' },
    ],
    part: [{ id: 'PT-0010', name: 'モーターブラケット', updated_at: '2026-10-01T00:00:00Z' }],
  };
  hub.dbForPath = (p: string) => (path.resolve(p) === path.resolve(project) ? 'demo' : undefined);
  hub.call = async (_db: string, _m: string, sub: string) => {
    calls.push(sub);
    if (sub === 'describe') return { status: 200, body: describe };
    const coll = /^c\/([^?]+)/.exec(sub)?.[1] ?? '';
    return { status: 200, body: { items: rows[coll] ?? [], total: (rows[coll] ?? []).length } };
  };
  return { hub, calls };
}

function recorder() {
  const actions: UserAction[] = [];
  const starts: (string | undefined)[] = [];
  const driver: AgentDriver = {
    kind: 'claude',
    checkAuth: async () => ({ ok: true, auth: 'subscription' }),
    start: async (opts, emit): Promise<DriverSession> => {
      starts.push(opts.initialPrompt);
      emit({ type: 'status', status: 'idle' });
      let n = 0;
      return {
        // 本物の Driver と同じく、送った文をユーザーの発言として返す（これで空のセッションでなくなる）
        send: async (a) => {
          actions.push(a);
          if (a.type === 'send') emit({ type: 'message', role: 'user', messageId: `u${++n}`, text: a.text });
        },
        stop: async () => {},
      };
    },
  };
  return { driver, actions, starts };
}

async function setup() {
  const project = path.join(dir, 'p');
  const other = path.join(dir, 'q');
  const config = {
    port: 0,
    machineName: 'testhost',
    allowedUsers: [],
    allowLocalhost: true,
    folders: [
      { name: 'p', path: project, agent: 'claude' },
      { name: 'q', path: other, agent: 'claude' },
    ],
    projectRoots: [],
    codex: 'fake',
    dataDir: dir,
  } as HubConfig;
  const { hub, calls } = fakeAidb(project);
  store = new Store(path.join(dir, 'hub.db'));
  const refs = new AidbRefs(hub as unknown as AidbHub, store);
  const rec = recorder();
  const manager = new SessionManager(store, new Map([['claude', rec.driver]]), config);
  manager.setAidbRefs(refs);
  manager.init();
  return { manager, refs, rec, project, other, calls, hub };
}

describe('@ID の読み方の段落', () => {
  it('プロジェクトの DB の接頭辞に合う @ID があれば、末尾に段落を足して渡す（どのコレクションでも）', async () => {
    const { manager, rec, project } = await setup();
    const s = await manager.create({ cwd: project, permissionMode: 'ask' });
    await manager.action(s.id, { type: 'send', text: '@TD-0002 を @PT-0010 に合わせて。@XX-1 と @src/a.ts は別' });
    const sent = rec.actions.at(-1) as Extract<UserAction, { type: 'send' }>;
    const split = splitAidbRefs(sent.text);
    expect(split).toEqual({ text: '@TD-0002 を @PT-0010 に合わせて。@XX-1 と @src/a.ts は別', db: 'demo' });
    expect(sent.text).toContain('aidb --db demo get <ID>');
  });

  it('@ID が無い・DB の無いプロジェクトでは、そのまま渡す', async () => {
    const { manager, rec, project, other } = await setup();
    const s = await manager.create({ cwd: project, permissionMode: 'ask' });
    await manager.action(s.id, { type: 'send', text: 'ふつうの文 @src/a.ts' });
    expect((rec.actions.at(-1) as { text: string }).text).toBe('ふつうの文 @src/a.ts');
    const t = await manager.create({ cwd: other, permissionMode: 'ask' });
    await manager.action(t.id, { type: 'send', text: '@TD-0002 を見て' });
    expect((rec.actions.at(-1) as { text: string }).text).toBe('@TD-0002 を見て');
  });

  it('最初の指示（作成時の prompt）にも段落を足す', async () => {
    const { manager, rec, refs, project } = await setup();
    const s = await manager.create({ cwd: project, permissionMode: 'ask', prompt: '@TD-0001 を進めて' });
    expect(splitAidbRefs(rec.starts.at(-1) ?? '')?.text).toBe('@TD-0001 を進めて');
    expect(refs.sessionsOf('demo', 'TD-0001')).toEqual([expect.objectContaining({ sessionId: s.id, first: true })]);
  });
});

describe('参照したセッション', () => {
  it('最初の発言で参照したら first、あとから参照したら first でない。セッションを消すと消える', async () => {
    const { manager, refs, project } = await setup();
    const events: [string, string[]][] = [];
    refs.on('refs', (db, ids) => events.push([db, ids]));
    const a = await manager.create({ cwd: project, permissionMode: 'ask' });
    await manager.action(a.id, { type: 'send', text: '@TD-0002 から始める' });
    const b = await manager.create({ cwd: project, permissionMode: 'ask' });
    await manager.action(b.id, { type: 'send', text: '別の話' });
    await manager.action(b.id, { type: 'send', text: 'ついでに @TD-0002 と @PT-0010 も' });
    await manager.action(a.id, { type: 'send', text: 'もう一度 @TD-0002' });
    const list = refs.sessionsOf('demo', 'TD-0002');
    // 並びは最後に参照した時刻の新しい順（同じ時刻のこともあるので、ここでは中身だけ見る）
    expect(list).toHaveLength(2);
    expect(list.map((r) => [r.sessionId, r.first])).toEqual(
      expect.arrayContaining([
        [a.id, true],
        [b.id, false],
      ]),
    );
    expect(refs.sessionsOf('demo', 'PT-0010').map((r) => r.sessionId)).toEqual([b.id]);
    expect(events).toContainEqual(['demo', ['TD-0002', 'PT-0010']]);
    await manager.remove(b.id);
    expect(refs.sessionsOf('demo', 'TD-0002').map((r) => r.sessionId)).toEqual([a.id]);
  });
});

describe('@ の候補', () => {
  it('DB のすべてのコレクションのレコードから、ID の前方一致・見出しの部分一致で出す（終わったものは後ろ）', async () => {
    const { refs, project, other } = await setup();
    expect(await refs.mentions(project, 'ブラケット')).toEqual([
      { path: 'TD-0002', kind: 'record', title: 'ブラケットの穴位置', collection: 'Todo' },
      { path: 'PT-0010', kind: 'record', title: 'モーターブラケット', collection: 'part' },
      { path: 'TD-0001', kind: 'record', title: 'ブラケットの板厚を見直す', collection: 'Todo' },
    ]);
    expect((await refs.mentions(project, 'pt-')).map((m) => m.path)).toEqual(['PT-0010']);
    expect(await refs.mentions(other, '')).toEqual([]);
  });

  it('一覧は覚えておき、変更の通知で読み直す', async () => {
    const { refs, project, calls, hub } = await setup();
    await refs.mentions(project, '');
    await refs.mentions(project, 'x');
    const n = calls.filter((c) => c.startsWith('c/')).length;
    expect(n).toBe(2);
    hub.emit('change', 'demo', { type: 'updated', collection: 'todo' });
    await refs.mentions(project, '');
    expect(calls.filter((c) => c.startsWith('c/')).length).toBe(4);
  });

  it('filterRefRecords: 空の問い合わせは終わっていない新しい順', () => {
    const list = [
      { id: 'A-1', title: 'a', collection: 'c', label: 'c', done: true, updated: '3' },
      { id: 'A-2', title: 'b', collection: 'c', label: 'c', done: false, updated: '1' },
      { id: 'A-3', title: 'c', collection: 'c', label: 'c', done: false, updated: '2' },
    ];
    expect(filterRefRecords(list, '', 10).map((r) => r.id)).toEqual(['A-3', 'A-2', 'A-1']);
    expect(filterRefRecords(list, '', 1).map((r) => r.id)).toEqual(['A-3']);
  });
});
