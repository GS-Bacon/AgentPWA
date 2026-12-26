# 夜の自動作業と Todo

**日本語** · [English](night-work.md) · [ドキュメント一覧](README.ja.md)

ユーザーが使っていない夜のあいだに、AgentPWA のログを解析して、不具合・性能・使い勝手を直す仕組み（2026-11-30、ユーザーの指示）。スクリプトと AI への指示書は `scripts/nightly/`。

作業（後回しの直し・不具合・改善・夜の作業）は、GitHub の Issue ではなく、aidb の DB `agentpwa` の Todo に置く（2026-12-01 から）。

## 決まり（ユーザーが決めたこと）

- 毎日 0:30 に動かす。ただし前の夜から PWA でのユーザーの発言が 0 件の日は、何もしない（報告も出さない）
- Windows では、自分以外の `night-work` が 1 件だけなら、その終了を待つ。対象を限定するには環境変数 `AGENTPWA_WAIT_TASK_PATH` にタスクのフォルダ（例 `\Example\`）を指定する。
- 本番の Hub に自動で反映してよい。ただし**使い勝手が大きく変わるものは、取り込む前にユーザーに確認する**。内部の処理・小さい不具合の修正・UI の調整は自動で取り込む
- [担当表](architecture.ja.md#2-ディレクトリと担当) に従い、Claude と Codex のどちらにも共通の Web・Hub・Runner・テスト・文書・スクリプトを割り当てられる。同じ Todo は一方が担当し、専用の Driver・表示・作業ガイドは各 AI に任せる。共通プロトコルの変更は両者とも朝に確認する。
- 朝の報告は PWA の上で行う（AgentPWA のプロジェクトに「夜の作業 MM/DD」のセッションができる）
- GS-Bacon/AgentPWA は公開リポジトリ。ログ・会話の中身（セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名）はコミット・コードに書かない（Todo は非公開なので書いてよい）

## Todo（aidb の DB `agentpwa`）

### なぜ Issue をやめたか

- Todo は非公開の場所にあるので、本文に会話の文脈・ログ・パスをそのまま書ける（Issue は公開で、漏れを避けて書く手間と、漏れの確かめが要った）
- PWA の Todo のペイン（docs/architecture.md の 5.2）で、スマホから見て直せる。夜の判断待ち・確認待ちは「人に聞くもの」に出て、Web Push で知らせる
- `blocked_by`・親子・コメントの往復を持てる

### 置き場所

- DB は非公開の同期フォルダにあり、`~/.aidb/registry.json` に `agentpwa` で登録している。リポジトリには置かない。検索用の写しと変更履歴は PC の中（`aidb cache agentpwa local`）
- PWA では、設定ファイルの folders の AgentPWA（Claude）と AgentPWACodeX（Codex）の両方に `"aidb": { "db": "agentpwa" }` を書いて結んでいる。Hub のトークン（`aidb token create agentpwa --role human --db …`）にこの DB を入れる
- スキーマは `node scripts/nightly/todo.mjs schema` が入れる（何度流しても同じ。スキーマを変えるときは `todo.mjs` の `TODO_SCHEMA`・`COMMENT_SCHEMA` を直して流す）

### コレクション

`todo`（ID は `AP-xxxx`）:

| 項目 | 中身 | 人が書けるか |
|---|---|---|
| `title`・`detail` | 題と本文。本文は会話の文脈が無くても分かるように（起きていること・再現・関係するファイル・分かったこと・終わりの条件） | 題だけ |
| `status` | `todo` / `doing` / `waiting`（判断待ち）/ `review`（夜に作ったブランチの確認待ち）/ `done` / `canceled` | 書ける |
| `night`・`night_mode` | 夜にやってよいか。`auto` = 確かめて自動で取り込む、`ask` = 作るまで（取り込む前に確認） | 書ける |
| `agent`・`area`・`kind` | 担当の AI（claude / codex）、直す場所（hub・web など）、種類（不具合・改善・作業・質問） | 書ける |
| `priority`・`due`・`assignee` | 優先度・期限・担当（claim で会話の名前） | 書ける |
| `parent`・`blocked_by` | 親、先に終わらせるもの | 読むだけ |
| `result`・`branch`・`commit`・`done_on` | 終わったときの記録、夜のブランチ `night/AP-xxxx`、取り込んだコミット | `done_on` だけ |
| `issue` | GitHub の Issue から移したものの元の番号（古いコミットの `#番号` をたどる） | 読むだけ |
| `answer`・`memo` | 人の答え・人から AI へのメモ（AI は読むだけ） | 書ける |

`comment`（ID は `CM-xxxx`）: Todo へのコメント。夜の AI の報告・問いと、人の答えを何往復でも残す。書いた人は `created_by`（人は `human:`）。

画面: タブは担当の AI（Claude / Codex）、まとまりは `area`。「人に聞くもの」は、`kind=質問` で終わっていないもの、`night` かつ `waiting`、`review`。

### GitHub の Issue

- 自分たちでは作らない（リポジトリの `.claude/settings.json` が `gh issue create` を断る）
- 外の人が作った Issue は、夜に `todo.mjs import-issues` が Todo に移して閉じる（「非公開の Todo に移した」とコメントする）。外の人の Issue には「夜にやる」を付けない（中身をそのまま夜の AI に渡さないため。人が読んで付ける）
- 2026-12-01 に、開いていた Issue（#7・#8・#9）を移して閉じた。#1 は済んでいたので閉じた

## 流れ（`run-night.mjs`）

| 段 | すること | 誰が |
|---|---|---|
| ① 集計 | `hub.db` のイベント、Hub の常設ログ（`~/.agentpwa/logs`。docs/architecture.md の 7.1）、Runner と再起動のログを集計して `~/.agentpwa/nightly/<日付>/metrics.md` に書く。発言が 0 件ならここで終える | `collect-metrics.mjs` |
| ② 待つ | 他の夜間タスクが終わるのを待つ（5:30 まで） | スクリプト |
| ③ Todo の用意 | 開いている GitHub の Issue を Todo に移す。判断待ち・確認待ちで、いちばん新しいコメントが人のもの（画面で答えた）を `todo` に戻す。aidb に届かなければ、振り返りと作業をせずに報告する | `todo.mjs` |
| ④ 振り返り | ログと、AgentPWA の昼のセッションのまとめ（`digest.md`）から、直すべき点を Todo の案にする（1 晩 5 件まで）。スクリプトが `night` を付けて Todo にする | Claude（`reflect-prompt.md`） |
| ⑤ 作業 | `night` で `todo`（`blocked_by` が済んだもの）と、前の夜に `doing` のまま残ったものを、Todo ごとのブランチ `night/AP-xxxx` に作る。手を付けるときに `doing`（担当 `claude:夜の作業` / `codex:夜の作業`）にする。Claude は `AgentPWA-night`（worktree）、Codex は `AgentPWA-night-codex`（clone、sandbox）で同時に動く。7:30 で打ち切る | Claude（`night-prompt.md`）・Codex（`codex-night-prompt.md`） |
| ⑥ 取り込み | `AgentPWA-night-merge` で origin/main の上に cherry-pick し、担当範囲・公開できない語・typecheck・test・build を確かめる。`night_mode=auto` で使い勝手が変わらないものは main に push して `done` にする。`ask` と使い勝手が変わるものは origin の `night/AP-xxxx` に push して `review` にする | `integrate.mjs` |
| ⑦ 反映 | 本番の `AgentPWA-hub` を origin/main に上げる。対応する Hub は稼働中に更新する。プロセスの再起動が必要なときだけ、起動中・作業中・許可待ち・質問待ちがすべて終わるまで待つ。起動できなければ前の版に戻す。今夜取り込んだものが無くても、本番が main より遅れていれば流し直し、期限までに再起動できなければ待ち続ける反映（`--detach`、12 時間）を残す。後から流した反映があれば古い待ちは降りる。本番が遅れたままなら朝の報告に出す | `deploy-hub.mjs` |
| ⑧ 報告 | `report.md` を書き、PWA に朝の報告のセッションを作る。確認待ち・判断待ちはそのセッションで聞く（画面の Todo で答えてもよい） | スクリプト・Claude（`morning-prompt.md`） |

Todo の状態・コメントの書き込み（`todo.mjs` の `api()`）は、aidb に届かない（HTTP の応答が無い）ときに原因のコード（`ECONNREFUSED`・`ECONNRESET` など）を文言に入れ、aidb サーバーを確かめて（止まっていれば起こす）間をあけて 3 回まで試し直す。コメントの POST は二重にならないよう、断られた（`ECONNREFUSED`）ときだけ試し直す。夜の作業の後の更新（`touch`）はコメントが書けなくても状態を先に直し、書けなかったものは反映の前にもう一度まとめて試す（コメントは同じ本文が付いていなければ足す）。最後まで書けなければ朝の報告の「その他」に出す。動作確認は `node --test scripts/nightly/todo.test.mjs`。

Todo の状態・コメント、GitHub への push はスクリプトだけが行い、夜の AI には書かせない（`night-settings.json` で断る。aidb は読むだけ許す。Codex は sandbox でネットワークが無い）。push の前に、設定ファイル（プロジェクトの名前・パス・タグ・マシン・許可したユーザー）とセッションの題から作った語の一覧で、コミットに漏れが無いかを確かめる（`lib.mjs` の `forbiddenTerms`）。

### 夜の結果と Todo

| 結果 | Todo |
|---|---|
| 取り込んだ | `done`・`done_on`・`result`・`commit`、コメントにコミットへのリンク |
| 確認待ち | `review`・`branch`。朝の報告のセッションで「取り込む・やめる・直してから」を答える。画面でコメントを書けば、次の夜に `todo` に戻って直す |
| 判断待ち・取り込めなかった | `waiting`、コメントに問い。画面でコメントで答えると、次の夜に `todo` に戻る。やめるなら人が `canceled` にする |
| 終わらなかった・手を付けなかった | `todo` に戻す（次の夜にまたやる） |

### コマンドの失敗を調べる

`collect-metrics.mjs` は Claude（Bash・PowerShell）と Codex の実行を分け、`metrics.json` の `db.projectWork`（昼のまとめと同じ本体の範囲）・`db.work`（全体）と `metrics.md` に出す。従来の `db.commands` も残す。失敗率は子も含む完了通知をセッションとツール ID でまとめ、再試行は別に数える。原因は推定で、終了コードが取れない場合は不明。作業効率の統計にはコマンド本文・出力・識別子を含めない。

編集時間は期間中に running から idle まで記録され、承認・入力待ちを挟まず、本流の編集ツールを使ったターンの中央値。シェル経由だけの書き換えは含まない。コマンド実行時間の割合では重複時間を除く。工程別は編集の有無を問わず本流で開始・終了したコマンドの延べ時間で、複合コマンドは一分類とする。最も多くのセッションで一致したコマンド要約のセッション数も出す。振り返りで昼の記録と照合し、未対応で効果を裏付けられた自動化候補を通常の `newTodos` に含める。

本体開発の `db.projectWork` には、同条件の編集でトークンの内訳を取得できた件数と、未キャッシュ入力・キャッシュ入力・出力それぞれの中央値も出す。本流の通知に直近値と累計の両方があるとき、同じ累計の再通知を除いて直近値を合計する。通知の欠落があると実際より少なくなる。

原因は出力の特徴を使った推定。複合コマンドでは途中のエラーを拾うこともある。反映のテストが失敗したら、結果の末尾に補った試験名を手がかりに個別で再現を確認する。競合は最新の main との差分を調べて解消し、未完了の反映を並行して再送しない。終了コードだけで成功に変更しない。

## 昼のセッションから夜に回す

今の作業を止めない直し・今やらなくてよい直しは、その場で直さずに Todo にしてよい。

```sh
aidb --db agentpwa add todo 'title=…' 'detail=…' agent=claude area=hub kind=不具合 night=true night_mode=auto --actor claude:作業名
```

- 使い勝手が大きく変わるものは `night_mode` を `ask` に。共通の作業では担当する側を `agent` に指定する
- 本文は会話の文脈が無くても分かるように書く。非公開なので具体的に書いてよい
- 夜に回さず、人が選ぶまで置いておくものは `night` を付けない
- ユーザーには 1 行で「AP-xxxx にして夜に回した」と伝える

## 動かし方

```powershell
# 試し（Todo と GitHub に書かず、AI も動かさない。集計・Todo の用意・作業の場所の用意・今夜の Todo の一覧まで）
node scripts\nightly\run-night.mjs --dry-run --force
# 今夜やる Todo を見る
node scripts\nightly\todo.mjs list
# 登録（毎日 0:30）。止めるときは ~/.agentpwa/nightly/PAUSED.txt を置くか、タスクを無効にする
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nightly\install-task.ps1
```

- ログと報告: `~/.agentpwa/nightly/<日付>/`（`run.log`・`metrics.md`・`digest.md`・`reflect.log`・`claude.log`・`codex.log`・`report.md`）。反映の記録は `~/.agentpwa/nightly/deploy.log`
- 夜の Codex の sandbox（`codex exec -s workspace-write`。Windows の制限トークン）の中では、`os.userInfo()` が `ENOMEM` になり（tsx が読み込み時に呼ぶので `node --import tsx` が落ちる）、作業フォルダの外の親フォルダが読めない（esbuild が `Access is denied` になり Vite・vitest が落ちる）。そのため Codex には typecheck と driver-codex の試験だけを流させ、全体の試験とビルドは取り込み（`integrate.mjs`）が sandbox の外で流す。手元で再現するときは `codex sandbox -P :workspace -C <フォルダ> -- node -e "require('os').userInfo()"`（2026-12-13、codex-cli 0.177.0-alpha.2.1）
  - 製品のコードの不具合ではない（2026-12-14 に切り分けた）。tsx は読み込み時に一時フォルダの名前（`tsx-<ユーザー名>`）を決め、Windows には `process.geteuid` が無いので `os.userInfo()` を例外の処理なしで呼ぶ。Hub の Runner の接続試験（`packages/hub/test/machines.test.ts`）と Runner の attach の試験（`packages/runner/test/runner.test.ts`）は、子プロセスを `node --import tsx …/bin.ts attach` で起動するので、子が tsx の読み込みで落ち、Runner が `connecting` のまま（`waitReady` が false・`launcher.ts` の「Runner 未接続」）になる。Runner 自身の `os.userInfo()`（`paths.ts` の `userName`）は例外を拾っているので、sandbox でも落ちない。Runner の `src` は引数のプロパティ（`constructor(private readonly …)`）を使うので、tsx を外して Node の型の除去だけで動かすこともできない
  - sandbox の外では全部通る（2026-12-14 も、`npm run typecheck` と `npm test` の全体が通った）。再現は `codex sandbox -P :workspace -C <フォルダ> -- node --import tsx -e "0"`（`uv_os_get_passwd returned ENOMEM` で落ちる。codex 26.1209）
- Runner（`packages/runner`）の変更は自動では再起動しない（CLI が全部止まるため）。報告に「手で再起動」と出る
- `package-lock.json` が変わったときは、Hub を止めているあいだに `npm ci` する
- Hub の起動は、ログオン時のタスク「AgentPWA Hub」（`~/.agentpwa/start-hub.ps1`）を `Start-ScheduledTask` で動かして行う（タスクが無ければ WMI）。`start-hub.ps1` は Hub が終わるまで待ち続けるので、タスクの実行時間の制限は無し（`PT0S`）・同時実行は `Parallel` にしておく。Hub の親を生かしておくのは、親 PID が空き番号になると、その番号を再利用したプロセスへの Git Bash の `kill`（親 PID だけで子孫をたどって止める）に Hub と CLI が巻き込まれるため（2026-12-11 に実際に起きた）
- 昼のセッションは専用 worktree で `node scripts/nightly/ship.mjs` を一度実行し、標準出力の結果を待つ。夜の AI には `night-settings.json` の deny で使わせない
  - 全 worktree 共通の Git 管理ディレクトリ内の `agentpwa-ship` に受付表と検査用 worktree を置く。SQLite のトランザクションで昼の ship と夜の integrate の検査・プッシュを直列化する。待っているプロセスが処理を引き継げるので、常駐サービスは不要。別 clone は別の列になる
  - 受付順に最大4件ずつ最新の main に統合する。元のコミットを残すため、分岐した場合は Git 2.38 以降の `merge-tree --write-tree` でマージコミットを作る。競合は該当の依頼だけに返す。各依頼と統合後の公開用差分を検査し、型検査・テスト（Vitest は最大3並列）・ビルドに失敗した組は半分ずつに分けて再検査する
  - 通過した版だけを通常の push で main に送り、組ごとに `deploy-hub.mjs --detach` を一度呼ぶ。外部の更新で push が競合したら一度だけ最新の main で再検査する。結果の `source` は各自の HEAD、`to` は統合後の版。`shipped` はプッシュ成功を示し、反映予約の成否は `notes` で確認する
  - 受付時とプッシュ前に、依頼元に未追跡のファイルや未コミットの差分があれば止める。配信先の `dist` に直接コピーせず、必要なソースを専用 worktree でコミットして取り込む
  - 昼・夜の検査用ビルドから Web と Hub の配信ファイルの一覧と SHA-256 をコミットごとに `agentpwa-ship/builds` に記録する。記録が無いときは対象コミットを別の一時 worktree でビルドする。昼のプッシュ前と昼夜の反映前に、本番 worktree の HEAD に対応する記録と現物を照合する。再起動待ちの後にも再確認し、反映中は他の反映と照合を待たせる。反映後は新しいコミットの記録とも照合する
  - `agentpwa-ship/releases` に検査用ビルドを一時保存する。配信前に再照合し、ディレクトリを入れ替える。Hub の処理や Driver の変更は新しい API と画面を内部で確認してから切り替える（結果は `reloaded`）。失敗したら配信ファイルを戻す。検査結果のハッシュは残し、古い出力は次の記録時に整理する。
  - 待ち受け・設定監視・保存・Runner 接続の実装や依存、共通契約などが変わるときはプロセスの再起動を予約する。ESM が読み込んだ旧版を解放するため、同一プロセスでの追加読み込みは 32 回までにする。待ち時間による許可や質問の取消はしない。状態を取得できない場合も停止しない。対応版では Hub が停止直前にも確認する。再起動でも停止前に検査済みの Hub と Web を用意して照合し、停止後はビルドせずに入れ替える。新版を起動できない場合は、使用中でないことを確認してから停止直前の配信物と先行配信の記録を戻し、再照合して起動する。
  - 再起動を待つ間でも、共通契約（shared の src）・Hub の API 型とルート（api.ts・server.ts）に差がない場合は Web を先に配信する。Hub の HEAD は進めず、配信先 worktree の Git 管理領域に `agentpwa-web.json` で基準と Web の版を記録し、それぞれの検査記録と照合する。Web が新しい API を必要とする変更では必ず契約側にも明記する。
  - 差異で止まった場合は `~/.agentpwa/nightly/deploy.log` や ship の結果で対象ファイルを調べる。配信内容と変更元を退避し、必要な変更を Git に残したことを確かめる。現行 HEAD と同じ配信内容に戻した後、プッシュ前なら ship を再実行し、プッシュ済みなら本番の `deploy-hub.mjs --detach` で再予約する。配信先から照合記録を作らない
  - `--dry-run` は検査枠だけ共有し、単独で検査する。プッシュや反映予約はしない。動作確認は `node --test scripts/nightly/ship-queue.test.mjs scripts/nightly/deploy-guard.test.mjs scripts/nightly/live-update.test.mjs`（ローカルの一時リポジトリを使用）
- 作業の worktree の片付けは `scripts/nightly/prune-worktrees.mjs`（既定は一覧だけ。`--apply` で消す）。夜の作業が ③ の後に `--apply` で流し、消した数と容量・未取り込みのコミットが残る worktree を朝の報告の「その他」に出す（`--skip-prune` で飛ばす）。消すのは、リポジトリと同じフォルダの `AgentPWA-*` と、元のリポジトリの直下の `.work-*`（`scripts/work.mjs start` が作る）のうち、固定のもの（`AgentPWA`・`AgentPWA-hub`・`AgentPWA-night`・`AgentPWA-night-merge`・`AgentPWA-night-codex`）でなく、ロックされておらず、HEAD が origin/main に取り込み済みで、未コミットの変更も未追跡のファイルも無く、Hub のどのセッションの作業フォルダでもなく、HEAD が 6 時間動いていないもの（`ship.mjs` が取り込んだ版のままなら 1 時間。`ship.mjs` がプッシュの後に `~/.agentpwa/nightly/prune-candidates.json` に記録する）。Hub に届かなければ何も消さない。消した worktree のブランチは、取り込み済みなら消す（`main`・`night/*` は残す）。`git worktree remove` の後に `node_modules` のリンク（Windows のジャンクション）だけが入ったフォルダが残るので、通常のファイルが 1 つも無ければ（リンクはたどらずに数える）消す。登録されていない `AgentPWA-*`・`.work-*` で通常のファイルが無いもの（前に消した worktree の残り）も消す（ファイルがあるもの・セッションの作業フォルダは消さない）
