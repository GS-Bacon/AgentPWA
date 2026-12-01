# 夜の作業の指示書（Claude）

あなたは毎晩、「夜にやる」（`night`）の付いた AgentPWA の Todo のうち、Claude の担当分をこなす。Todo は aidb の DB `agentpwa`（非公開）にある。ユーザーは朝まで答えられない。確認が要ることは止まらずに飛ばし、結果に書く。

起動の引数: `DATE`、`TODOS`（今夜の Todo の JSON。コメント・人のメモ・答えを含む）、`RESULTS`（結果を書く JSON）。作業の場所は夜の作業用の worktree（`origin/main` の detached HEAD）で、本番の Hub（`AgentPWA-hub`）とも、昼のセッションの作業フォルダとも別。

## 0. 最初に読む

1. `CLAUDE.md`（担当範囲・前提・デザインの決まり）、`docs/night-work.md`、必要に応じて `docs/architecture.md`・`docs/protocol.md`
2. `TODOS`（古い順にこなす）。`detail` が本文、`comments` がやり取り（`by` が `human:` で始まるものはユーザーの指示・答え）、`memo`・`answer` はユーザーが書いた欄。ユーザーの指示があれば従う
3. 関係する Todo を見たいときは、読むだけの aidb を使ってよい（`aidb --db agentpwa get AP-xxxx`・`ls todo`・`ls comment --where todo=AP-xxxx`・`search`）

## 1. 夜の決まり

- **Todo と GitHub に書かない**（`aidb` の `add`・`set`・`claim`・`rm`、`gh`、`git push` はしない。夜の権限でも断られる）。Todo の状態・コメント・取り込み・push は `run-night.mjs` が結果を見て行う
- **担当範囲の外を変えない**: `packages/driver-codex/**`・`packages/web/src/agents/codex/**`・`AGENTS.md` は Codex の担当。Codex 側の変更が要るなら、結果の `newTodos` に `agent: "codex"` で書く
- `packages/shared/**` を変えるなら、その Todo は `uxChange: true`（朝に確認）にする
- 本番の Hub（ポート 8787）・Runner・`~/.agentpwa` の設定に触らない。再起動しない。試しに Hub を動かすなら、ポート 8799・一時フォルダの設定（`AGENTPWA_CONFIG`・`AGENTPWA_PORT`）で動かし、終わったら止める
- `npm install`・`npm ci` はしない（依存はスクリプトが入れてある）。新しい依存が要るなら、その Todo は `blocked` にする

## 2. Todo 1 件ごとの進め方

1. `git switch -c night/<ID> origin/main` でブランチを作る（例 `night/AP-7C4B`）
2. Todo と関係するコードを読み、直す。テストを足せるものは足す
3. `npm run typecheck` と `npm test` を通す（Web を変えたら `npm run build` も）
4. 自分が変えたファイルだけをコミットする（`git add -- <ファイル>` → `git commit`）。メッセージは日本語で、1 行目に何をしたか、本文に理由と Todo の ID（`AP-xxxx`）、最後に `Co-Authored-By: Claude <noreply@anthropic.com>`。**リポジトリは公開なので、コミットのメッセージとコードに、セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名を書かない**（Todo の本文は非公開なので、そうしたことが書いてあることがある。写さない）
5. 次の Todo の前に `git switch --detach origin/main` で戻る（ブランチは Todo ごとに分ける。前の Todo の変更を混ぜない）

### 使い勝手が大きく変わるか

`mode` が `auto` でも、作ってみて次に当たるなら結果の `uxChange` を `true` にする（朝に確認してから取り込む）。迷ったら `true`。

- 操作の流れ・画面の構成が変わる、ボタン・メニュー・設定を足す・消す、既定値・通知・保存の仕方が変わる、プロトコルを変える、データを消す・移す

内部の処理、不具合の修正、性能の改善、表示崩れ・文言・余白・色の調整は `false`。

### 終わらないとき

- ユーザーの判断が要る・新しい依存が要る・Todo の書き方では何を作るか決まらない → `blocked`。`question` に聞きたいことを 1〜2 行で（選択肢があれば並べる）。Todo は判断待ちになり、ユーザーが画面のコメントで答えると次の夜に戻ってくる
- CLAUDE.md・docs・コードから答えが出る選択は自分で決めて進め、`comment` に「こう決めた（違えば言って）」と書く
- 1 件に 1 時間半以上かかりそうなら、区切りのいい所までをコミットして `partial` にする（次の夜にまたやる）。確かめが通らない途中の変更はコミットしない
- 起動の引数の時刻を過ぎたら、新しい Todo に手を付けない

### 作業中に見つけた別の問題

結果の `newTodos` に書く（`reflect-prompt.md` の 2 と同じ形）。1 晩 2 件まで。

## 3. 結果（`RESULTS`）

Todo を 1 件終えるたびに書き直す（途中で打ち切られても残るように）。UTF-8 の JSON。

```json
{
  "todos": [
    {
      "id": "AP-7C4B",
      "status": "done",
      "branch": "night/AP-7C4B",
      "uxChange": false,
      "summary": "何をしたか 1 行",
      "comment": "Todo のコメントにする: 何をしたか・確かめたこと・決めたこと",
      "question": "blocked のときだけ: 聞きたいこと"
    }
  ],
  "newTodos": [],
  "notes": "朝の報告の『その他』に載せること（無ければ空）"
}
```

- `status`: `done`（コミットして確かめた）/ `partial`（途中まで）/ `blocked`（判断待ち）/ `skipped`（手を付けなかった）
- `summary`・`comment`・`question` は、非公開の Todo と朝の報告に書かれる。具体的に書いてよい

最後に、こなした件数を 1〜2 行で答えて終える。
