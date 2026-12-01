# 夜の自動作業

ユーザーが使っていない夜のあいだに、AgentPWA のログを解析して、不具合・性能・使い勝手を直す仕組み（2026-11-30、ユーザーの指示）。SolidWorks MCP の夜の作業と同じ形にしている。スクリプトと AI への指示書は `scripts/nightly/`。

## 決まり（ユーザーが決めたこと）

- 毎日 0:30 に動かす。ただし前の夜から PWA でのユーザーの発言が 0 件の日は、何もしない（報告も出さない）
- SolidWorks MCP の夜の作業（`\SwMcp\night-work`）が動いているあいだは待つ（同じ Claude の利用枠を使うため）
- 本番の Hub に自動で反映してよい。ただし**使い勝手が大きく変わるものは、取り込む前にユーザーに確認する**。内部の処理・小さい不具合の修正・UI の調整は自動で取り込む
- Claude と Codex がそれぞれの担当範囲（CLAUDE.md・AGENTS.md の担当表）をこなす
- 朝の報告は PWA の上で行う（AgentPWA のプロジェクトに「夜の作業 MM/DD」のセッションができる）
- GS-Bacon/AgentPWA は公開リポジトリ。ログ・会話の中身（セッションの題・会話の文・プロジェクトの名前やタグ・個人のパス・ホスト名）は Issue・コミット・コメントに書かない

## 流れ（`run-night.mjs`）

| 段 | すること | 誰が |
|---|---|---|
| ① 集計 | `hub.db` のイベント、Hub の常設ログ（`~/.agentpwa/logs`。docs/architecture.md の 7.1）、Runner と再起動のログを集計して `~/.agentpwa/nightly/<日付>/metrics.md` に書く。発言が 0 件ならここで終える | `collect-metrics.mjs` |
| ② 待つ | SolidWorks MCP の夜の作業が終わるのを待つ（5:30 まで） | スクリプト |
| ③ 振り返り | ログと、AgentPWA の昼のセッションのまとめ（`digest.md`）から、直すべき点を Issue の案にする（1 晩 5 件まで） | Claude（`reflect-prompt.md`） |
| ④ Issue | 案に公開できない語が無いか確かめてから、Issue を作る（ラベル `night`・`night-auto` か `night-ask`・`agent:claude` か `agent:codex`） | スクリプト |
| ⑤ 作業 | `night` の Issue を、Issue ごとのブランチ `night/<番号>` に作る。Claude は `AgentPWA-night`（worktree）、Codex は `AgentPWA-night-codex`（clone、sandbox）で同時に動く。7:30 で打ち切る | Claude（`night-prompt.md`）・Codex（`codex-night-prompt.md`） |
| ⑥ 取り込み | `AgentPWA-night-merge` で origin/main の上に cherry-pick し、担当範囲・公開できない語・typecheck・test・build を確かめる。`night-auto` で使い勝手が変わらないものは main に push して Issue を閉じる。`night-ask` と使い勝手が変わるものは origin の `night/<番号>` に push して `night-review` にする | `integrate.mjs` |
| ⑦ 反映 | 本番の `AgentPWA-hub` を origin/main に上げる。Hub の再起動が要るときは、作業中のセッションが無い状態が 60 秒続いてから。起動できなければ前の版に戻す | `deploy-hub.mjs` |
| ⑧ 報告 | `report.md` を書き、PWA に朝の報告のセッションを作る。確認待ち・判断待ちはそのセッションで聞く | スクリプト・Claude（`morning-prompt.md`） |

GitHub に書く（Issue・コメント・ラベル・push）のはスクリプトだけで、夜の AI には書かせない（`night-settings.json` で断る。Codex は sandbox でネットワークが無い）。書く前に、設定ファイル（プロジェクトの名前・パス・タグ・マシン・許可したユーザー）とセッションの題から作った語の一覧で確かめる（`lib.mjs` の `forbiddenTerms`）。

## ラベル

| ラベル | 意味 |
|---|---|
| `night` | 夜の作業の対象 |
| `night-auto` | 確かめて自動で本番に取り込んでよい（内部の処理・不具合・性能・小さい UI の調整） |
| `night-ask` | 夜に作るまで。取り込む前にユーザーに確認する（使い勝手が大きく変わる・`packages/shared`） |
| `night-review` | 夜に作ったブランチ `night/<番号>` の確認待ち。朝の報告のセッションで「取り込む・やめる・直してから」を答える |
| `night-blocked` | 夜に進められなかった。答えて `night` を付け直すと次の夜にまたやる |
| `agent:claude` / `agent:codex` | どちらの AI の担当か |

## 昼のセッションから夜に回す

今の作業を止めない直し・今やらなくてよい直しは、その場で直さずに Issue にしてよい（`gh issue create --label night --label night-auto --label agent:claude`。使い勝手が大きく変わるものは `night-ask`）。本文は会話の文脈が無くても分かるように書き、公開リポジトリの決まりを守る。

## 動かし方

```powershell
# 試し（GitHub に書かず、AI も動かさない。集計・作業の場所の用意・Issue の一覧まで）
node scripts\nightly\run-night.mjs --dry-run --force
# 登録（毎日 0:30）。止めるときは ~/.agentpwa/nightly/PAUSED.txt を置くか、タスクを無効にする
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\nightly\install-task.ps1
```

- ログと報告: `~/.agentpwa/nightly/<日付>/`（`run.log`・`metrics.md`・`digest.md`・`reflect.log`・`claude.log`・`codex.log`・`report.md`）。反映の記録は `~/.agentpwa/nightly/deploy.log`
- Runner（`packages/runner`）の変更は自動では再起動しない（CLI が全部止まるため）。報告に「手で再起動」と出る
- `package-lock.json` が変わったときは、Hub を止めているあいだに `npm ci` する
