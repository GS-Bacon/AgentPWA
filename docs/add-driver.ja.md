# AI Driver を追加する

**日本語** · [English](add-driver.md) · [ドキュメント一覧](README.ja.md)

## ACP で接続する

AgentPWA は [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/initialization) のクライアントとして動く。新しい AI はまずこの経路で接続する。Hub はプロジェクト、会話、履歴、通知を管理し、接続先が要求した許可を画面に出す。AI ごとのパッケージや Web の再ビルドは不要。

1. Hub の PC に信頼できる CLI と必要なアダプターをインストールし、本人のアカウントでログインする。Hub の PATH から実行できるようにする。Windows では直接起動できる exe を使う。
2. その PC からローカルの AgentPWA を開き、設定 → 一般 → エージェント → AI を追加で選ぶ。登録操作ではインストールやログインを行わない。
3. プロジェクト追加で「既存のフォルダ」を選び、フォルダと新しい AI を組み合わせて登録する。同じフォルダを複数の AI で使える。その後はスマホでもプロジェクトを選んで会話を開始できる。

| 登録名 | 起動方法 | 起動前の確認 |
|---|---|---|
| Gemini | `gemini --acp` | 個人 OAuth の設定と資格情報 |
| OpenCode | `opencode acp` | 保存済みの認証がすべて OAuth |
| Codex | `codex-acp` | 組み込みの実 Driver でプランを確認 |
| Claude | `claude-agent-acp` | 組み込みの実 Driver でプランを確認 |

### 独自の AI を追加する

PC の設定ファイルの `acpAgents` に追記する。組み込み候補は登録名だけでもよい。設定の再読み込みで一覧を更新する。名前は履歴とリンクの識別子 `acp-名前` の一部になるので、接続先を変えるときは別の名前を使う。

```json
{
  "acpAgents": [
    "Gemini",
    {
      "name": "Local",
      "command": "/opt/example/agent",
      "args": ["acp"],
      "checkAuth": "/opt/example/check-auth"
    }
  ]
}
```

`command` と `checkAuth` は絶対パス。シェルを介さず実行する。引数に秘密を入れない。確認プログラムにはコマンドと各引数を順に渡す。一覧取得時にも実行されるので、読み取りだけで判定する。8秒以内に終了コード 0 で、標準出力にプラン利用なら `subscription`、外部課金のないローカル実行なら `local` を返す。API キー利用の `api_key`、判定不能や異常終了では起動しない。PC の管理者が信頼する実行ファイルだけを設定する。

### 移行方針と検証範囲

- 新規の接続先は実行時に登録し、標準入出力、テキストの逐次表示、ツール進捗、今回限りの許可・拒否、中断を共通処理にする。再開は `loadSession` を通知した相手だけで行う。接続定義が変わった場合は旧 ID を転送しない。再開できないときは別の会話への自動切り替えを行わない。
- 専用 Driver は既存の会話と固有機能のために残す。Codex の待機時の休止と起動用の型を共通化し、Runner の型依存を分離した。既存の `codex` と `claude` は自動移行せず、ACP 版は独立したプロジェクトとして併用する。実行中、承認待ち、質問待ちの会話に設定変更を適用しない。
- ACP はこの PC の単一フォルダに対応。SSH、添付、モデル切替、実行中の追加指示、巻き戻し、フォーク、Hub の合言葉を使う操作には専用接続を使う。CLI 自身が許可を求めず実行する操作や別途読み込む設定・課金先は Hub からは完全に把握できない。CLI 自身の権限と課金設定も確認する。
- Gemini CLI 0.74.1、OpenCode 1.19.6、codex-acp 2.18.0、claude-agent-acp 0.120.1 の隔離した未ログイン環境で初期接続を確認。空の会話作成は OpenCode と Claude で成功し、Gemini と Codex は認証が必要だった。実サービスへの依頼は送っていない。承認、ストリーミング、中断、異常終了、履歴再開は `packages/hub/test/acp.test.ts` で検査する。

## 専用 Driver を追加する

[動く最小例](../examples/driver.ts)は Hub の `fake-driver.ts` と公開フィクスチャを使う。`node --import tsx examples/driver.ts` で認証の判定から承認・中断まで確認できる。外部モジュールの探索や自動ロードはしない。

1. `packages/shared/src/protocol.ts` の `AGENT_LABEL` に識別子と表示名を登録する。`AgentKind` と `AGENT_KINDS` はここから決まる。`AgentDriver` と `DriverSession` に合わせて独立した npm workspace に実装する。共通契約の版と [変更履歴](protocol.ja.md) を更新する。
2. `checkAuth` は未認証・課金経路・不明を区別する。`start` は対象フォルダと再開 ID を受け取り、状態、再開 ID、進捗、回答を通知する。承認要求と質問は待機状態に入り、対応する ID の決定だけを一度受け取る。中断は進行中の処理を止め、停止は子を終了して stopped を通知する。未実装の添付・巻き戻し・フォーク等は機能フラグや任意メソッドを省き、許可を広げない。
3. Hub の `config.ts` の候補・既定値・検証、`projects.ts` の作成、`main.ts` の Driver マップと認証準備、`sessions.ts` のキャッシュ、`server.ts` の入力検証・情報応答、`api.ts` の型を合わせる。SSH を扱う場合だけ `machines.ts` と Runner の起動条件も調べる。
4. Web の `lib/format.ts` の色と共通表示名の参照、`lib/store.ts` の初期値、`components/Icons.tsx`、`NewProject.tsx`、`NewSession.tsx`、`Settings.tsx`、`desktop/Sidebar.tsx`、`phone/PhoneApp.tsx` の選択肢と URL 復元を点検する。`git grep -n -E "claude|codex" -- packages/hub/src packages/web/src` で二択や片方への暗黙の振り分けを確認する。
5. 既存二種類に加え新しい種類でも、未認証、起動失敗、再開、承認の拒否・二重回答、中断、未対応操作をモックで試す。ルートの型検査・全テスト・Web ビルドを通す。
