import { bundled, bundledAidb, checkBundledAidb } from './distribution.ts';
import { aidbEnv } from './redact.ts';
// 利用者が選んだ登録済みローカルプロジェクトでだけ、公式 CLI の定型操作を行う。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { AIDB_DB_NAME, loadConfig, type HubConfig } from './config.ts';
import { editConfig } from './projects.ts';
import { HttpError } from './sessions.ts';

const templates = new Map([
  ['basic','todo'], ['design','todo,decision'], ['research','todo,knowledge'],
  ['order','todo,order'], ['custom','todo'],
]);
type Cli = (args: string[], input?: string) => Promise<unknown>;

export async function cli(args: string[], input?: string) {
  const win = process.platform === 'win32';
  // npm の Windows 用起動ファイルから実体を特定し、利用者のパスをシェルに渡さない。
  let script = bundled ? bundledAidb : '';
  if (win && !bundled) {
    const bin = path.join(process.env.APPDATA ?? '', 'npm');
    const shim = path.join(bin, 'aidb.cmd');
    const target = path.isAbsolute(shim) && fs.existsSync(shim)
      ? fs.readFileSync(shim, 'utf8').match(/node_modules[\\/][a-zA-Z0-9_-]+[\\/]bin[\\/]aidb\.js/)?.[0]
      : undefined;
    if (!target || !fs.existsSync(path.join(bin, target))) throw new HttpError(503, 'aidb 未導入です。Node.js 24 以上で aidb の npm link を確認してください');
    script = path.join(bin, target);
  }
  try {
    const command = promisify(execFile)(script ? process.execPath : 'aidb', script ? [script, ...args] : args,
      { windowsHide: true, env: aidbEnv(), timeout: 30000, encoding: 'utf8' });
    command.child.stdin?.on('error', () => {});
    command.child.stdin?.end(input);
    const { stdout } = await command;
    return args[0] === 'start' ? null : JSON.parse(stdout);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(503, 'aidb が見つかりません。導入後に Hub を再起動してください', 'aidb が見つかりません');
    // CLI の出力は鍵を含み得る。ブラウザにもログにも出さない。失敗の種類だけを残す。
    throw new HttpError(503, args[0] === 'start' ? 'aidb が停止しています。PC で aidb start を確認してください' : 'aidb の操作に失敗しました。登録と書き込み権限を確認してください', failureKind(e));
  }
}

function failureKind(e: unknown): string {
  const { code, killed } = e as { code?: unknown; killed?: boolean };
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'aidb の出力が大きすぎます';
  if (killed) return 'aidb が時間内に応答しませんでした';
  if (typeof code === 'number') return 'aidb が終了コード ' + code + ' で失敗しました';
  return e instanceof SyntaxError ? 'aidb の応答を読み取れませんでした' : 'aidb を実行できませんでした';
}

let busy = false;

export async function prepareDb(config: HubConfig, file: string, input: { path?: string; template?: string }, run: Cli = cli) {
  const template = templates.get(input.template ?? '');
  const folder = config.folders.find(f => f.path === input.path && !f.machine);
  if (!folder || !template) throw new HttpError(400, '登録済みのこの PC のフォルダと用途を選んでください。SSH は未対応です');
  if (busy) throw new HttpError(409, 'ほかの DB を準備中です。少し待って再試行してください');
  busy = true;
  try {
    const dir = folder.path;
    const explicit = config.folders.find(f => !f.machine && f.path === dir && f.aidb)?.aidb?.db;
    const root = path.join(dir, '.aidb');
    const existing = fs.lstatSync(root, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new HttpError(400, '.aidb の場所を確認してください');
    if (!fs.statSync(dir, {throwIfNoEntry:false})?.isDirectory()) throw new HttpError(400, '登録先のフォルダが見つかりません');
    if (bundled) {
      try { await checkBundledAidb(config.aidb?.url); }
      catch (e) { throw new HttpError(409, (e as Error).message); }
    }
    const registry = await run(['dbs']) as { dbs: Record<string,string> };
    const same = Object.entries(registry.dbs).find(([, p]) => !path.relative(root, p));
    let db = explicit ?? same?.[0];
    if (db && !explicit && !existing) throw new HttpError(409, '登録済み DB が見つかりません。復元後に再試行してください');
    const fresh = !db && !existing;
    if (!db) {
      const result = await run(existing ? ['register', root] : ['init','--dir',dir,'--template',template,'--agent-doc','no']) as { name?: string };
      db = result.name;
    }
    if (!db || !AIDB_DB_NAME.test(db)) throw new HttpError(400, 'aidb の登録名を確認してください');
    const name = db;
    // 作成したばかりの標準 Todo にだけ質問表示を補う。既存 DB の定義は変更しない。
    if (fresh) {
      const schema = await run(['--db', name, 'schema', 'get', 'todo']) as {
        name: string;
        fields: Record<string, unknown>;
        ui?: { questions?: unknown };
      };
      if (schema.name === 'todo' && !schema.ui?.questions && !schema.fields.question && !schema.fields.answer) {
        schema.fields.question = { type: 'longtext', label: '質問', human: 'r' };
        schema.fields.answer = { type: 'longtext', label: '回答', human: 'rw', ai: 'r' };
        schema.ui = { ...schema.ui, questions: { question: { exists: true }, answer: { exists: false } } };
        await run(['--db', name, 'schema', 'put', 'todo', '-'], JSON.stringify(schema));
        await run(['check', '--dir', dir]);
      }
    }
    if (!config.aidb?.token && !Object.hasOwn(config.aidb?.dbTokens ?? {}, name)) {
      await editConfig(file, raw => {
        if (raw.aidb && !config.aidb) throw new HttpError(409, '既存の aidb 設定を確認してください');
        return false;
      });
      const key = 'agentpwa-' + randomUUID();
      const result = await run(['token','create',key,'--role','human','--db',name]) as {token?: string};
      if (!result.token || typeof result.token !== 'string') throw new HttpError(503, 'DB のアクセス権を確認してください');
      try {
        await editConfig(file, raw => {
          const a = (raw.aidb ?? {}) as { token?: string; dbTokens?: Record<string,string> };
          if (a.token || Object.hasOwn(a.dbTokens ?? {}, name) || !Array.isArray(raw.folders) || !raw.folders.some(f => f.path === dir && !f.machine)) throw new HttpError(409, '設定が変わりました。再試行してください');
          raw.aidb = { ...a, dbTokens: { ...a.dbTokens, [name]: result.token } };
          return true;
        });
      } catch (e) {
        await run(['token','revoke',key]).catch(() => {});
        throw e;
      }
      config.aidb = loadConfig(file).config.aidb;
    }
    await run(['start']);
    return { db: name };
  } finally { busy = false; }
}
