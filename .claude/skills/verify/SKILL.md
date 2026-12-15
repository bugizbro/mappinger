---
name: verify
description: "mappinger を変更したあとの手早い確認。Go のテスト、画面側ロジックのテスト、未定義の名前のチェック (合わせて数秒) を走らせ、必要なら使い捨ての zmk-config で実際に起動して画面や /state を見る。Go (main.go, state.go, server.go, internal/keymap) や web/ を書き換えたとき、「テストして」「動かして確認して」「画面を見て」と言われたとき、コミットの前に使う。"
---

# mappinger の変更を確かめる

どれも 1 回が数秒で終わるものだけを使う。
`nix flake check` と `nix build` は遅いのでここでは走らせない (同じ内容を CI が push のたびに実行する)。頼まれたときだけ使う。

`go` と `tsc` は PATH に無い。**コマンドは `nix develop -c` を付けて、リポジトリの直下で実行する。**

## 1. テスト (3 つまとめて 4 秒ほど)

```sh
nix develop -c sh -c 'go test ./... && node --test test/*.test.js && ./scripts/check-names.sh'
```

触った場所だけでよいとき:

| 変えたもの | 走らせるもの |
| --- | --- |
| `internal/keymap/` | `nix develop -c go test ./internal/keymap/` |
| `main.go` `state.go` `server.go` | `nix develop -c go test .` |
| `web/js/core/` | `node --test test/*.test.js` (Node だけで動く。`nix develop` は不要) |
| `web/js/ui/` | `nix develop -c ./scripts/check-names.sh` (import の漏れと打ち間違いだけを見る。動作は 2 で確かめる) |

`internal/keymap/testdata/golden.json` は元の Python 版の出力。テストが食い違っても、golden.json のほうを書き換えて合わせない
(出力をわざと変えるときは、先にユーザーに確かめる)。

## 2. 実際に動かす (画面や編集の動作を変えたとき)

画面での編集は `.keymap` に書き込まれる。**`~/home/projects/zmk-config-roBa` を直接開かず、使い捨ての写しで動かす。**

```sh
S=<scratchpad>/sandbox          # セッションの一時フォルダの下
mkdir -p $S/config
cp internal/keymap/testdata/roBa.keymap $S/config/
cp ~/home/projects/zmk-config-roBa/config/roBa.json $S/config/   # 物理レイアウト。無ければ格子状に並ぶ

# バックグラウンドで起動 (3 秒ほどで応答する)
nix develop -c go run . -dev web -no-open -no-tailscale -port 8799 $S
```

- `-dev web` を付けると、`web/` を書き換えるだけでページが読み込み直される。Go を変えたときは起動し直す
- `-no-open -no-tailscale` は、ユーザーのブラウザを勝手に開かず、tailnet に公開しないため
- 既定のポート 8765 はユーザーが使っていることがあるので、別のポートにする

確かめ方:

```sh
curl -s http://127.0.0.1:8799/state | head -c 400      # 読み取った内容 (layers, bindings, combos ...)
diff internal/keymap/testdata/roBa.keymap $S/config/roBa.keymap   # 編集が .keymap をどう書き換えたか
```

- 画面そのものは、ブラウザのツールで `http://127.0.0.1:8799/` を開いて見る (スクリーンショット、コンソールのエラー)
- 外から `.keymap` を書き換えると、0.25 秒おきの確認で `/state` の `version` が増え、画面も描き直される
- `/edit` は `Content-Type: application/json` の POST だけを受け付ける。リクエストの形は `internal/keymap/keymap.go` の `Request` を見る

終わったら、自分で起動したプロセスだけを止める (バックグラウンドのタスクを停止する。`pkill mappinger` のような名前での一括停止はしない)。

## 報告

走らせたものと結果をそのまま伝える。2 を省いたとき (画面を見ていないとき) は、そう書く。
