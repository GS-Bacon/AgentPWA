# 管理表の構造を共有する

**日本語** · [English](templates.md) · [ドキュメント一覧](README.ja.md)

PC で npm の依存関係と公式 aidb CLI を用意する。書き込みは CLI の権限を使い、ブラウザの権限は変更しない。新規プロジェクトへの移植用で、既存の表を更新する機能はない。

1. 登録済みの DB 名と表名を指定する。関連先も一緒に選ぶ。次の例は実際の名前に置き換える。
2. 標準出力の JSON を読み、表名・列名・人と AI の編集権限・関連先を確認する。保存する場合だけ末尾に `--apply` を付ける。既存ファイルには保存しない。
3. 別の PC では JSON だけを渡し、最初にプレビューする。内容を承認したら末尾に `--apply` を付ける。保存先はまだ存在しないフォルダにする。成功後に新しいプロジェクトの既存フォルダとして登録し、AIDB を接続する。

```sh
node --import tsx scripts/aidb-template.mjs export sample.json demo todo decision
node --import tsx scripts/aidb-template.mjs import examples/template.json fresh-project
```

配布用の例は [template.json](../examples/template.json)。実際に渡したファイルを使う場合は取り込み元を `sample.json` に変える。公式 CLI の初期化は新規フォルダで行い、登録後に表を作り `aidb check` で検査する。途中で失敗しても何も削除しない。途中のフォルダには再実行しない。

レコード・履歴・説明・ラベル・自由記述の初期値・拡張表示・絞り込みの保存内容は渡さない。既知の語以外の識別子と選択肢を連番にする。数値範囲や単位も移さない。列・並び・親子・グループ・有無による質問条件を扱う。固有の制約や表をまたぐ参照で再現できないものは、書き出す前に定義を確認する。ユニーク制約、未対応の質問条件、選択外の表への参照は処理を中止する。

例を投稿するときは架空の定義を使い、出力した JSON と再現手順だけを [貢献ガイド](../CONTRIBUTING.ja.md) に沿って PR に含める。元の DB や画面の写真、接続設定は添付しない。`node --test scripts/portable.test.mjs` で検査する。
