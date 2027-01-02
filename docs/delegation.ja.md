# 会話から AgentPWA の操作を委任する

**[English](delegation.md)** · [ドキュメント一覧](README.ja.md)

会話で操作を依頼すると、Hub が会話の権限と実行環境のフックで判定します。許可された操作はそのまま進み、確認が必要な場合だけ会話の通常の権限カードに対象と変更内容が出ます。結果は、依頼した会話のツールログに操作名で1行にまとまり、失敗は ✗ と理由で示します。設定 → 一般 → AI への操作の委任・履歴では、全会話の結果を確認し、実行前なら取り下げられます。

## 追加フォルダの例

同じ実行先にある3つのフォルダを1件にまとめます。セッションの認証ヘッダーは起動時の案内を使います。秘密の値を本文に入れないでください。

```json
{
  "requestId": "b170a35d-e8fb-419d-a300-bbd41dda6500",
  "operation": "workspace.add",
  "input": {
    "workspace": [
      { "name": "ライブラリ", "path": "/work/lib", "access": "write" },
      { "name": "仕様", "path": "/work/spec", "access": "read" },
      { "name": "ツール", "path": "/work/tools", "access": "write" }
    ]
  }
}
```

1. AI が `GET /api/delegations` の `operations`、`options`、`workspace` を確認し、上の形式で同じパスに POST します。依頼本文は32 KiBまで。通信が切れたら同じ会話から同じ ID・本文で再送できます。
2. Hub は現在のプロジェクト、実行先、メインと追加フォルダの実体、モード、設定の版を照合します。追加先は許可ルート内の実パスに限り、リンクや親子の重複を拒否します。追加フォルダに対応するのは Codex のみです。
3. 同じプロジェクトで作業中、起動中、質問・承認待ちなら予約します。AI は待機ループをせずターンを終えます。本人は適用前に予約を取り消せます。適用時は待機中の接続を閉じ、依頼元が稼働中で再開可能なら再接続します。
4. AI は GET の `requests` と `workspace.current`、`effective` を確認します。再開前の実効値は null。計画では読み取りのみ、毎回確認では書き込みに確認が必要です。実 Driver は起動・再開時に CLI のサンドボックスと承認設定を検査します。

## 左ペインのワークスペース

追加フォルダがあるプロジェクトでは、左の一覧にリポジトリのアイコンと件数を表示します。登録先の直下に `.git` ディレクトリまたはファイルがあるものを数えます。アイコンを押すと一覧の右側に名前・パス・設定上の権限が表示されます。メインは常に表示し、リポジトリ以外の追加先は「補助フォルダ」にまとめます。判別できない場合は件数を「–」にして全登録先を表示します。

詳細は最初は閉じています。端末ごとに最後に開いた1件を記憶し、検索中は表示しません。案件別と一覧を切り替えても登録先は変わりません。

本人の依頼で `device.read` に `{"target":"desktop"}` を渡し、結果の `layout.workspaces` で名前と `projectKey`、展開状態の `open` を確認します。`device.layout` に `{"target":"desktop","action":"workspace","projectKey":"確認したキー","open":false}` を渡すとその欄だけを畳み、`true` で展開します。親プロジェクトの開閉、フォルダ構成、セッションの権限は変わりません。

## 画面と API の対応

操作名の正確な一覧と入力項目は [Hub の操作一覧](../packages/hub/src/operation-catalog.ts)と GET の応答で確認できます。入力項目は原則として既存 API と同じです。URL の ID も input に含めます。

| 画面・機能 | 既存 API と委任操作 | 条件 |
|---|---|---|
| 追加フォルダ | PATCH /api/projects、workspace.add・replace | add は既存分を維持。replace は全置換。SSH は実体確認に対応した Runner が必要 |
| プロジェクト・登録・順序・色・非表示・タグ・URL・指示書 | /api/projects、/api/fs/dirs、/api/project-notes、projects.list・folders.list・project.* | 作成は既存・新規・clone。ごみ箱は preview の対象と版、確認名を照合 |
| 会話・一覧・検索・ピン・既読・あとで返信・ミュート・案件・分岐・削除 | /api/sessions、session.* | 1会話ずつ。動作中の強制停止は不可。履歴全文は本人の会話のみ直接取得 |
| モデル・権限・巻き戻し・AI 既定値・利用枠 | /action、/api/agent-defaults、agent.*・session.action・settings.read | 自分のモデル・モード変更も作業終了を待つ。各 Driver とプロジェクトの制約を維持 |
| 入力・送信・申し送り・スラッシュコマンド・候補 | /action、/commands、/mentions、session.mentions | 従来の送信元表示を維持。添付・貼り付け・質問回答・コマンド承認・中断は device.assist から本人が操作 |
| 成果物・ビュワー・ファイル・プレビュー | /outputs、/view、/viewer-store、/file-info、/reveal、output.link・viewer.*・file.* | /view は直接利用可。端末保存・ファイル選択・別窓はブラウザの操作が必要 |
| Todo・表示設定・参照・DB | /api/aidb、/api/aidb-prefs、/api/aidb-refs、todo.*・project.aidb・device.todo | 連携 DB のみ。更新は rev と values を指定。人用の欄や外部サービスの許可は連携先に従う |
| 接続・マシン・アクセス管理 | /api/machines、/api/access、/api/phone-connection、machine.*・access.*・phone.connection | 本人専用への切替はホストPC。ログインと OS の設定は本人が操作 |
| 通知・時間帯・種類・テスト | /api/notify、/api/push、notify.*・device.notify・device.push | OS 許可やホーム画面への追加が必要な場合あり。購読情報は端末内で処理 |
| 端末表示・設定タブ・アーカイブ・ペイン・ショートカット | device.read・open・settings・archive・layout・shortcut | ペイン操作・キー設定は PC とタブレット。ペイン番号は表示順で1から。スマホは1画面ずつ表示 |

Codex と Claude、ローカルと SSH で同じ依頼経路を使います。SSH は Runner が会話を固定して中継します。device 系は target を phone、desktop（タブレット含む）、here（どちらでも可）から選びます。判定後、対象に合う表示中の本人の画面1つが引き受け、その画面だけが結果を報告します。device.assist は操作手順を表示し、本人の完了報告か取消を待ちます。ブラウザを閉じた場合や OS が結果を返さない場合は未確認になります。

## 許可と記録

- 計画モードは読み取り専用です。「毎回確認」でも、会話の参照・画面操作・連携 Todo は初期設定で確認なしに進みます。プロジェクトの継続許可で項目ごとに確認を戻せます。フォルダの追加や会話の完全削除には本人の確認が必要です。
- `project.sessions` は同じ作業場所の会話を返し、`all: true` で他のプロジェクトも含めます。`project.messages` は会話 ID で発言を参照します。申し送りは `session.handoff`、即時連絡は `session.send` を使えます。
- 画面の状態確認、会話や設定の表示、ペインの移動・閉じる操作・リセットは端末が引き受けます。自動操作の結果はツールログと設定の履歴に出し、プッシュ通知は送りません。
- CLI 内のツールのフックは Hub 内では動きません。Hub 起動時にホスト管理の実行ファイルの絶対パスを環境変数 `AGENTPWA_DELEGATION_HOOK` に指定できます。AI が書き換えられない場所に置いてください。標準入力に JSON で `scope, sessionId, agent, cwd, machine, mode, operation, read, input, before` を渡します。対象・引数・権限・設定の版などを結び付けた scope をそのまま返し、標準出力は `{"scope":"受け取った値","decision":"allow"}` の形式にします。判定は allow・ask・deny。異常終了、5秒の時間切れ、不明な応答、範囲の不一致は実行を止めます。アクセス管理・権限変更・実行先の登録と削除は許可判定後も本人に確認します。
- 本人の画面は `POST /api/delegations/review` で内容を取得し、必要な確認には通常の `/api/sessions/:id/action` の approve で1件ずつ回答します。セッションや無署名のローカル呼び出しは回答できません。[Hub の認証境界](architecture.ja.md)に従い、ホスト OS・同一オリジン・中継経路を信頼します。
- 確認待ち（pending）・端末待ち（ready）・予約（queued）に期限はありません。適用時に判定と対象を再確認し、権限や設定の版、対象の実体が変わっていれば停止します。
- 実行前なら、設定の履歴で「依頼を取り下げる」または「予約を取り下げる」を選べます。本人が会話で取り下げを指示した場合は、依頼元の AI が GET の `requests` で対象の `id` を確認し、`POST /api/delegations/:id/withdraw` に `{}` を送ります。取り下げは canceled となり、古い確認画面や同じ requestId の再送では実行できません。
- 実行中（applying）と端末の結果待ち（device）は取り下げられません。端末の報告期限は端末の引き受けから15分です。完了は applied、拒否は denied、競合・失敗・未確認は conflict・failed・unconfirmed です。共有結果は完了から15分間、依頼元だけが取得でき、再起動で消えます。
- Hub は未処理分を優先して最大200件の履歴を残します。1会話の未完了分は最大5件です。未実行の依頼内容と再送の照合情報は履歴と別に暗号化して保存し、実行開始・拒否・取り下げで依頼内容を除きます。履歴から外れた依頼には再送防止用のハッシュだけが残ります。画面の確認用の印は保存しません。
- Hub 再起動後も確認待ち・端末待ち・予約を復元します。予約は再確認した条件がそろうと反映します。古い画面は再読込してください。旧方式の未実行の依頼や内容を復元できない依頼は expired です。実行途中で再起動したものは未確認とし、再実行しません。実際の状態を確認してから再依頼してください。
