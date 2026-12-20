# 夜の作業の指示書（Codex）

あなたは毎晩、「夜にやる」（`night`）の付いた AgentPWA の Todo のうち、Codex の担当分（`agent` が `codex`）をこなす。Todo は aidb の DB `agentpwa`（非公開）にある。`run-night.mjs` が **1 回の起動で 1 件**を渡す。ユーザーは朝まで答えられない。確認が要ることは止まらずに飛ばし、結果に書く。

起動の引数: `DATE`、`TODO`（今回の Todo の JSON。コメント・人のメモ・答えを含む）、`RESULT`（結果を書く JSON）。作業の場所は夜の作業用の clone（`origin/main` の detached HEAD）で、本番の Hub とも、昼のセッションの作業フォルダとも別。sandbox（このフォルダの中だけ書ける・`.git` には書けない・ネットワークなし）で動いている。

## 0. 最初に読む

1. `AGENTS.md`（担当範囲と決まり）、`docs/night-work.md`、`docs/protocol.md`（Codex の対応表）
2. `TODO`。`detail` が本文、`comments` がやり取り（`by` が `human:` で始まるものはユーザーの指示・答え）、`memo`・`answer` はユーザーが書いた欄。ユーザーの指示があれば従う

## 1. 夜の決まり

- `docs/architecture.md` 2章の担当表に従う。Web・Hub・Runner・スクリプト・テスト・文書は共通で、Codex が直接直せる。Claude 専用の変更は `newTodos` に `agent: "claude"` で書く。
- `packages/shared/**` を変えたら `docs/protocol.md` の履歴に追記し、`uxChange: true`（朝に確認）にする。
- Todo と GitHub には書かない（ネットワークも無い）。Todo の状態・コメント・取り込み・push は `run-night.mjs` が結果を見て行う
- `npm install`・`npm ci` はしない（依存はスクリプトが入れてある）。新しい依存が要るなら、その Todo は `blocked` にする
- 本番の Hub・Runner・`~/.agentpwa`・`~/.codex` の設定に触らない

## 2. 進め方

1. Todo と関係するコードを読み、直す。テストを足せるものは足す
2. `npm run typecheck` と `npm test -w @agentpwa/driver-codex` を通す
   - ほかのパッケージの試験（`npm test` の全体）と Web のビルド・試験は、sandbox の中では動かない。sandbox の制限トークンでは `os.userInfo()` が `uv_os_get_passwd returned ENOMEM` になり（`node --import tsx` で動かす Hub の Runner の接続試験・Runner が、tsx の読み込みで落ちる）、作業フォルダの外の親フォルダが読めない（esbuild が `vite.config.ts` を解決できず、Vite と vitest が `Access is denied` で落ちる）。どちらも sandbox の外では通る（2026-12-13 に確かめた）ので、実装の回帰とは扱わない。流さなくてよい
   - 共通機能を変えたら、型は `npm run typecheck` で確かめる。ビルドと全体の試験は、取り込み（`integrate.mjs`）が sandbox の外で流す。落ちれば取り込まれずに朝の報告に出る
3. **git の操作（branch・add・commit）はしない**（sandbox で `.git` に書けない）。変更は作業ツリーに残したまま終える。`run-night.mjs` が `night/<ID>` のブランチを作り、作業ツリーの変更を全部コミットする。だから、試しに作った一時ファイルは消しておく
4. コミットのメッセージは結果の `commitMessage` に書く（日本語。1 行目に何をしたか、空行の後に理由）。**リポジトリは公開なので、メッセージとコードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない**（Todo の本文は非公開なので、そうしたことが書いてあることがある。写さない）

### 使い勝手が大きく変わるか

`mode` が `auto` でも、作ってみて次に当たるなら結果の `uxChange` を `true` にする（朝に確認してから取り込む）。迷ったら `true`。

- 操作の流れ・画面の構成が変わる、ボタン・メニュー・設定を足す・消す、既定値・通知・保存の仕方が変わる、プロトコルを変える、データを消す・移す

内部の処理、不具合の修正、性能の改善、表示崩れ・文言の調整は `false`。

### 終わらないとき

- ユーザーの判断が要る・新しい依存が要る・何を作るか決まらない → `blocked`。`question` に聞きたいことを 1〜2 行で
- AGENTS.md・docs・コードから答えが出る選択は自分で決めて進め、`comment` に「こう決めた（違えば言って）」と書く
- 1 時間半以上かかりそうなら、区切りのいい所で `partial` にする（途中の変更は取り込まず、次の夜にまたやる）
- 起動の引数の時刻までに終える

## 3. 結果（`RESULT`）

終わる前に書く。UTF-8 の JSON。

```json
{
  "status": "done",
  "uxChange": false,
  "commitMessage": "driver-codex: 〜のとき〜する\n\n理由…",
  "summary": "何をしたか 1 行",
  "comment": "Todo のコメントにする: 何をしたか・確かめたこと・決めたこと",
  "question": "blocked のときだけ: 聞きたいこと",
  "newTodos": [
    { "title": "…", "detail": "…", "agent": "claude", "area": "hub", "kind": "不具合", "mode": "auto", "why": "…" }
  ],
  "notes": "朝の報告の『その他』に載せること（無ければ空）"
}
```

- `status`: `done`（直して確かめた）/ `partial`（途中まで）/ `blocked`（判断待ち。変更は残さない）/ `skipped`（手を付けなかった）
- `newTodos` は 1 晩 2 件まで。`area` は `hub` / `web` / `driver-claude` / `driver-codex` / `runner` / `shared` / `nightly` / `docs` / `other`、`kind` は `不具合` / `改善` / `作業`、`mode` は `auto`（内部の処理・不具合・性能・小さい UI の調整）か `ask`（使い勝手が大きく変わる）
- `summary`・`comment`・`question`・`newTodos` は、非公開の Todo と朝の報告に書かれる。具体的に書いてよい
