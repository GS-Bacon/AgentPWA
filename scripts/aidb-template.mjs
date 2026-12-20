import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { portable, validate } from './portable.mjs';
import { cli } from '../packages/hub/src/aidb-setup.ts';
import { AIDB_DB_NAME } from '../packages/hub/src/config.ts';

async function main([mode, file, target, ...args]) {
  const apply = args.at(-1) === '--apply';
  if (apply) args.pop();
  const preview = data => JSON.stringify(validate(data), null, 2) + '\n';
  if (mode === 'export' && AIDB_DB_NAME.test(target ?? '') && args.length && args.every(k=>/^[a-z][a-z0-9_]*$/.test(k))) {
    const schemas = [];
    for (const k of args) schemas.push(await cli(['--db',target,'schema','get',k]));
    const json = preview(portable(schemas));
    process.stdout.write(json);
    if (apply) writeFileSync(file, json, {flag:'wx'});
    return;
  }
  if (mode !== 'import' || !target || args.length || statSync(file).size > 256 * 1024) throw Error();
  const data = validate(JSON.parse(readFileSync(file,'utf8')));
  process.stdout.write(preview(data));
  if (!apply) return;
  // 新しいディレクトリを排他的に確保。既存の表への put は行わない。
  const dir = resolve(target);
  mkdirSync(dir);
  const created = await cli(['init','--dir',dir,'--template',',','--agent-doc','no']);
  const db = created.name;
  if (!AIDB_DB_NAME.test(db) || relative(join(dir,'.aidb'),created.path)) throw Error();
  for (const s of data.tables) {
    const state = await cli(['--db',db,'describe']);
    if (state.schema_errors?.length || state.collections.some(c=>c.name===s.name || c.prefix===s.prefix)) throw Error();
    await cli(['--db',db,'schema','put',s.name,'-'],JSON.stringify(s));
  }
  const check = await cli(['check','--dir',dir]);
  if (check.problems?.length || check.ok === false) throw Error();
  console.log('新しい DB を確認しました。');
}
main(process.argv.slice(2)).catch(() => {
  console.error('処理を中止しました。形式、CLI の権限、参照先、新規の保存先を確認してください。作成途中のフォルダは再利用しません。');
  process.exitCode = 1;
});
