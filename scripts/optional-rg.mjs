// 該当なしも正常な調査だけで使う。存在を必須とする検査は直接 rg を実行する。
import { spawnSync } from 'node:child_process';

const result = spawnSync('rg', process.argv.slice(2), { stdio: 'inherit' });
if (result.error) console.error(result.error.message);
if (result.signal) console.error(`rg が ${result.signal} で終了しました`);
// 一致した行だけを標準出力に流す。起動失敗、シグナル、読込・構文エラーは成功にしない。
process.exitCode = result.error || result.signal ? 2 : result.status === 1 ? 0 : result.status ?? 2;
