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

- `.keymap` は文字列として読んでいます。`#define` したマクロや `#include` 先の定義は展開しません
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
web/js/ui/   表示と操作
  dom.js       要素の取得と生成、アイコン
  viz.js       動作の図解
  board.js     キーボードの図 (SVG)
  app.js       図の操作、編集フォーム、候補の一覧、保存、自動更新
test/        画面側のロジックのテスト
flake.nix    Nix のパッケージと開発用シェル
```

```sh
nix develop                      # Go、gopls、Node の入ったシェル
go test ./...                    # .keymap の読み書きのテスト
node --test test/*.test.js       # 画面側のロジックのテスト
nix flake check                  # 上の 2 つをまとめて
go run . -dev web ~/home/projects/zmk-config-roBa   # web/ を書き換えるとページが読み込み直される
nix build                        # ./result/bin/mappinger (テストも走る)
```

`internal/keymap/testdata/golden.json` は、元になった Python 版に同じ入力を与えた結果です。
Go 版がそれと 1 文字も違わないことをテストで確かめています。

`web/js/` は ES モジュールです。`core/` は `ui/` を読み込まず、`ui/` から `core/` を使う一方向の依存にしています。
`ui/app.js` はまだ 1 つの大きなファイルで、編集フォームや候補の一覧などには分けていません。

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
