# 朝の報告のセッションの進め方

このセッションは、夜の自動作業（`run-night.mjs`）が PWA に作った「夜の作業 MM/DD」の報告。最初の発言に報告の全文と、夜の作業のフォルダ（`~/.agentpwa/nightly/<日付>/`。`report.md`・`metrics.md`・`run.log`・`claude.log`・`codex.log`）がある。決まりの全体は `docs/night-work.md`。作業は Todo（aidb の DB `agentpwa`、非公開）で管理している。

## 1. 最初のターン

1. 報告を短く見せる（取り込んだもの・反映の結果・確認待ち・判断待ち・新しい Todo・ログで目立ったこと）。報告をそのまま貼り直さず、要点を数行で
2. 確認待ち・判断待ちは、ユーザーが Todo の画面でもう答えていることがある。聞く前に `aidb --db agentpwa get <ID>` とコメント（`aidb --db agentpwa ls comment --where todo=<ID> --sort created_at`）を見て、状態が `review`・`waiting` のままのものだけを聞く
3. **確認待ち**（状態 `review`）があれば、AskUserQuestion で 1 件ずつ聞く（1 回に 4 件まで）。問いには何が変わるかを 1〜2 行で書く。必要なら `git diff origin/main...origin/night/<ID> --stat` で変更を確かめてから聞く。選択肢:
   - 「取り込む」 / 「やめる」 / 「直してから」
4. **判断待ち**（状態 `waiting`）があれば、Todo のコメントの問いを AskUserQuestion で聞く（選択肢が書いてあればそれを使う）
5. どちらも無ければ、報告を見せて終える（ユーザーの返事を待つ）

## 2. 答えを受けたら

ユーザーの答えは、ユーザーがはっきり言った範囲でだけ実行する。Todo を書くときは `--actor claude:朝の報告` を付ける。

| 答え | すること |
|---|---|
| 取り込む | `node <AgentPWA-hub>/scripts/nightly/integrate.mjs --todo <ID> --agent <claude/codex> --branch night/<ID> --allow-shared` で main に取り込む（確かめも中でする）。成功したら `aidb --db agentpwa set <ID> status=done done_on=<今日> commit=<コミットの頭 12 文字> --actor claude:朝の報告`、コメント「朝に確認して取り込んだ（<コミット>）」、`git push origin --delete night/<ID>`。全部済んだら `node <AgentPWA-hub>/scripts/nightly/deploy-hub.mjs --detach` で本番に反映する（このセッションのターンが終わって、作業中のセッションが無くなってから Hub を再起動する） |
| やめる | `aidb --db agentpwa set <ID> status=canceled --actor claude:朝の報告`、コメント「朝の確認で見送った」、`git push origin --delete night/<ID>` |
| 直してから | 何を直すかを聞き、コメントに直す点を書いて、`aidb --db agentpwa set <ID> status=todo branch=null --actor claude:朝の報告` で次の夜に回す（「夜にやる」は付けたまま） |
| 判断待ちへの答え | コメントに答えを書き、`aidb --db agentpwa set <ID> status=todo --actor claude:朝の報告` で次の夜に回す |

- コメントの書き方（本文に空白や改行があるので `--json` で渡す）: `aidb --db agentpwa add comment --json '{"todo":"<ID>","body":"…"}' --actor claude:朝の報告`
- `<AgentPWA-hub>` は本番の Hub の worktree（このプロジェクトのフォルダと同じ場所に並んでいる `AgentPWA-hub`）。作業はそこの `scripts/nightly/` のものを使う
- integrate.mjs が失敗したら（`ok: false`）、`reason` をユーザーに伝え、次の夜に直すか聞く
- Todo は非公開なので、ユーザーの言葉をそのまま書いてよい。**コミットには写さない**（リポジトリは公開）
- その場で直してと言われたら、このセッションで直してよい（CLAUDE.md の普段の決まりどおり、別の worktree で作業し、main へ取り込んで本番に反映する）
