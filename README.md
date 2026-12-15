# mappinger

ZMK キーマップのライブプレビュー兼エディタ。
zmk-config の `.keymap` をブラウザに図で表示し、クリックでその場で編集して `.keymap` に書き戻します。

Go 製の実行ファイル 1 つで動きます (画面のファイルも中に入っています)。Python や keymap-drawer は要りません。

## 使い方

```sh
# zmk-config のディレクトリで
~/home/projects/mappinger/mappinger

# またはパスを指定して
./mappinger ~/home/projects/zmk-config-roBa
```

必要なのは Python 3.12 以上だけです。`mappinger` はランチャーで、初回だけ隣に `.venv` を作って本体と keymap-drawer をインストールします。

パッケージとして入れることもできます。

```sh
pip install -e .   # または pipx install .
mappinger ~/home/projects/zmk-config-roBa
```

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

- `.keymap` は文字列として読んでいます。`#define NAV 2` のような数値の定義はレイヤー名として解釈しますが、
  式やマクロの展開、`#include` 先の定義の読み込みはしません
- レイヤーの並べ替えはできません (`&mo 3` などの番号の参照がずれるため)

## 開発

```
main.go      起動とオプション、読むファイルの決定
state.go     .keymap の監視と、画面に渡すデータの組み立て
server.go    HTTP (/state, /events, /edit)、Tailscale での待ち受け
internal/keymap/   .keymap の読み取りと書き換え
web/         画面 (index.html, style.css)
web/js/core/ 画面側のロジック。DOM に触らないので Node でテストできる
  zmk.js       ZMK の知識 (キーコード、behavior、使えるプロパティ)
  store.js     いま表示しているキーマップの内容
  binding.js   バインディングの解釈 (何がどの順で押されるか)
  complete.js  入力補完の候補
  fields.js    編集フォームの決まりごと (使える設定、入力欄の種類、値の書き戻し)
web/js/ui/   表示と操作
  app.js       入口 (内容を受け取って表示し、変更の知らせを待つ)
  session.js   画面全体で共有する値 (編集中の対象、表示中のレイヤーなど)
  dom.js       要素の取得と生成、アイコン
  viz.js       動作の図解
  board.js     キーボードの図 (SVG)
  view.js      図と一覧の表示、図の上での操作
  layout.js    右パネルの幅、レイヤー一覧の開閉
  editor.js    編集画面の共通部分 (開く・閉じる、未保存の確認、保存)
  keyeditor.js キー 1 つの編集、コピーとペースト
  form.js      レイヤー・コンボ・マクロ・Behavior の編集フォーム
  popup.js     候補の一覧
  dialog.js    確認のポップアップ
test/        画面側のロジックのテスト
flake.nix    Nix のパッケージと開発用シェル
```

```sh
nix develop                      # Go、gopls、Node、TypeScript の入ったシェル
go test ./...                    # .keymap の読み書きのテスト
node --test test/*.test.js       # 画面側のロジックのテスト
./scripts/check-names.sh         # 画面のスクリプトに未定義の名前が無いか (TypeScript を使うが、型は書いていない)
nix flake check                  # 上の 3 つをまとめて (CI も同じものを実行する)
go run . -dev web ~/home/projects/zmk-config-roBa   # web/ を書き換えるとページが読み込み直される
nix build                        # ./result/bin/mappinger (テストも走る)
```

`internal/keymap/testdata/golden.json` は、元になった Python 版に同じ入力を与えた結果です。
Go 版がそれと 1 文字も違わないことをテストで確かめています。

`web/js/` は ES モジュールです。`core/` は `ui/` を読み込まず、`ui/` から `core/` を使う一方向の依存にしています。
`ui/` の中はお互いを呼び合います (フォームを閉じたら図を描き直す、など)。

## ライセンス

GPL-3.0-or-later (GNU General Public License v3.0 またはそれ以降)。全文は [LICENSE](LICENSE) にあります。

Copyright (C) 2026 bugizbro

## 旧 Python 版

`mappinger.py` は Go 版の元になった 1 ファイル版で、keymap-drawer で図を描きます。
Go 版と同じことができるようになったので、今後は更新しません。

## 対象

いまは ZMK の `.keymap` だけを対象にしています。

## 開発

```
mappinger             # インストール不要で起動するランチャー
src/mappinger/
├── cli.py            # 引数の解釈
├── dts.py            # .keymap の読み書き (文字列 → 文字列。ファイルには触らない)
├── render.py         # zmk-config の検出、keymap-drawer での描画、編集の書き戻し
├── server.py         # HTTP サーバー、Tailscale、自動再起動
└── web/              # 画面 (index.html に app.css と app.js を埋め込んで返す)
tests/                # pytest
```

```sh
.venv/bin/python -m pip install -e '.[dev]'
.venv/bin/python -m pytest
```
