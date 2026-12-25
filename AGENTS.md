# AGENTS.md — Codex 向け作業ガイド

このリポジトリの PWA は Claude と Codex が共同で開発します。共通機能は依頼を受けた側が実装から検証・反映まで担当します。

まず次の2つを読んでください。
- [docs/architecture.md](docs/architecture.md) — 全体構成と担当表
- [docs/protocol.md](docs/protocol.md) と [packages/shared/src/protocol.ts](packages/shared/src/protocol.ts) — Hub との契約

## 担当範囲

- 会話の開始時と再開時には、このファイルと `docs/architecture.md` の担当表で現在の分担を確認します。古い会話に残る「Codex は Driver のみ」という分担は廃止しました。
- 共通機能は [担当表と実装方針](docs/architecture.ja.md#2-ディレクトリと担当) を参照し、Claude で先行した操作・表示に合わせます。新しい AI でも同じ操作になるよう、共通の処理と全 AI 対象のテストを優先します。
- Codex 用の Driver と表示部品、Web・Hub・Runner の共通機能、スクリプト、テスト、文書は Codex が直接変更できます。複数のパッケージにまたがる場合も、同じ作業として最後まで進めます。
- Claude 用の Driver（`packages/driver-claude/**`）、Claude 専用の表示・認証・CLI 連携、`CLAUDE.md` など、Claude 固有の部分だけを Claude に依頼します。共通部分は依頼を受けた側が対応します。

`packages/shared/**` は共同管理です。変更は直接入れてよいですが、そのたびに docs/protocol.md の変更履歴に追記し、Claude 側の対応が要るものは docs/protocol.md の「Claude への依頼」か Todo（`agent` を `claude` にする）に書きます。

## 作るもの: `packages/driver-codex`

`codex app-server`（JSON-RPC 2.0 over stdio）を子プロセスとして起動し、`AgentDriver` インターフェースを実装します。

```ts
import type { AgentDriver } from '@agentpwa/shared';
export function createCodexDriver(options?: { codexPath?: string }): AgentDriver;
```

要件:
1. **ChatGPT プランのログインで動かす**: `OPENAI_API_KEY` などで API キー課金になる状態なら、`checkAuth()` で `auth: 'api_key'` を返す。ログインしていなければ `auth: 'none'` を返す。
2. **対応付け**（詳細は docs/protocol.md の表を埋めながら確定する）
   - 開始: `thread/start` → `turn/start`
   - 再開: `thread/resume`。`thread.id` を `resume_token` イベントで返す
   - 中断: `turn/interrupt`
   - 実行中の追加指示: `turn/steer`
   - コマンド実行やファイル変更の承認リクエストは `approval_request` に変換する。`FileChange` には差分の行数と diff を入れる
   - ユーザー入力の要求（`tool/requestUserInput` など）は `question` に変換する
3. **状態遷移**: docs/protocol.md の「状態遷移」と「Driver が守ること」に従う。
4. **単体で試せる**: `scripts/try.ts` で、Hub なしで Driver を起動できるようにする。
5. **フィクスチャ**: `fixtures/` に、実セッションから記録した JSONL を3本以上置く（承認・質問・中断）。
6. **テスト**: app-server をモックした単体テストを置く。実際の CLI を使うテストは、手動実行用として分ける。

app-server のメソッド名や形は版によって変わる可能性があります。公式ドキュメントと、手元の `codex` の版で確認してから実装してください。確認した版は `packages/driver-codex/README.md` に書いてください。

## 共通ルール

- UI の追加・変更時は [情報の出し分け](docs/ui-guidelines.ja.md#情報の出し分け) に従い、印で足りる状態、ホバーや詳細に置く補足、その場で全文を示す内容を分ける。
- UI のモックは HTML で作り、既存の画面部品・スタイル・アイコンなどのコードを再利用して、変更対象以外の見た目を実際の画面にそろえる。
- モックや案の提示を依頼されたら、まず提示して実装の指示を待つ。提示しただけでは実装・本番反映に進まない。この場合は以下の通常の開発手順よりも優先する。
- 公開用の README・CONTRIBUTING・docs の文書は英語版（`.md`）と日本語版（`.ja.md`）を同時に更新する。[更新手順](CONTRIBUTING.ja.md#ドキュメントを更新する)を参照。作業指示とコードのコメントは日本語で書く。
- Node.js（現行 LTS）+ TypeScript、ESM。パッケージ管理は npm workspaces。
- 通常の開発依頼では、ユーザーが別の指定をしない限り、Codex の判断で検証・コミット・プッシュ・本番反映まで進める。調査だけの依頼や夜の自動作業には適用しない。
- 最新の `origin/main` を基に専用の worktree で作業し、並行作業や未依頼の変更を含めない。公開用の差分を確認してからコミットし、`node scripts/nightly/ship.mjs` で型検査・テスト・ビルド、通常のプッシュと反映予約を行う。
- 取り込みは同じリポジトリ内で自動的に順番待ちになる。個別のテストを先に済ませ、全体検査は ship に任せる。受付後はその worktree の HEAD やファイルを動かさず、同じ依頼を再実行しない。ほかの依頼と一緒に検証されることがあるため、自分のコミットは結果の `source`、取り込み先は `to` で確認する。
- 本番の `dist` に直接コピーしない。配信ファイルと Git の不一致で反映が止まったら、上書きせず [照合と復旧手順](docs/night-work.md) に従って変更元を確認する。
- 作業中のセッションを止めない。再起動待ちの場合は予約状況を確かめ、反映済みと区別して報告する。反映後は配信内容と稼働を確認する。
- API キー、トークン、`.env` はコミットしない。

### Windows での開発

- 昼の通常開発は共通の [作業スクリプト](docs/work.md) を使う。起点で `node scripts/work.mjs start <作業名> [検索語]` を一度実行すると、最新の専用 worktree・依存・担当表・契約の索引・aidb prime がそろう。重ねて取得せず、作成先で関連箇所を読む。調査だけなら `context [検索語]` を使う。
- 作成先で `node scripts/work.mjs check <テストファイル...>`、画面は `preview <ローカルURL>`。単独の ship 後は `node scripts/work.mjs status <コミット>` で反映済みか予約中かを確かめる。

- Windows PowerShell 5.1 では `Get-Content -Encoding UTF8` を使う。検索は `rg -n 語 packages/hub packages/web -g '*.ts'` のようにパスを列挙する。外部コマンドの出力を途中で切ると終了コードが -1 になるため、`git log -n 5` や `$rows = rg ...` の後で `$rows | Select-Object -First 5` を使う。検索の該当なしと実行エラーを区別する。
- `git fetch origin main`、worktree の作成、コミット、ship は .git への書き込みや通信を伴う。通常の読み取りとは分け、必要な操作ごとに所定の承認を使う。別の worktree の版はまず `git worktree list --porcelain` で確認する。所有者の検査を無効にしない。
- 検証は専用 worktree で行う。依存がなければ `npm ci --no-audit --no-fund`。制限下で親フォルダを列挙できない PC の Vite・Web の Vitest・esbuild や、`os.userInfo()` が使えない PC の tsx は、初回から対象を絞って所定の承認を受けて実行する。型検査は制限内でも可能。全体検査は ship に任せ、並行して重ねない。夜の自動作業では夜専用の手順を優先する。
- ブラウザ検証には共通の `playwright-core` とインストール済みの Chrome / Edge を使う。Node.js で `const { chromium } = require('playwright-core')`、起動時は `{ channel: 'chrome', headless: true }`（Edge は `msedge`）。他の作業の一時フォルダに依存しない。

## Todo（aidb。2026-12-01 から）

AgentPWA の作業（後回しの直し・不具合・改善・夜の作業・Claude への依頼）は、GitHub の Issue ではなく aidb の DB `agentpwa`（非公開）の Todo に置く。決まりは [docs/night-work.md](docs/night-work.md)。PWA では AgentPWA のプロジェクトの「Todo」で見られる。

以下は昼のセッションでの操作。夜の自動作業では Todo を直接更新せず、次の「夜の自動作業」に従う。

- **会話の最初**: 作業の話なら `aidb --db agentpwa prime`（作業中・すぐ着手できるもの・人が最近変えたもの）。一覧は `aidb --db agentpwa ls todo --fields id,title,status,agent,area,night`。項目は `aidb --db agentpwa describe`。Windows PowerShell 5.1 では外部 CLI に JSON を引数で直接渡すと引用符が消えるため、下のように項目ごとに渡す。
- **Issue は作らない**。外の人の Issue は夜に Todo に移る
- **後回しにする**: 今の作業を止めない直し・今やらなくてよい直しは、その場で直さずに Todo にしてよい（`aidb --db agentpwa add todo 'title=…' 'detail=…' agent=codex area=driver-codex kind=不具合 night=true night_mode=auto --actor codex:作業名`。使い勝手が大きく変わるものは `night_mode` を `ask`、Claude の担当なら `agent` を `claude` にして `area` も担当箇所に合わせる。夜に回さないものは `night` を付けない）。ユーザーには 1 行で「AP-xxxx にして夜に回した」と伝える
- **始める・終える**: `aidb --db agentpwa claim AP-xxxx --actor codex:…` → 作業 → `aidb --db agentpwa set AP-xxxx status=done done_on=YYYY-MM-DD commit=<コミット> --actor codex:…`（結果は `result`、返事を待つものは `status=waiting` とコメント）
- **コメント**: `aidb --db agentpwa add comment todo=AP-xxxx 'body=…' --actor codex:作業名`。人の欄（`answer`・`memo`）は書かない（API が断る）
- 本文は会話の文脈が無くても分かるように書く。Todo は非公開なので具体的に書いてよい。**コミット・コードには写さない**（リポジトリは公開）。コミットには `AP-xxxx` を書いてよい
- Todo の JSON ファイルを直接書かず、必ず `aidb` の CLI で書く。スキーマの定義は `scripts/nightly/todo.mjs`、反映は `node scripts/nightly/todo.mjs schema`。共通のスキーマも Codex が対応する

## 夜の自動作業

- 毎晩 0:30 に、ログの解析と「夜にやる」（`night`）の Todo の消化が自動で動く（決まりは [docs/night-work.md](docs/night-work.md)）。内部の処理・小さい不具合・UI の調整は自動で本番に入り、使い勝手が大きく変わるものは取り込む前に朝の報告のセッションで確認する。
- 夜の Codex の進め方は [scripts/nightly/codex-night-prompt.md](scripts/nightly/codex-night-prompt.md)。渡された Todo と人のコメント・`answer`・`memo` を読み、指定された `RESULT` に結果を書く。Todo・GitHub の更新と git の branch・add・commit・push は行わず、`run-night.mjs` に任せる。Claude 側の変更が要るなら結果の `newTodos` に書く。
- リポジトリは公開。コミット・コードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない。
