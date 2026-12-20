# AGENTS.md — Codex 向け作業ガイド

このリポジトリは、Claude（Claude Code）と Codex で分担して開発します。Codex の担当は **Codex 用の Driver** です。

まず次の2つを読んでください。
- [docs/architecture.md](docs/architecture.md) — 全体構成と担当表
- [docs/protocol.md](docs/protocol.md) と [packages/shared/src/protocol.ts](packages/shared/src/protocol.ts) — Hub との契約

## 担当範囲

変更してよい場所:
- `packages/driver-codex/**`
- `packages/web/src/agents/codex/**`（Codex 固有の表示部品が必要になった場合のみ）
- [docs/protocol.md](docs/protocol.md) の「Codex」の対応表

変更しない場所（必要なら依頼として書く）:
- `packages/hub/**`、`packages/web/**`（上の例外を除く）、`packages/driver-claude/**`
- `packages/runner/**`（Claude 担当）
- `CLAUDE.md`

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

- 文書とコメントは日本語で書く。
- Node.js（現行 LTS）+ TypeScript、ESM。パッケージ管理は npm workspaces。
- コミットとプッシュはユーザーに頼まれたときだけ行う。本番反映の依頼には、その変更のコミットと公開リポジトリの main へのプッシュも含む。
- 本番に反映するときは、最新の `origin/main` を基に専用の worktree で依頼分だけをコミットし、`node scripts/nightly/ship.mjs` で検証・プッシュ・反映予約を行う。作業中のセッションを止めず、予約と反映完了を区別して報告する。
- API キー、トークン、`.env` はコミットしない。

## Todo（aidb。2026-12-01 から）

AgentPWA の作業（後回しの直し・不具合・改善・夜の作業・Claude への依頼）は、GitHub の Issue ではなく aidb の DB `agentpwa`（非公開）の Todo に置く。決まりは [docs/night-work.md](docs/night-work.md)。PWA では AgentPWA のプロジェクトの「Todo」で見られる。

以下は昼のセッションでの操作。夜の自動作業では Todo を直接更新せず、次の「夜の自動作業」に従う。

- **会話の最初**: 作業の話なら `aidb --db agentpwa prime`（作業中・すぐ着手できるもの・人が最近変えたもの）。一覧は `aidb --db agentpwa ls todo --filter '{"status":{"nin":["done","canceled"]}}' --fields id,title,status,agent,area,night`。項目は `aidb --db agentpwa describe`
- **Issue は作らない**。外の人の Issue は夜に Todo に移る
- **後回しにする**: 今の作業を止めない直し・今やらなくてよい直しは、その場で直さずに Todo にしてよい（`aidb --db agentpwa add todo --json '{"title":"…","detail":"…","agent":"codex","area":"driver-codex","kind":"不具合","night":true,"night_mode":"auto"}' --actor codex:<会話の短い名前>`。使い勝手が大きく変わるものは `night_mode` を `ask`、Claude の担当なら `agent` を `claude` にして `area` も担当箇所に合わせる。夜に回さないものは `night` を付けない）。ユーザーには 1 行で「AP-xxxx にして夜に回した」と伝える
- **始める・終える**: `aidb --db agentpwa claim AP-xxxx --actor codex:…` → 作業 → `aidb --db agentpwa set AP-xxxx status=done done_on=YYYY-MM-DD commit=<コミット> --actor codex:…`（結果は `result`、返事を待つものは `status=waiting` とコメント）
- **コメント**: `aidb --db agentpwa add comment --json '{"todo":"AP-xxxx","body":"…"}' --actor codex:…`。人の欄（`answer`・`memo`）は書かない（API が断る）
- 本文は会話の文脈が無くても分かるように書く。Todo は非公開なので具体的に書いてよい。**コミット・コードには写さない**（リポジトリは公開）。コミットには `AP-xxxx` を書いてよい
- Todo の JSON ファイルを直接書かず、必ず `aidb` の CLI で書く。スキーマの定義は `scripts/nightly/todo.mjs`、反映は `node scripts/nightly/todo.mjs schema`。スキーマの変更が必要なら Claude への依頼として Todo に置く

## 夜の自動作業

- 毎晩 0:30 に、ログの解析と「夜にやる」（`night`）の Todo の消化が自動で動く（決まりは [docs/night-work.md](docs/night-work.md)）。内部の処理・小さい不具合・UI の調整は自動で本番に入り、使い勝手が大きく変わるものは取り込む前に朝の報告のセッションで確認する。
- 夜の Codex の進め方は [scripts/nightly/codex-night-prompt.md](scripts/nightly/codex-night-prompt.md)。渡された Todo と人のコメント・`answer`・`memo` を読み、指定された `RESULT` に結果を書く。Todo・GitHub の更新と git の branch・add・commit・push は行わず、`run-night.mjs` に任せる。Claude 側の変更が要るなら結果の `newTodos` に書く。
- リポジトリは公開。コミット・コードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない。
