# 小さな変更から参加する

**日本語** · [English](CONTRIBUTING.md) · [ドキュメント一覧](docs/README.ja.md)

Node.js 24 と Git を用意し、自分のフォークをクローンする。ルートで次を実行する。セットアップ、AI へのログイン、非公開の作業管理 DB は不要。

```sh
npm ci
node --import tsx examples/driver.ts
npm run typecheck
npm test
npm run build
```

サンプルは架空の操作を順に表示する。実ファイルや契約を使わない。画面の部品は `packages/web/src/components`、通信と保存は `packages/hub/src`、共通の契約は [protocol.md](docs/protocol.ja.md) と `packages/shared/src/protocol.ts` にある。[ビュワーの例](examples/viewer.html) と [Driver の追加手順](docs/add-driver.ja.md) も参照。

## 小さな変更を試す

最初は、長い見出しや空の一覧で説明が読めるかを試す。例えば Web の表示関数に長い架空の題を渡す試験を `packages/web/test` に追加し、`npm test -w @agentpwa/web` で再現させてから直す。他のパッケージも同じ形式で絞れる。型検査は `npx tsc -p packages/web` でも実行できる。

## ドキュメントを更新する

英語版を `name.md`、日本語版を `name.ja.md` とし、配布リンク・例・画面を含めて同時に更新する。見出しの直下で他言語版に切り替えられるようにし、本文のリンクは同じ言語にそろえる。新しいガイドは日英両方の[ドキュメント一覧](docs/README.ja.md)に載せる。`node --test scripts/docs.test.mjs` を実行し、両方の表示を確認する。

## 不具合を報告する

不具合や提案は公開リポジトリの Issues で既出か確認し、再現手順、期待、実際、OS と Node の版を添える。例として「架空の題を80文字にし、幅320pxで一覧を開く。ボタンが画面内に収まる想定だが右端が欠ける」。脆弱性や秘密は公開投稿しない。ログ、会話、端末名、個人のパス、設定ファイルを添付しない。

## プルリクエストを出す

最新の main から変更用ブランチを作り、変更とテストだけをコミットする。フォークへ push し、上流 main 宛ての Pull Request に目的、変更、再現方法、検証結果を書く。画面の変更には架空データの例を添える。外部 PR の検査は Windows で上のインストール、型検査、全テスト、Web ビルドを実行する。実 CLI・実端末・通知・Tailscale を使った試験は別途明記する。
