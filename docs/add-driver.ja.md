# AI Driver を追加する

**日本語** · [English](add-driver.md) · [ドキュメント一覧](README.ja.md)

[動く最小例](../examples/driver.ts)は Hub の `fake-driver.ts` と公開フィクスチャを使う。`node --import tsx examples/driver.ts` で認証の判定から承認・中断まで確認できる。外部モジュールの探索や自動ロードはしない。

1. `packages/shared/src/protocol.ts` の `AGENT_LABEL` に識別子と表示名を登録する。`AgentKind` と `AGENT_KINDS` はここから決まる。`AgentDriver` と `DriverSession` に合わせて独立した npm workspace に実装する。共通契約の版と [変更履歴](protocol.ja.md) を更新する。
2. `checkAuth` は未認証・課金経路・不明を区別する。`start` は対象フォルダと再開 ID を受け取り、状態、再開 ID、進捗、回答を通知する。承認要求と質問は待機状態に入り、対応する ID の決定だけを一度受け取る。中断は進行中の処理を止め、停止は子を終了して stopped を通知する。未実装の添付・巻き戻し・フォーク等は機能フラグや任意メソッドを省き、許可を広げない。
3. Hub の `config.ts` の候補・既定値・検証、`projects.ts` の作成、`main.ts` の Driver マップと認証準備、`sessions.ts` のキャッシュ、`server.ts` の入力検証・情報応答、`api.ts` の型を合わせる。SSH を扱う場合だけ `machines.ts` と Runner の起動条件も調べる。
4. Web の `lib/format.ts` の色と共通表示名の参照、`lib/store.ts` の初期値、`components/Icons.tsx`、`NewProject.tsx`、`NewSession.tsx`、`Settings.tsx`、`desktop/Sidebar.tsx`、`phone/PhoneApp.tsx` の選択肢と URL 復元を点検する。`git grep -n -E "claude|codex" -- packages/hub/src packages/web/src` で二択や片方への暗黙の振り分けを確認する。
5. 既存二種類に加え新しい種類でも、未認証、起動失敗、再開、承認の拒否・二重回答、中断、未対応操作をモックで試す。ルートの型検査・全テスト・Web ビルドを通す。
