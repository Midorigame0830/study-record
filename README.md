# 勉強記録アプリ（LIFF + PWA）

教採の勉強時間を記録するアプリです。LINE の中・スマホのブラウザ（ホーム画面に追加可）・PC のブラウザのどれからでも使えます。
データは Apps Script（LINE ボットと同じウェブアプリ）経由でスプレッドシートの `materials` / `study` シートに保存されます。

## ファイル

| ファイル | 内容 |
|---|---|
| index.html / style.css / app.js | 画面と動き |
| config.js | LIFF ID と Apps Script の URL（ここだけ書き換える） |
| manifest.webmanifest / sw.js / icons/ | ホーム画面に追加するための設定 |

## 公開手順（GitHub Pages）

1. GitHub で新しいリポジトリを作り、このフォルダの中身をそのままアップロードする
2. Settings → Pages → Branch を `main` / `/(root)` にして保存
3. 表示された URL（`https://ユーザー名.github.io/リポジトリ名/`）を LIFF のエンドポイント URL に設定する
4. `config.js` に LIFF ID と Apps Script の URL を入れてコミットする

## 更新するとき

画面のファイルを直したら、`sw.js` の `VERSION` を `v2`, `v3` … と上げてください。古い保存分が入れ替わります。

## 秘密情報について

`config.js` に入るのは公開しても問題ない値だけです（LIFF ID と、LINE の Webhook と同じ URL）。
API キーやチャネルアクセストークンは Apps Script のスクリプトプロパティにだけ置き、このリポジトリには入れないでください。
