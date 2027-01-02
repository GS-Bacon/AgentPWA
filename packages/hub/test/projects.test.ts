// 画面からのプロジェクト作成（ルートフォルダの確認、設定ファイルへの書き足し）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type HubConfig } from '../src/config.ts';
import { createProject, isInside, listDirs, reorderProjects, updateAgentDefaults, updateProject, validFolderName, type ProjectDeps } from '../src/projects.ts';

describe('AI ごとの既定のモデルとエフォート', () => {
  it('設定ファイルの agentDefaults に書き、省いた項目は変えず、null で外す', async () => {
    expect(config.agentDefaults).toEqual({ claude: {}, codex: {} });
    let all = await updateAgentDefaults(deps(), { agent: 'claude', model: 'opus', effort: 'high' });
    expect(all.claude).toEqual({ model: 'opus', effort: 'high' });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).agentDefaults).toEqual({ claude: { model: 'opus', effort: 'high' } });
    all = await updateAgentDefaults(deps(), { agent: 'claude', effort: null });
    expect(all.claude).toEqual({ model: 'opus' });
    expect(loadConfig(configPath).config.agentDefaults?.claude).toEqual({ model: 'opus' });
    await updateAgentDefaults(deps(), { agent: 'claude', model: null });
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.agentDefaults).toBeUndefined();
    expect(raw.folders).toHaveLength(1);
    expect(changed).toBe(3);
  });

  it('Claude in Chrome（chrome）は claude だけに書き、false で外す', async () => {
    let all = await updateAgentDefaults(deps(), { agent: 'claude', chrome: true });
    expect(all.claude).toEqual({ chrome: true });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).agentDefaults).toEqual({ claude: { chrome: true } });
    expect(loadConfig(configPath).config.agentDefaults?.claude).toEqual({ chrome: true });
    await expect(updateAgentDefaults(deps(), { agent: 'codex', chrome: true })).rejects.toThrow('claude だけ');
    await expect(updateAgentDefaults(deps(), { agent: 'claude', chrome: 'yes' })).rejects.toThrow('chrome');
    all = await updateAgentDefaults(deps(), { agent: 'claude', chrome: false });
    expect(all.claude).toEqual({});
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).agentDefaults).toBeUndefined();
  });

  it('正しくない値は断る', async () => {
    await expect(updateAgentDefaults(deps(), { agent: 'gemini', model: 'x' })).rejects.toThrow('agent');
    await expect(updateAgentDefaults(deps(), { agent: 'claude', model: 'opus --x' })).rejects.toThrow('モデル名');
    await expect(updateAgentDefaults(deps(), { agent: 'claude', effort: 'huge' })).rejects.toThrow('effort');
    await expect(updateAgentDefaults(deps(), { agent: 'claude' })).rejects.toThrow('変える項目');
    fs.writeFileSync(configPath, JSON.stringify({ agentDefaults: { claude: { effort: 'huge' } } }));
    expect(() => loadConfig(configPath)).toThrow('agentDefaults');
  });
});

let dir: string;
let root: string;
let configPath: string;
let config: HubConfig;
let changed: number;
let available: boolean;

function deps(): ProjectDeps {
  return { config, configPath, agentAvailable: async () => available, onChanged: () => changed++ };
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-proj-')));
  root = path.join(dir, 'work');
  fs.mkdirSync(path.join(root, 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(root, 'beta', 'inner'), { recursive: true });
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.mkdirSync(path.join(dir, 'outside'));
  configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ allowedUsers: ['me@example.com'], folders: [{ path: path.join(root, 'alpha') }], projectRoots: [root] }, null, 2));
  config = loadConfig(configPath).config;
  changed = 0;
  available = true;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('フォルダの一覧', () => {
  it('path を省くとルートフォルダを返す', async () => {
    const l = await listDirs(config);
    expect(l.path).toBeUndefined();
    expect(l.entries.map((e) => e.path)).toEqual([root]);
  });

  it('サブフォルダを並べ、隠しフォルダは出さず、登録済みに印を付ける', async () => {
    const l = await listDirs(config, root);
    expect(l.parent).toBeUndefined();
    expect(l.entries.map((e) => [e.name, e.registeredAgents])).toEqual([
      ['alpha', ['claude']],
      ['beta', []],
    ]);
    const sub = await listDirs(config, path.join(root, 'beta'));
    expect(sub.parent).toBe(root);
  });

  it('ルートの外は見られない', async () => {
    await expect(listDirs(config, path.join(dir, 'outside'))).rejects.toThrow('ルートフォルダ');
    await expect(listDirs(config, path.join(root, '..', 'outside'))).rejects.toThrow('ルートフォルダ');
    await expect(listDirs(config, dir)).rejects.toThrow('ルートフォルダ');
  });

  it('ルートを決めていなければ使えない', async () => {
    config.projectRoots = [];
    await expect(listDirs(config, root)).rejects.toThrow('projectRoots');
  });

  it('外を指すシンボリックリンクはたどれない', async () => {
    const link = path.join(root, 'link');
    try {
      fs.symlinkSync(path.join(dir, 'outside'), link, 'junction');
    } catch {
      return; // 権限がなくリンクを作れない環境では確かめない
    }
    expect((await listDirs(config, root)).entries.map((e) => e.name)).not.toContain('link');
    await expect(listDirs(config, link)).rejects.toThrow('ルートフォルダ');
    await expect(createProject(deps(), { mode: 'existing', path: link, agent: 'claude' })).rejects.toThrow('ルートフォルダ');
  });
});

describe('プロジェクトの作成', () => {
  it('既存のフォルダを登録し、設定ファイルの folders に書き足す', async () => {
    const f = await createProject(deps(), { mode: 'existing', path: path.join(root, 'beta'), agent: 'codex', name: 'ベータ' });
    expect(f).toMatchObject({ name: 'ベータ', path: path.join(root, 'beta'), agent: 'codex', allowFullAuto: false, defaultPermissionMode: 'auto' });
    expect(config.folders).toHaveLength(2);
    expect(changed).toBe(1);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.allowedUsers).toEqual(['me@example.com']);
    expect(raw.folders[1]).toEqual({ name: 'ベータ', path: path.join(root, 'beta'), agent: 'codex' });
    // 読み直しても同じ内容になる
    expect(loadConfig(configPath).config.folders[1]).toEqual(f);
  });

  it('新しいフォルダを作って登録する', async () => {
    const f = await createProject(deps(), { mode: 'new', path: root, folderName: 'gamma', agent: 'claude', allowFullAuto: true, defaultPermissionMode: 'full_auto' });
    expect(fs.statSync(path.join(root, 'gamma')).isDirectory()).toBe(true);
    expect(f).toMatchObject({ name: 'gamma', allowFullAuto: true, defaultPermissionMode: 'full_auto' });
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders[1]).toMatchObject({ allowFullAuto: true, defaultPermissionMode: 'full_auto' });
  });

  it('git init を選ぶと .git ができる', async () => {
    await createProject(deps(), { mode: 'new', path: root, folderName: 'repo', gitInit: true, agent: 'claude' });
    expect(fs.existsSync(path.join(root, 'repo', '.git'))).toBe(true);
  });

  it('登録済み・既にあるフォルダ・使えない名前は断る', async () => {
    await expect(createProject(deps(), { mode: 'existing', path: path.join(root, 'alpha'), agent: 'claude' })).rejects.toThrow('登録済み');
    await expect(createProject(deps(), { mode: 'new', path: root, folderName: 'beta', agent: 'claude' })).rejects.toThrow('すでにあります');
    await expect(createProject(deps(), { mode: 'new', path: root, folderName: '../evil', agent: 'claude' })).rejects.toThrow('使えない文字');
    await expect(createProject(deps(), { mode: 'new', path: path.join(dir, 'outside'), folderName: 'x', agent: 'claude' })).rejects.toThrow('ルートフォルダ');
    expect(fs.existsSync(path.join(dir, 'outside', 'x'))).toBe(false);
    expect(config.folders).toHaveLength(1);
  });

  it('登録済みのフォルダでも、別の AI のプロジェクトとしてなら登録できる', async () => {
    const a = path.join(root, 'alpha');
    const f = await createProject(deps(), { mode: 'existing', path: a, agent: 'codex', name: 'alpha（Codex）' });
    expect(f).toMatchObject({ path: a, agent: 'codex' });
    expect(config.folders.map((x) => [x.path, x.agent])).toEqual([[a, 'claude'], [a, 'codex']]);
    const l = await listDirs(config, root);
    expect(l.entries.find((e) => e.name === 'alpha')?.registeredAgents).toEqual(['claude', 'codex']);
    // 同じ AI では2つ目を登録できない
    await expect(createProject(deps(), { mode: 'existing', path: a, agent: 'codex' })).rejects.toThrow('登録済み');
    // 読み直しても両方残る
    expect(loadConfig(configPath).config.folders.map((x) => x.agent)).toEqual(['claude', 'codex']);
  });

  it('使えない AI と、許可なしの full_auto 既定は断る', async () => {
    await expect(createProject(deps(), { mode: 'existing', path: path.join(root, 'beta'), agent: 'claude', defaultPermissionMode: 'full_auto' })).rejects.toThrow('すべて自動');
    available = false;
    await expect(createProject(deps(), { mode: 'existing', path: path.join(root, 'beta'), agent: 'claude' })).rejects.toThrow('使えません');
  });

  it('同じフォルダの Claude と Codex のプロジェクトを別々に並べ替え・色付けできる', async () => {
    const a = path.join(root, 'alpha');
    await createProject(deps(), { mode: 'existing', path: a, agent: 'codex' });
    await reorderProjects(deps(), [
      { path: a, agent: 'codex' },
      { path: a, agent: 'claude' },
    ]);
    expect(config.folders.map((f) => f.agent)).toEqual(['codex', 'claude']);
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders.map((f: { agent?: string }) => f.agent)).toEqual(['codex', undefined]);
    await updateProject(deps(), { path: a, agent: 'claude', color: 'red' });
    expect(config.folders.map((f) => f.color)).toEqual([undefined, 'red']);
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders[1]).toEqual({ path: a, color: 'red' });
  });

  it('同時に作っても設定ファイルの書き足しが失われない', async () => {
    await Promise.all([
      createProject(deps(), { mode: 'new', path: root, folderName: 'p1', agent: 'claude' }),
      createProject(deps(), { mode: 'new', path: root, folderName: 'p2', agent: 'claude' }),
    ]);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // 1件目は手で書いた項目（name なし）のまま残る
    expect(raw.folders.map((f: { name?: string }) => f.name)).toEqual([undefined, 'p1', 'p2']);
  });
});

describe('プロジェクトの並べ替え', () => {
  it('設定ファイルの folders の順を入れ替え、各項目は書かれたまま残す', async () => {
    await createProject(deps(), { mode: 'new', path: root, folderName: 'p1', agent: 'codex' });
    await createProject(deps(), { mode: 'new', path: root, folderName: 'p2', agent: 'claude' });
    const [a, p1, p2] = config.folders.map((f) => f.path);
    changed = 0;
    const res = await reorderProjects(deps(), [
      { path: p2, agent: 'claude' },
      { path: a + path.sep, agent: 'claude' },
      { path: p1, agent: 'codex' },
    ]);
    expect(res.map((f) => f.path)).toEqual([p2, a, p1]);
    expect(config.folders.map((f) => f.path)).toEqual([p2, a, p1]);
    expect(changed).toBe(1);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ name: 'p2', path: p2, agent: 'claude' }, { path: a }, { name: 'p1', path: p1, agent: 'codex' }]);
    expect(raw.allowedUsers).toEqual(['me@example.com']);
    // 読み直しても同じ順になる
    expect(loadConfig(configPath).config.folders.map((f) => f.path)).toEqual([p2, a, p1]);
  });

  it('過不足・重複・形の違う値は断る', async () => {
    await createProject(deps(), { mode: 'new', path: root, folderName: 'p1', agent: 'claude' });
    const [a, p1] = config.folders.map((f) => f.path);
    const c = (p: string, agent: 'claude' | 'codex' = 'claude') => ({ path: p, agent });
    await expect(reorderProjects(deps(), [c(a)])).rejects.toThrow('一覧が変わっています');
    await expect(reorderProjects(deps(), [c(a), c(a)])).rejects.toThrow('一覧が変わっています');
    await expect(reorderProjects(deps(), [c(p1), c(a), c(path.join(root, 'beta'))])).rejects.toThrow('一覧が変わっています');
    // AI が違えば別のプロジェクト
    await expect(reorderProjects(deps(), [c(p1), c(a, 'codex')])).rejects.toThrow('一覧が変わっています');
    await expect(reorderProjects(deps(), 'x')).rejects.toThrow('projects');
    await expect(reorderProjects(deps(), [a, p1])).rejects.toThrow('projects');
    expect(config.folders.map((f) => f.path)).toEqual([a, p1]);
  });
});

describe('プロジェクトの色', () => {
  it('設定ファイルに color を書き、null で消す。ほかの項目はそのまま', async () => {
    const a = path.join(root, 'alpha');
    const e = await updateProject(deps(), { path: a + path.sep, color: 'teal' });
    expect(e.color).toBe('teal');
    expect(config.folders[0].color).toBe('teal');
    expect(changed).toBe(1);
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, color: 'teal' }]);
    expect(loadConfig(configPath).config.folders[0].color).toBe('teal');

    await updateProject(deps(), { path: a, color: null });
    expect(config.folders[0].color).toBeUndefined();
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a }]);
  });

  it('知らない色や未登録のプロジェクトは断る', async () => {
    const a = path.join(root, 'alpha');
    await expect(updateProject(deps(), { path: a, color: '#ff0000' })).rejects.toThrow('色は');
    await expect(updateProject(deps(), { path: a })).rejects.toThrow('color・tags・viewerUrl・hidden');
    await expect(updateProject(deps(), { path: path.join(root, 'beta'), color: 'red' })).rejects.toThrow('登録されていない');
    await expect(updateProject(deps(), { path: 'rel', color: 'red' })).rejects.toThrow('絶対パス');
  });

  it('設定ファイルの color が不正なら読み込みで断る', () => {
    fs.writeFileSync(configPath, JSON.stringify({ folders: [{ path: path.join(root, 'alpha'), color: 'navy' }] }));
    expect(() => loadConfig(configPath)).toThrow('color');
  });
});

describe('プロジェクトの # の候補', () => {
  it('設定ファイルに tags を書き、色は残す。空の配列で消す', async () => {
    const a = path.join(root, 'alpha');
    await updateProject(deps(), { path: a, color: 'teal' });
    const e = await updateProject(deps(), {
      path: a,
      agent: 'claude',
      tags: [{ name: '#B01', description: ' 一つ目 ' }, 'B02', { name: 'b01' }, { name: 'B03', description: '' }, { name: '＃Ｂ０４' }],
    });
    // 先頭の # と説明の前後の空白を除き、全角は半角にし、大文字小文字だけ違う重なりは後を捨てる。文字列だけの項目も受ける
    expect(e.tags).toEqual([{ name: 'B01', description: '一つ目' }, { name: 'B02' }, { name: 'B03' }, { name: 'B04' }]);
    expect(e.color).toBe('teal');
    expect(config.folders[0].tags).toEqual(e.tags);
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, color: 'teal', tags: e.tags }]);
    expect(loadConfig(configPath).config.folders[0].tags).toEqual(e.tags);

    // 色だけ変えても tags は残る
    const e2 = await updateProject(deps(), { path: a, color: null });
    expect(e2.tags).toEqual(e.tags);

    await updateProject(deps(), { path: a, tags: [] });
    expect(config.folders[0].tags).toBeUndefined();
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a }]);
  });

  it('空白や # を含む名前、配列でないものは断る', async () => {
    const a = path.join(root, 'alpha');
    await expect(updateProject(deps(), { path: a, tags: [{ name: 'J 01' }] })).rejects.toThrow('name');
    await expect(updateProject(deps(), { path: a, tags: [{ name: '' }] })).rejects.toThrow('name');
    await expect(updateProject(deps(), { path: a, tags: [{ name: 'a#b' }] })).rejects.toThrow('name');
    await expect(updateProject(deps(), { path: a, tags: 'B01' })).rejects.toThrow('配列');
    await expect(updateProject(deps(), { path: a, tags: [{ name: 'B01', description: 1 }] })).rejects.toThrow('description');
  });

  it('設定ファイルの tags が不正なら読み込みで断る', () => {
    fs.writeFileSync(configPath, JSON.stringify({ folders: [{ path: path.join(root, 'alpha'), tags: [{ name: 'a b' }] }] }));
    expect(() => loadConfig(configPath)).toThrow('tags');
  });
});

describe('プロジェクトのビュワーの URL', () => {
  it('設定ファイルに viewerUrl を書き、ほかの項目は残す。null で消す', async () => {
    const a = path.join(root, 'alpha');
    await updateProject(deps(), { path: a, tags: ['B01'] });
    const e = await updateProject(deps(), { path: a, agent: 'claude', viewerUrl: ' https://example.test:8443 ' });
    expect(e.viewerUrl).toBe('https://example.test:8443/');
    expect(e.tags).toEqual([{ name: 'B01' }]);
    expect(config.folders[0].viewerUrl).toBe('https://example.test:8443/');
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, tags: [{ name: 'B01' }], viewerUrl: 'https://example.test:8443/' }]);
    expect(loadConfig(configPath).config.folders[0].viewerUrl).toBe('https://example.test:8443/');

    // 色だけ変えても viewerUrl は残る
    const e2 = await updateProject(deps(), { path: a, color: 'red' });
    expect(e2.viewerUrl).toBe('https://example.test:8443/');

    await updateProject(deps(), { path: a, viewerUrl: null });
    expect(config.folders[0].viewerUrl).toBeUndefined();
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, color: 'red', tags: [{ name: 'B01' }] }]);
  });

  it('http(s) でない URL は断る', async () => {
    const a = path.join(root, 'alpha');
    await expect(updateProject(deps(), { path: a, viewerUrl: 'file:///C:/x.html' })).rejects.toThrow('viewerUrl');
    await expect(updateProject(deps(), { path: a, viewerUrl: 'https://u:p@example.test/' })).rejects.toThrow('viewerUrl');
    await expect(updateProject(deps(), { path: a, viewerUrl: 'not a url' })).rejects.toThrow('viewerUrl');
    await expect(updateProject(deps(), { path: a, viewerUrl: 1 })).rejects.toThrow('viewerUrl');
  });

  it('設定ファイルの viewerUrl が不正なら読み込みで断る', () => {
    fs.writeFileSync(configPath, JSON.stringify({ folders: [{ path: path.join(root, 'alpha'), viewerUrl: 'javascript:alert(1)' }] }));
    expect(() => loadConfig(configPath)).toThrow('viewerUrl');
  });
});

describe('プロジェクトの非表示', () => {
  it('設定ファイルに hidden: true を書き、ほかの項目は残す。false で消す', async () => {
    const a = path.join(root, 'alpha');
    await updateProject(deps(), { path: a, color: 'red' });
    const e = await updateProject(deps(), { path: a, agent: 'claude', hidden: true });
    expect(e.hidden).toBe(true);
    expect(e.color).toBe('red');
    expect(config.folders[0].hidden).toBe(true);
    let raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, color: 'red', hidden: true }]);
    expect(loadConfig(configPath).config.folders[0].hidden).toBe(true);

    // 色だけ変えても hidden は残る
    const e2 = await updateProject(deps(), { path: a, color: 'teal' });
    expect(e2.hidden).toBe(true);

    await updateProject(deps(), { path: a, hidden: false });
    expect(config.folders[0].hidden).toBeUndefined();
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(raw.folders).toEqual([{ path: a, color: 'teal' }]);
    expect(loadConfig(configPath).config.folders[0].hidden).toBeUndefined();
  });

  it('true / false / null 以外は断る', async () => {
    const a = path.join(root, 'alpha');
    await expect(updateProject(deps(), { path: a, hidden: 'yes' })).rejects.toThrow('hidden');
    await expect(updateProject(deps(), { path: a, hidden: 1 })).rejects.toThrow('hidden');
  });

  it('設定ファイルの hidden が不正なら読み込みで断る', () => {
    fs.writeFileSync(configPath, JSON.stringify({ folders: [{ path: path.join(root, 'alpha'), hidden: 'yes' }] }));
    expect(() => loadConfig(configPath)).toThrow('hidden');
  });
});

describe('補助関数', () => {
  it('ルートの内側かどうか', () => {
    expect(isInside(path.resolve('/a'), path.resolve('/a'))).toBe(true);
    expect(isInside(path.resolve('/a'), path.resolve('/a/b'))).toBe(true);
    expect(isInside(path.resolve('/a'), path.resolve('/ab'))).toBe(false);
    expect(isInside(path.resolve('/a'), path.resolve('/'))).toBe(false);
  });

  it('フォルダ名', () => {
    expect(validFolderName('my-app')).toBe(true);
    expect(validFolderName('日本語')).toBe(true);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a:b', 'con', 'NUL.txt', ' a', 'a.']) expect(validFolderName(bad)).toBe(false);
  });
});

describe('担当範囲の設定', () => {
  it('指定の AI だけを更新し、再読込と自動への復帰に対応する', async () => {
    const f = config.folders[0];
    const key = { path: f.path, agent: f.agent };
    await updateProject(deps(), { ...key, scope: '  翻訳と校正  ' });
    await updateProject(deps(), { ...key, hidden: true });
    expect(loadConfig(configPath).config.folders[0]).toMatchObject({scope:'翻訳と校正', hidden:true});
    for (const scope of [false, 'x'.repeat(401)]) {
      await expect(updateProject(deps(), { ...key, scope })).rejects.toThrow('担当範囲');
    }
    await updateProject(deps(), { ...key, scope: null });
    expect(loadConfig(configPath).config.folders[0].scope).toBeUndefined();
  });
});

it('ACP と組み込み AI を同じフォルダに登録でき、再読込でも権限を広げない', async () => {
  const folder = path.join(root, 'alpha');
  const req = { mode: 'existing', path: folder, agent: 'acp-Local' } as const;
  await expect(createProject(deps(), { ...req, allowFullAuto: true })).rejects.toThrow('毎回確認');
  await createProject(deps(), req);
  const loaded = loadConfig(configPath).config;
  expect(loaded.folders.map(f => f.agent)).toEqual(['claude', 'acp-Local']);
  expect(loaded.folders[1].defaultPermissionMode).toBe('ask');
  const dirs = await listDirs(loaded, root);
  expect(dirs.entries.find(e => e.name === 'alpha')?.registeredAgents).toEqual(['claude', 'acp-Local']);
});
