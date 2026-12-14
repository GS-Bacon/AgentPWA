// 作業の worktree の片付け（scripts/nightly/prune-worktrees.mjs）で、消してよいかの判定
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const modUrl: string = new URL('../../../scripts/nightly/prune-worktrees.mjs', import.meta.url).href;
// .mjs は型を持たないので any で読む
const mod: any = await import(modUrl);

const PARENT = 'C:/work';
const NOW = Date.parse('2026-12-15T00:00:00Z');
const H = 60 * 60 * 1000;
const ctx = { parent: PARENT, protectedPaths: ['C:/work/AgentPWA'], sessionCwds: [] as string[], now: NOW };
const wt = (name: string, extra: Record<string, unknown> = {}) => ({
  path: `${PARENT}/${name}`,
  head: 'abc',
  branch: `feat-${name}`,
  locked: false,
  prunable: false,
  bare: false,
  exists: true,
  merged: true,
  trackedDirty: false,
  untracked: 0,
  lastTouched: NOW - 24 * H,
  ...extra,
});

describe('decide', () => {
  it('取り込み済み・未変更・未使用で、しばらく触っていないものは消す', () => {
    expect(mod.decide(wt('AgentPWA-fix'), ctx)).toEqual({ remove: true });
  });

  it('固定の worktree と元のリポジトリは消さない', () => {
    for (const name of ['AgentPWA', 'AgentPWA-hub', 'AgentPWA-night', 'AgentPWA-night-merge', 'AgentPWA-night-codex']) {
      expect(mod.decide(wt(name), ctx).remove).toBe(false);
    }
  });

  it('同じフォルダの AgentPWA-* 以外は対象にしない', () => {
    expect(mod.decide({ ...wt('x'), path: 'C:/work/other' }, ctx).remove).toBe(false);
    expect(mod.decide({ ...wt('x'), path: 'C:/elsewhere/AgentPWA-x' }, ctx).remove).toBe(false);
    expect(mod.decide({ ...wt('x'), path: 'C:/work/AgentPWA/.claude/worktrees/AgentPWA-x' }, ctx).remove).toBe(false);
  });

  it('未コミットの変更・未追跡のファイル・未取り込みのコミットがあれば消さない', () => {
    expect(mod.decide(wt('AgentPWA-a', { trackedDirty: true }), ctx)).toMatchObject({ remove: false, reason: '未コミットの変更がある' });
    expect(mod.decide(wt('AgentPWA-b', { untracked: 2 }), ctx)).toMatchObject({ remove: false });
    expect(mod.decide(wt('AgentPWA-c', { merged: false }), ctx)).toMatchObject({ remove: false, unmerged: true });
  });

  it('ロック・フォルダ無しは消さない', () => {
    expect(mod.decide(wt('AgentPWA-l', { locked: true }), ctx).remove).toBe(false);
    expect(mod.decide(wt('AgentPWA-m', { exists: false }), ctx).remove).toBe(false);
  });

  it('セッションの作業フォルダ（その中も含む。大文字小文字・区切りの違いは無視）は消さない', () => {
    const c = { ...ctx, sessionCwds: ['c:\\work\\agentpwa-s\\packages\\hub'] };
    expect(mod.decide(wt('AgentPWA-s'), c)).toMatchObject({ remove: false, reason: 'セッションの作業フォルダ' });
    // 名前の頭が同じだけの別のフォルダは関係ない
    expect(mod.decide(wt('AgentPWA-s2'), c).remove).toBe(true);
  });

  it('最近触ったものは消さない。ship.mjs が取り込んだ版のままなら 1 時間で消す', () => {
    expect(mod.decide(wt('AgentPWA-new', { lastTouched: NOW - 2 * H }), ctx).remove).toBe(false);
    expect(mod.decide(wt('AgentPWA-new', { lastTouched: NOW - 2 * H, shippedCommit: 'abc' }), ctx).remove).toBe(true);
    // 記録の後に別のコミットへ進んでいれば、普通の待ち時間
    expect(mod.decide(wt('AgentPWA-new', { lastTouched: NOW - 2 * H, shippedCommit: 'old' }), ctx).remove).toBe(false);
    expect(mod.decide(wt('AgentPWA-nan', { lastTouched: NaN }), ctx).remove).toBe(false);
  });
});

describe('parseWorktrees', () => {
  it('git worktree list --porcelain を読む', () => {
    const text = [
      'worktree C:/work/AgentPWA',
      'HEAD 111',
      'branch refs/heads/main',
      '',
      'worktree C:/work/AgentPWA-x',
      'HEAD 222',
      'detached',
      'locked',
      '',
      'worktree C:/work/AgentPWA-y',
      'HEAD 333',
      'branch refs/heads/fix/y',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');
    expect(mod.parseWorktrees(text)).toEqual([
      { path: 'C:/work/AgentPWA', head: '111', branch: 'main', locked: false, prunable: false, bare: false },
      { path: 'C:/work/AgentPWA-x', head: '222', branch: null, locked: true, prunable: false, bare: false },
      { path: 'C:/work/AgentPWA-y', head: '333', branch: 'fix/y', locked: false, prunable: true, bare: false },
    ]);
  });
});

describe('recordShipped・pruneSummary・dirSize', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
    dirs.push(d);
    return d;
  };

  it('同じ worktree の記録は新しいもので置き換える', () => {
    const f = path.join(tmp(), 'c.json');
    mod.recordShipped('C:/work/AgentPWA-a', 'c1', f);
    mod.recordShipped('C:/work/AgentPWA-b', 'c2', f);
    mod.recordShipped('c:\\work\\agentpwa-a', 'c3', f);
    const list = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(list.map((x: { commit: string }) => x.commit)).toEqual(['c2', 'c3']);
  });

  it('フォルダの大きさを数える', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(d, 'a', 'x'), '12345');
    fs.writeFileSync(path.join(d, 'a', 'b', 'y'), '123');
    expect(mod.dirSize(d)).toBe(8);
  });

  it('朝の報告の行: 消した数と容量、未取り込みの worktree', () => {
    const lines = mod.pruneSummary({
      result: 'pruned',
      removed: [{ name: 'AgentPWA-a', bytes: 1.5e9 }, { name: 'AgentPWA-b', bytes: 0.5e9 }],
      kept: [{ name: 'AgentPWA-c', branch: 'wip', unmerged: true }, { name: 'AgentPWA-d', unmerged: false }],
      freedBytes: 2e9,
      errors: [],
    });
    expect(lines).toEqual(['作業の worktree を 2 個片付けた（2.0GB）', '未取り込みのコミットがある worktree が 1 個（消していない）: wip']);
  });
});
