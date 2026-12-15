# mappinger

ZMK キーマップのライブプレビュー兼エディタ。
zmk-config の `.keymap` をブラウザに図で表示し、クリックでその場で編集して `.keymap` に書き戻します。

Go 製の実行ファイル 1 つで動きます (画面のファイルも中に入っています)。Python や keymap-drawer は要りません。

## 使い方

Nix (flakes) で動かします。

```sh
# インストールせずに、zmk-config のディレクトリで
nix run github:bugizbro/mappinger

# パスを指定して
nix run github:bugizbro/mappinger -- ~/home/projects/zmk-config-roBa

# プロファイルに入れて mappinger コマンドとして使う
nix profile install github:bugizbro/mappinger
```

Nix を使わない場合は `go install github.com/bugizbro/mappinger@latest` でも入ります。

| 引数 | 説明 |
| --- | --- |
| `[zmk-config のパス]` | 既定はカレントディレクトリ。オプションの後ろに書く |
| `-keymap FILE` | 編集する `.keymap` (既定: `<repo>/config/*.keymap`。複数あるときは必須) |
| `-layout FILE` | 物理レイアウトの JSON (既定: `.keymap` と同じ名前の `.json`) |
| `-port N` | 待ち受けポート (既定: 8765) |
| `-no-open` | ブラウザを自動で開かない |
| `-no-tailscale` | Tailscale からのアクセスを受け付けない |
| `-dev DIR` | 画面のファイルを `DIR` から読む (開発用。下記) |

## 読むファイル

- `<repo>/config/<名前>.keymap` — 編集対象
- `<repo>/config/<名前>.json` — 物理レイアウト (QMK の `info.json` と同じ形)。
  無いときやキーの数が合わないときは、格子状に並べて表示します

## できること

- `.keymap` を保存すると、すぐに図へ反映 (Server-Sent Events)
- キーやコンボにカーソルを当てると、動作を図解し、関係するキーとコンボをハイライト
  (同時押しは `+`、順番に押すものは `→`、押したままの区間は枠で表示)
- キーのバインディング、レイヤー、コンボ、マクロ、Behavior、条件付きレイヤーの追加・編集・削除
  - 整形やコメントを壊さないよう、変更箇所の文字列だけを差し替えます
  - 読み取れなくなる編集は元に戻します
  - 定義の直前に書いた `//` コメントを、その動作の説明として表示します
- キーの動作のコピーとペースト、ライト / ダークの切り替え、スマートフォン向けの表示
- Tailscale が動いていれば、同じ tailnet の端末 (iPhone など) からも `http://<Tailscale 名>:8765/` で開けます

## 制限

- `.keymap` は文字列として読んでいます。`#define` したマクロや `#include` 先の定義は展開しません
- レイヤーの並べ替えはできません (`&mo 3` などの番号の参照がずれるため)

## 開発

```
main.go      起動とオプション、読むファイルの決定
state.go     .keymap の監視と、画面に渡すデータの組み立て
server.go    HTTP (/state, /events, /edit)、Tailscale での待ち受け
internal/keymap/   .keymap の読み取りと書き換え
web/         画面 (index.html, style.css, js/)
flake.nix    Nix のパッケージと開発用シェル
```

```sh
nix develop                      # Go と gopls の入ったシェル
go test ./...                    # .keymap の読み書きのテスト
go run . -dev web ~/home/projects/zmk-config-roBa   # web/ を書き換えるとページが読み込み直される
nix build                        # ./result/bin/mappinger (テストも走る)
```

`internal/keymap/testdata/golden.json` は、元になった Python 版に同じ入力を与えた結果です。
Go 版がそれと 1 文字も違わないことをテストで確かめています。

`web/js/` は番号順に読み込む普通のスクリプトで、トップレベルの定義を共有しています
(まだ ES モジュールには分けていません)。

## 旧 Python 版

`mappinger.py` は Go 版の元になった 1 ファイル版で、keymap-drawer で図を描きます。
Go 版と同じことができるようになったので、今後は更新しません。
