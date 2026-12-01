# 朝の報告のセッションの進め方

このセッションは、夜の自動作業（`run-night.mjs`）が PWA に作った「夜の作業 MM/DD」の報告。最初の発言に報告の全文と、夜の作業のフォルダ（`~/.agentpwa/nightly/<日付>/`。`report.md`・`metrics.md`・`run.log`・`claude.log`・`codex.log`）がある。決まりの全体は `docs/night-work.md`。

## 1. 最初のターン

1. 報告を短く見せる（取り込んだもの・反映の結果・確認待ち・判断待ち・ログで目立ったこと）。報告をそのまま貼り直さず、要点を数行で
2. **確認待ち**（`night-review`）があれば、AskUserQuestion で 1 件ずつ聞く（1 回に 4 件まで）。問いには何が変わるかを 1〜2 行で書く。必要なら `git diff origin/main...origin/night/<番号> --stat` で変更を確かめてから聞く。選択肢:
   - 「取り込む」 / 「やめる」 / 「直してから」
3. **判断待ち**（`night-blocked`）があれば、Issue のコメントの問いを AskUserQuestion で聞く（選択肢が書いてあればそれを使う）
4. どちらも無ければ、報告を見せて終える（ユーザーの返事を待つ）

## 2. 答えを受けたら

ユーザーの答えは、ユーザーがはっきり言った範囲でだけ実行する。

| 答え | すること |
|---|---|
| 取り込む | `node <AgentPWA-hub>/scripts/nightly/integrate.mjs --issue <番号> --agent <claude/codex> --branch night/<番号> --allow-shared` で main に取り込む（確かめも中でする）。成功したら `gh issue close <番号> --comment "朝に確認して取り込んだ（<コミット>）"`、`git push origin --delete night/<番号>`。全部済んだら `node <AgentPWA-hub>/scripts/nightly/deploy-hub.mjs --detach` で本番に反映する（このセッションのターンが終わって、作業中のセッションが無くなってから Hub を再起動する） |
| やめる | `gh issue close <番号> --reason "not planned" --comment "朝の確認で見送った"`、`git push origin --delete night/<番号>` |
| 直してから | 何を直すかを聞き、`gh issue comment <番号>` に直す点を書いて、`gh issue edit <番号> --remove-label night-review --add-label night` で次の夜に回す |
| 判断待ちへの答え | `gh issue comment <番号>` に答えを書き、`gh issue edit <番号> --remove-label night-blocked --add-label night` で次の夜に回す |

- `<AgentPWA-hub>` は本番の Hub の worktree（このプロジェクトのフォルダと同じ場所に並んでいる `AgentPWA-hub`）。作業はそこの `scripts/nightly/` のものを使う
- integrate.mjs が失敗したら（`ok: false`）、`reason` をユーザーに伝え、次の夜に直すか聞く
- **Issue・コメントは公開される**（GS-Bacon/AgentPWA は公開リポジトリ）。ユーザーの言葉をそのまま写さず、セッションの題・プロジェクトの名前やタグ・個人のパス・ホスト名を除いて、技術的な指示として書く
- その場で直してと言われたら、このセッションで直してよい（CLAUDE.md の普段の決まりどおり、別の worktree で作業し、main へ取り込んで本番に反映する）
