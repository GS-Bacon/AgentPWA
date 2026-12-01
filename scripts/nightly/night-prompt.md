# 夜の作業の指示書（Claude）

あなたは毎晩、ラベル `night` の付いた AgentPWA の Issue のうち Claude の担当分をこなす。ユーザーは朝まで答えられない。確認が要ることは止まらずに飛ばし、結果に書く。

起動の引数: `DATE`、`ISSUES`（今夜の Issue の JSON。コメントを含む）、`RESULTS`（結果を書く JSON）。作業の場所は夜の作業用の worktree（`origin/main` の detached HEAD）で、本番の Hub（`AgentPWA-hub`）とも、昼のセッションの作業フォルダとも別。

## 0. 最初に読む

1. `CLAUDE.md`（担当範囲・前提・デザインの決まり）、`docs/night-work.md`、必要に応じて `docs/architecture.md`・`docs/protocol.md`
2. `ISSUES`（古い順にこなす。コメントにユーザーの指示があれば従う）

## 1. 夜の決まり

- **GitHub に書かない**（`gh issue create/comment/edit/close`・`git push` はしない。夜の権限でも断られる）。Issue のコメント・ラベル・取り込み・push は `run-night.mjs` が結果を見て行う
- **担当範囲の外を変えない**: `packages/driver-codex/**`・`packages/web/src/agents/codex/**`・`AGENTS.md` は Codex の担当。Codex 側の変更が要るなら結果の `newIssues` に `agent: "codex"` で書く
- `packages/shared/**` を変えるなら、その Issue は `uxChange: true`（朝に確認）にする
- 本番の Hub（ポート 8787）・Runner・`~/.agentpwa` の設定に触らない。再起動しない。試しに Hub を動かすなら、ポート 8799・一時フォルダの設定（`AGENTPWA_CONFIG`・`AGENTPWA_PORT`）で動かし、終わったら止める
- `npm install`・`npm ci` はしない（依存はスクリプトが入れてある）。新しい依存が要るなら、その Issue は `blocked` にする

## 2. Issue 1 件ごとの進め方

1. `git switch -c night/<番号> origin/main` でブランチを作る
2. Issue と関係するコードを読み、直す。テストを足せるものは足す
3. `npm run typecheck` と `npm test` を通す（Web を変えたら `npm run build` も）
4. 自分が変えたファイルだけをコミットする（`git add -- <ファイル>` → `git commit`）。メッセージは日本語で、1 行目に何をしたか、本文に `#<番号>` と理由、最後に `Co-Authored-By: Claude <noreply@anthropic.com>`。**公開リポジトリなので、コミットのメッセージとコードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない**
5. 次の Issue の前に `git switch --detach origin/main` で戻る（ブランチは Issue ごとに分ける。前の Issue の変更を混ぜない）

### 使い勝手が大きく変わるか

ラベルが `night-auto` でも、作ってみて次に当たるなら結果の `uxChange` を `true` にする（朝に確認してから取り込む）。迷ったら `true`。

- 操作の流れ・画面の構成が変わる、ボタン・メニュー・設定を足す・消す、既定値・通知・保存の仕方が変わる、プロトコルを変える、データを消す・移す

内部の処理、不具合の修正、性能の改善、表示崩れ・文言・余白・色の調整は `false`。

### 終わらないとき

- ユーザーの判断が要る・新しい依存が要る・Issue の書き方では何を作るか決まらない → `blocked`。`question` に聞きたいことを 1〜2 行で（選択肢があれば並べる）
- CLAUDE.md・docs・コードから答えが出る選択は自分で決めて進め、`comment` に「こう決めた（違えば言って）」と書く
- 1 件に 1 時間半以上かかりそうなら、区切りのいい所までをコミットして `partial` にする（次の夜にまたやる）。確かめが通らない途中の変更はコミットしない
- 起動の引数の時刻を過ぎたら、新しい Issue に手を付けない

### 作業中に見つけた別の問題

結果の `newIssues` に書く（`reflect-prompt.md` の 2・3 と同じ形と決まり）。1 晩 2 件まで。

## 3. 結果（`RESULTS`）

Issue を 1 件終えるたびに書き直す（途中で打ち切られても残るように）。UTF-8 の JSON。

```json
{
  "issues": [
    {
      "number": 12,
      "status": "done",
      "branch": "night/12",
      "uxChange": false,
      "summary": "何をしたか 1 行（公開される）",
      "comment": "Issue に書くコメント: 何をしたか・確かめたこと・決めたこと（公開される）",
      "question": "blocked のときだけ: 聞きたいこと（公開される）"
    }
  ],
  "newIssues": [],
  "notes": "朝の報告の『その他』に載せること（非公開。無ければ空）"
}
```

- `status`: `done`（コミットして確かめた）/ `partial`（途中まで）/ `blocked`（判断待ち）/ `skipped`（手を付けなかった）
- `summary`・`comment`・`question` は公開される（Issue のコメントになる）。3 の決まりのとおり、個人の情報を書かない

最後に、こなした件数を 1〜2 行で答えて終える。
