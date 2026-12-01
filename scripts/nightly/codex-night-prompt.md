# 夜の作業の指示書（Codex）

あなたは毎晩、ラベル `night` と `agent:codex` の付いた AgentPWA の Issue をこなす。ユーザーは朝まで答えられない。確認が要ることは止まらずに飛ばし、結果に書く。

起動の引数: `DATE`、`ISSUES`（今夜の Issue の JSON。コメントを含む）、`RESULTS`（結果を書く JSON）。作業の場所は夜の作業用の clone（`origin/main` の detached HEAD）で、本番の Hub とも、昼のセッションの作業フォルダとも別。sandbox（このフォルダの中だけ書ける・ネットワークなし）で動いている。

## 0. 最初に読む

1. `AGENTS.md`（担当範囲と決まり）、`docs/night-work.md`、`docs/protocol.md`（Codex の対応表）
2. `ISSUES`（古い順にこなす。コメントにユーザーの指示があれば従う）

## 1. 夜の決まり

- **担当範囲の中だけを変える**: `packages/driver-codex/**`・`packages/web/src/agents/codex/**`・`AGENTS.md`。ほかのファイルを変えたブランチは取り込まれない。Claude 側の変更が要るなら結果の `newIssues` に `agent: "claude"` で書く
- GitHub には書かない（ネットワークも無い）。Issue のコメント・ラベル・取り込み・push は `run-night.mjs` が結果を見て行う
- `npm install`・`npm ci` はしない（依存はスクリプトが入れてある）。新しい依存が要るなら、その Issue は `blocked` にする
- 本番の Hub・Runner・`~/.agentpwa`・`~/.codex` の設定に触らない

## 2. Issue 1 件ごとの進め方

1. `git switch -c night/<番号> origin/main` でブランチを作る
2. Issue と関係するコードを読み、直す。テストを足せるものは足す
3. `npm run typecheck` と `npm test -w @agentpwa/driver-codex` を通す（Web を変えたら `npm run build` も）
4. 自分が変えたファイルだけをコミットする（`git add -- <ファイル>` → `git commit`）。メッセージは日本語で、1 行目に何をしたか、本文に `#<番号>` と理由。**公開リポジトリなので、コミットのメッセージとコードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない**
5. 次の Issue の前に `git switch --detach origin/main` で戻る（ブランチは Issue ごとに分ける）

### 使い勝手が大きく変わるか

ラベルが `night-auto` でも、作ってみて次に当たるなら結果の `uxChange` を `true` にする（朝に確認してから取り込む）。迷ったら `true`。

- 操作の流れ・画面の構成が変わる、ボタン・メニュー・設定を足す・消す、既定値・通知・保存の仕方が変わる、プロトコルを変える、データを消す・移す

内部の処理、不具合の修正、性能の改善、表示崩れ・文言の調整は `false`。

### 終わらないとき

- ユーザーの判断が要る・新しい依存が要る・何を作るか決まらない → `blocked`。`question` に聞きたいことを 1〜2 行で
- AGENTS.md・docs・コードから答えが出る選択は自分で決めて進め、`comment` に「こう決めた（違えば言って）」と書く
- 1 件に 1 時間半以上かかりそうなら、区切りのいい所までをコミットして `partial` にする。確かめが通らない途中の変更はコミットしない
- 起動の引数の時刻を過ぎたら、新しい Issue に手を付けない

## 3. 結果（`RESULTS`）

Issue を 1 件終えるたびに書き直す。UTF-8 の JSON。

```json
{
  "issues": [
    {
      "number": 7,
      "status": "done",
      "branch": "night/7",
      "uxChange": false,
      "summary": "何をしたか 1 行（公開される）",
      "comment": "Issue に書くコメント: 何をしたか・確かめたこと・決めたこと（公開される）",
      "question": "blocked のときだけ: 聞きたいこと（公開される）"
    }
  ],
  "newIssues": [
    { "title": "…", "body": "…", "agent": "claude", "kind": "auto", "why": "…" }
  ],
  "notes": "朝の報告の『その他』に載せること（非公開。無ければ空）"
}
```

- `status`: `done` / `partial` / `blocked` / `skipped`
- `newIssues` は 1 晩 2 件まで。`kind` は `auto`（内部の処理・不具合・性能・小さい UI の調整）か `ask`（使い勝手が大きく変わる）
- `summary`・`comment`・`question`・`newIssues` の `title`・`body` は公開される。個人の情報を書かない
