// 夜の自動作業の反映（scripts/nightly/deploy-hub.mjs）が Hub の再起動を待つかの判定と、待ちの持ち主の受け渡し
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const libUrl: string = new URL('../../../scripts/nightly/lib.mjs', import.meta.url).href;
// lib.mjs は型を持たない（.mjs）ので any で読む
const lib: any = await import(libUrl);

const NOW = Date.parse('2026-12-15T00:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const s = (id: string, status: string, sinceMin: number, extra: Record<string, unknown> = {}) => ({ id, status, statusSince: ago(sinceMin), archived: false, ...extra });

describe('blockingSessions', () => {
  it('running・starting は、どれだけ前からでも待つ', () => {
    const r = lib.blockingSessions([s('a', 'running', 600), s('b', 'starting', 0)], NOW);
    expect(r.map((x: { id: string }) => x.id)).toEqual(['a', 'b']);
  });

  it('長時間の返答待ちも承認・質問を維持する', () => {
    const list = [s('q-new', 'waiting_input', 10), s('q-old', 'waiting_input', 32 * 60), s('a-new', 'waiting_approval', 29), s('a-old', 'waiting_approval', 31)];
    expect(lib.blockingSessions(list, NOW).map((x: { id: string }) => x.id)).toEqual(['q-new', 'q-old', 'a-new', 'a-old']);
  });

  it('時刻が読めない返答待ちは待つ側に倒す', () => {
    expect(lib.blockingSessions([{ id: 'x', status: 'waiting_input', archived: false }], NOW)).toHaveLength(1);
  });

  it('一覧で非表示でも作業中なら保護する', () => {
    const list = [s('i', 'idle', 0), s('st', 'stopped', 0), s('e', 'error', 0), s('ar', 'running', 0, { archived: true })];
    expect(lib.blockingSessions(list, NOW)).toEqual([list[3]]);
  });
});

describe('反映の待ちの持ち主', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const file = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-owner-'));
    dirs.push(d);
    return path.join(d, 'nightly', 'deploy-owner.json');
  };

  it('後から書いた方が持ち主になり、古い方は自分のものでないので消さない', () => {
    const f = file();
    expect(lib.deployOwner(f)).toBeNull();
    lib.claimDeploy(f, { pid: 100 });
    expect(lib.deployOwner(f)).toBe(100);
    lib.claimDeploy(f, { pid: 200 });
    expect(lib.deployOwner(f)).toBe(200);
    lib.releaseDeploy(f, 100);
    expect(lib.deployOwner(f)).toBe(200);
    lib.releaseDeploy(f, 200);
    expect(fs.existsSync(f)).toBe(false);
  });

  it('壊れたファイルは持ち主なしとして読む', () => {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{');
    expect(lib.deployOwner(f)).toBeNull();
  });
});
