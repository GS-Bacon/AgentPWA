# CLAUDE.md — Claude Code 向け作業ガイド

このリポジトリは、Claude（Claude Code）と Codex で分担して開発します。全体構成と担当表は [docs/architecture.md](docs/architecture.md)、Hub と Driver の契約は [docs/protocol.md](docs/protocol.md) と [packages/shared/src/protocol.ts](packages/shared/src/protocol.ts) にあります。

## 担当範囲

変更してよい場所:
- `packages/hub/**`、`packages/web/**`（`packages/web/src/agents/codex/**` を除く）、`packages/driver-claude/**`、`packages/runner/**`（各マシンで常駐する Runner。docs/architecture.md の 6.4）
- [docs/architecture.md](docs/architecture.md)、[docs/protocol.md](docs/protocol.md) の「Claude」の対応表

変更しない場所（Codex の担当）:
- `packages/driver-codex/**`、`packages/web/src/agents/codex/**`、`AGENTS.md`
- Codex 側に必要な変更は、依頼として Todo（`agent` を `codex` にする。下の「Todo」）か PR の説明に書く。

`packages/shared/**` は共同管理です。変更は直接入れてよいですが、そのたびに docs/protocol.md の変更履歴に追記し、Codex 側の対応が要るものは docs/protocol.md の「Codex への依頼」に書きます。

## 前提（変えないこと）

- Claude は、ユーザーがログインした `claude` CLI をヘッドレス（`claude -p` + stream-json）で動かす。Claude Agent SDK と API キーは使わない（従量課金になるため）。
- 公開は `tailscale serve` だけで行う。Hub は `127.0.0.1` でのみ待ち受ける。
- UI はダークテーマのみで、配色は GitHub Primer の dark テーマに合わせる。角丸は操作部品の 6px だけにし、影・グラデーション・ピル型ラベルは使わない（詳細は docs/architecture.md の「デザインの決まり」）。
- セッションはプロジェクト（作業フォルダ）ごとにまとめる（Claude のプロジェクトに近い形）。使う AI（Claude / Codex）はプロジェクトごとに固定し（設定ファイルの folders の agent）、プロジェクト名の横のアイコンで示す。プロジェクトはフォルダと AI の組で、同じフォルダを AI ごとに1つずつ別のプロジェクトとして登録できる。返答待ちのセッションを常に先頭に出す。iPad と Web では、ペインを何枚でも並べられる。
- ワークスペース（ペインの並びに名前を付けて保存する機能）は MVP では作らない。ペインの並びは端末ごとに自動で復元する。

## 共通ルール

- 文書とコメントは日本語で書く。
- ユーザーへの返答（途中経過・最後のまとめを含む）は日本語で書く。
- Node.js（現行 LTS）+ TypeScript、ESM。パッケージ管理は npm workspaces。
- ユーザーが直し・機能を頼んだときは、確かめた（型チェック・テスト・必要ならビルド）上でコミットし、main に取り込んで GitHub にプッシュし、稼働中の Hub に反映するところまでが依頼に含まれる（改めて「コミットして」と頼まれるのを待たない）。頼まれていない変更・調べるだけの依頼・案を出すだけの依頼ではコミットしない。ブランチ名の決まりはない。
  - 作業は別の worktree で行い、ほかのセッションの作業中の変更を混ぜない（自分が変えたファイルだけをコミットする）。
  - `scripts/work.mjs` がある版では、昼の作業は Codex と共通のこのスクリプトで進める（詳しくは docs/work.md があればそれを見る。無い版では従来どおり自分で worktree を作る）。
    - 始める: `node scripts/work.mjs start <英数字とハイフンの名前>`。最新の origin/main から `.work-<名前>` を新しく作り、`npm ci` と文脈の取得を並行で行う。依存が入り終わるまで待つので、その間に別に調べ物をしてよい。
    - 調べる: `node scripts/work.mjs context [検索語]`（Todo・関連する文書などの文脈）。
    - 確かめる: `node scripts/work.mjs check <テストファイル...>` で、変えたところのテストだけを流す。画面は `node scripts/work.mjs preview <ローカルURL>` で確かめる。全体の検査はここでせず、下の ship に任せる。
    - 反映を確かめる: ship の後に `node scripts/work.mjs status <コミット>` で、取り込み・反映がどこまで進んだかを見る。
  - 取り込み・プッシュ・反映は、コミットした worktree で `node scripts/nightly/ship.mjs` をそれだけで（cd や && を付けずに）動かす。遅れていれば `git rebase origin/main` してから流し直す。結果は 1 行の JSON で、`failed` ならその理由を直す。受け付けられた後は、結果が出るまで HEAD やファイルを変えず、ship を流し直さない。自動の取り込みが競合したときは、競合した中身を確かめてから直す。
  - Hub の再起動は、作業中のセッション（自分を含む）を止めるので、作業中のセッションが無いのを待ってから行う。Web だけの変更はビルドだけでよい（再起動は要らない）。
  - 夜の自動作業は別の決まり（docs/night-work.md）に従う。
- API キー、トークン、`.env` はコミットしない。
- キーボードショートカットを足すとき（「〇〇をショートカットで」と頼まれたとき）は、`packages/web/src/lib/shortcuts.ts` の一覧（`SHORTCUTS`、キーが決まっているものは `FIXED_SHORTCUTS`）に足す。一覧に載せれば、設定画面と Alt+/ のショートカット一覧に出て、割り当ても変えられる。手順はファイルの先頭のコメントと docs/architecture.md にある。

## Todo（aidb。2026-12-01 から）

AgentPWA の作業（後回しの直し・不具合・改善・夜の作業・Codex への依頼）は、GitHub の Issue ではなく aidb の DB `agentpwa`（非公開）の Todo に置く。決まりは [docs/night-work.md](docs/night-work.md)。PWA では AgentPWA のプロジェクトの「Todo」で見られる。

- **会話の最初**: 作業の話なら `aidb --db agentpwa prime`（作業中・すぐ着手できるもの・人が最近変えたもの）。一覧は `aidb --db agentpwa ls todo --filter '{"status":{"nin":["done","canceled"]}}' --fields id,title,status,agent,area,night`。項目は `aidb --db agentpwa describe`
- **Issue は作らない**（`gh issue create` は `.claude/settings.json` が断る）。外の人の Issue は夜に Todo に移る
- **後回しにする**: 今の作業を止めない直し・今やらなくてよい直しは、その場で直さずに Todo にしてよい（`aidb --db agentpwa add todo --json '{"title":"…","detail":"…","agent":"claude","area":"hub","kind":"不具合","night":true,"night_mode":"auto"}' --actor claude:<会話の短い名前>`。使い勝手が大きく変わるものは `night_mode` を `ask`、夜に回さないものは `night` を付けない）。ユーザーには 1 行で「AP-xxxx にして夜に回した」と伝える
- **始める・終える**: `aidb --db agentpwa claim AP-xxxx --actor claude:…` → 作業 → `aidb --db agentpwa set AP-xxxx status=done done_on=YYYY-MM-DD commit=<コミット> --actor claude:…`（結果は `result`、返事を待つものは `status=waiting` とコメント）
- **コメント**: `aidb --db agentpwa add comment --json '{"todo":"AP-xxxx","body":"…"}' --actor claude:…`。人の欄（`answer`・`memo`）は書かない（API が断る）
- 本文は会話の文脈が無くても分かるように書く。Todo は非公開なので具体的に書いてよい。**コミット・コードには写さない**（リポジトリは公開）。コミットには `AP-xxxx` を書いてよい
- JSON のファイルを直接書かず、必ず `aidb` の CLI で書く。スキーマを変えるときは `scripts/nightly/todo.mjs` を直して `node scripts/nightly/todo.mjs schema`

## 夜の自動作業

- 毎晩 0:30 に、ログの解析と「夜にやる」（`night`）の Todo の消化が自動で動く（決まりは [docs/night-work.md](docs/night-work.md)）。内部の処理・小さい不具合・UI の調整は自動で本番に入り、使い勝手が大きく変わるものは朝の報告のセッションで確認する。
- リポジトリは公開。コミット・コードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない。
