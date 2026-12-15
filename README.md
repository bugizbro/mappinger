# mappinger

ZMK キーマップのライブプレビュー兼かんたんエディタ。
zmk-config の `.keymap` を [keymap-drawer](https://github.com/caksoylar/keymap-drawer) で描画してブラウザに表示し、クリックでその場で編集して `.keymap` に書き戻します。

## 使い方

```sh
# zmk-config のディレクトリで
python3 ~/home/projects/mappinger/mappinger.py

# またはパスを指定して
python3 mappinger.py ~/home/projects/zmk-config-roBa
```

必要なのは Python 3 だけです。初回だけ `mappinger.py` の隣に `.venv` を作り、keymap-drawer をインストールします。

| 引数 | 説明 |
| --- | --- |
| `repo` | zmk-config のパス (既定: カレントディレクトリ) |
| `--keymap FILE` | 編集する `.keymap` (既定: `<repo>/config/*.keymap`。複数あるときは必須) |
| `--port N` | 待ち受けポート (既定: 8765) |
| `--no-open` | ブラウザを自動で開かない |
| `--no-tailscale` | Tailscale からのアクセスを受け付けない |

## 読むファイル

- `<repo>/config/<名前>.keymap` — 編集対象
- `<repo>/config/<名前>.json` — 物理レイアウト (keymap と同じ名前)
- `<repo>/keymap_drawer.config.yaml` — keymap-drawer の設定 (任意)

## できること

- ファイルを保存すると自動で再描画
- キーやコンボにカーソルを当てると、関係するキーとコンボをハイライト
- キーのバインディング、レイヤー、コンボ、マクロ、Behavior、条件付きレイヤーの追加・編集・削除
  (整形やコメントを壊さないよう、変更箇所の文字列だけを差し替えます。描画できなくなる編集は元に戻します)
- Tailscale が動いていれば、同じ tailnet の端末 (iPhone など) からも `http://<Mac の Tailscale 名>:8765/` で開ける
- `mappinger.py` 自体を書き換えると、サーバーが自動で再起動してページも読み込み直される
