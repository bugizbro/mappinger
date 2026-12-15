#!/usr/bin/env python3
"""mappinger: ZMK キーマップのライブプレビュー兼かんたんエディタ。

    python3 mappinger.py [zmk-config のパス] [--keymap FILE] [--port 8765] [--no-open] [--no-tailscale]

zmk-config リポジトリの config/<名前>.keymap を keymap-drawer で描画してブラウザに表示する。
パスを省略するとカレントディレクトリを zmk-config として扱う。
レイアウトは keymap と同じ名前の .json、keymap-drawer の設定は
zmk-config 直下の keymap_drawer.config.yaml (あれば) を使う。
- ファイルを保存すると自動で再描画される
- キーやコンボにカーソルを当てると、関係するキーとコンボがハイライトされる
- このスクリプト自体を書き換えると、サーバーが自動で再起動してページも読み込み直される
- Tailscale が動いていれば、同じ tailnet の端末 (iPhone など) からも開ける
  (http://<この Mac の Tailscale 名>:8765/。--no-tailscale で無効)
- クリックするとその場で編集でき、.keymap に書き戻される
  (キーのバインディング / レイヤー・コンボ・マクロ・Behavior・条件付きレイヤーの
   追加、編集、削除)

初回だけこのスクリプトの隣に .venv を作って keymap-drawer をインストールする。
"""
import argparse
import html
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from collections import namedtuple
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VENV = Path(__file__).resolve().parent / ".venv"
# 対象の zmk-config。起動時に locate() が決める
ROOT = KEYMAP = LAYOUT = CONFIG = None
WATCHED = ()


def locate(repo, keymap):
    """編集する .keymap と、その隣のレイアウト・設定ファイルの場所を決める。"""
    global ROOT, KEYMAP, LAYOUT, CONFIG, WATCHED
    ROOT = Path(repo).resolve()
    if keymap:
        KEYMAP = Path(keymap).resolve()
        if not KEYMAP.is_file():
            sys.exit(f"{KEYMAP} がありません")
    else:
        found = sorted((ROOT / "config").glob("*.keymap"))
        if not found:
            sys.exit(f"{ROOT / 'config'} に .keymap がありません。zmk-config のパスを引数で指定してください")
        if len(found) > 1:
            names = ", ".join(p.name for p in found)
            sys.exit(f".keymap が複数あります ({names})。--keymap で指定してください")
        KEYMAP = found[0]
    LAYOUT = KEYMAP.with_suffix(".json")
    if not LAYOUT.is_file():
        sys.exit(f"レイアウト {LAYOUT} がありません")
    CONFIG = ROOT / "keymap_drawer.config.yaml"
    WATCHED = (KEYMAP, LAYOUT, CONFIG)


def shown_path():
    try:
        return str(KEYMAP.relative_to(ROOT))
    except ValueError:
        return str(KEYMAP)


def bootstrap():
    """keymap-drawer 入りの venv の Python で自分自身を実行し直す。"""
    if Path(sys.prefix).resolve() == VENV.resolve():
        return
    python = VENV / "bin" / "python"
    if not (VENV / "bin" / "keymap").exists():
        print(f"初回セットアップ: {VENV} に keymap-drawer をインストールします…")
        subprocess.check_call([sys.executable, "-m", "venv", str(VENV)])
        subprocess.check_call([str(python), "-m", "pip", "install", "-q", "keymap-drawer"])
    os.execv(str(python), [str(python), str(Path(__file__).resolve()), *sys.argv[1:]])


# --------------------------------------------------------------------------
# .keymap (devicetree) の読み書き。整形やコメントを壊さないよう、
# 変更があった箇所の文字列だけを差し替える。
# --------------------------------------------------------------------------

# 編集できるセクション → 無いときに作るノードの compatible
SECTIONS = {
    "keymap": None,
    "combos": 'compatible = "zmk,combos";',
    "macros": None,
    "behaviors": None,
    "conditional_layers": 'compatible = "zmk,conditional-layers";',
}
Node = namedtuple("Node", "label name start open body_end end")
Prop = namedtuple("Prop", "name value span vspan")
PROP = re.compile(r"([#\w,-]+)\s*(?:=\s*([^;]*?))?\s*;")


class EditError(Exception):
    pass


def blank(text):
    return re.sub(r"[^\n]", " ", text)


def mask(text):
    """コメントと文字列の中身を同じ長さの空白にする (文字位置は変えない)。"""
    return re.sub(
        r'//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\])*"',
        lambda m: blank(m.group()[1:-1]).join('""') if m.group()[0] == '"' else blank(m.group()),
        text,
        flags=re.S,
    )


def match_brace(masked, open_index):
    depth = 0
    for i in range(open_index, len(masked)):
        if masked[i] == "{":
            depth += 1
        elif masked[i] == "}":
            depth -= 1
            if depth == 0:
                return i
    raise EditError("波括弧の対応が取れません")


def node_body(masked, name):
    """`name { ... }` の中身の範囲 (開始, 閉じ括弧の位置)。無ければ None。"""
    m = re.search(rf"(?<![\w-]){name}\s*\{{", masked)
    if not m:
        return None
    return m.end(), match_brace(masked, m.end() - 1)


def children(masked, start, end):
    """範囲直下の子ノード。"""
    nodes = []
    i = start
    while (open_index := masked.find("{", i, end)) >= 0:
        close = match_brace(masked, open_index)
        head = re.search(r"(?:([\w-]+)\s*:\s*)?([\w-]+)\s*$", masked[i:open_index])
        if not head:
            raise EditError("ノード名を読み取れません")
        tail = re.match(r"\s*;", masked[close + 1 :])
        node_end = close + 1 + (tail.end() if tail else 0)
        nodes.append(
            Node(head.group(1), head.group(2), i + head.start(), open_index, close, node_end)
        )
        i = node_end
    return nodes


def section_nodes(masked, section):
    body = node_body(masked, section)
    return children(masked, *body) if body else []


def node_props(masked, text, node):
    if "{" in masked[node.open + 1 : node.body_end]:
        raise EditError(f"{node.name} は入れ子のノードを含むため編集できません")
    props = []
    for m in PROP.finditer(masked, node.open + 1, node.body_end):
        value = text[m.start(2) : m.end(2)] if m.group(2) is not None else None
        props.append(Prop(m.group(1), value, m.span(), m.span(2)))
    return props


def shown(value):
    """フォームに出す形 (各行の字下げを落とす)。値なしの真偽プロパティは空文字。"""
    if value is None:
        return ""
    return "\n".join(line.strip() for line in str(value).strip().splitlines())


def statement(indent, name, value):
    if value == "":
        return f"{name};"
    return f"{name} = " + f"\n{indent}    ".join(value.split("\n")) + ";"


def line_start(text, index):
    return text.rfind("\n", 0, index) + 1


def binding_spans(masked, start, end):
    """bindings の中身を & 区切りで (開始, 終了, 次の開始) に分ける。"""
    amps = [start + m.start() for m in re.finditer("&", masked[start:end])]
    spans = []
    for n, a in enumerate(amps):
        nxt = amps[n + 1] if n + 1 < len(amps) else end
        spans.append((a, a + len(masked[a:nxt].rstrip()), nxt))
    return spans


def layer_binding_spans(masked, text, node):
    for p in node_props(masked, text, node):
        if p.name == "bindings":
            a, b = p.vspan
            return binding_spans(masked, masked.index("<", a, b) + 1, masked.rindex(">", a, b))
    raise EditError(f"{node.name} に bindings がありません")


def node_note(text, node):
    """ノードの直前 (空行をはさんでもよい) と開き括弧の後ろの // コメントを、説明として読む。"""
    lines = text[: line_start(text, node.start)].split("\n")[:-1]
    while lines and not lines[-1].strip():
        lines.pop()
    note = []
    while lines and lines[-1].strip().startswith("//"):
        note.insert(0, lines.pop().strip()[2:].strip())
    tail = re.match(r"[ \t]*//([^\n]*)", text[node.open + 1 :])
    if tail:
        note.append(tail.group(1).strip())
    return "\n".join(line for line in note if line)


def read_source(text):
    """編集フォームに出す「いまの値」を .keymap から読む。"""
    masked = mask(text)
    sections = {}
    for section in SECTIONS:
        sections[section] = [
            {
                "label": node.label or "",
                "name": node.name,
                "note": node_note(text, node),
                "props": [
                    [p.name, shown(p.value)]
                    for p in node_props(masked, text, node)
                    if not (section == "keymap" and p.name == "bindings")
                ],
            }
            for node in section_nodes(masked, section)
        ]
    layers = [
        [" ".join(text[a:b].split()) for a, b, _ in layer_binding_spans(masked, text, node)]
        for node in section_nodes(masked, "keymap")
    ]
    return {"sections": sections, "layers": layers}


def clean_binding(value):
    binding = " ".join(str(value).split())
    ok = re.fullmatch(r"&[A-Za-z_]\w*(?: [\w(),.+\-]+)*", binding)
    if not ok or binding.count("(") != binding.count(")"):
        raise EditError("バインディングの書式が不正です (例: &kp TAB、&kp LC(A))")
    return binding


def clean_props(props):
    cleaned = []
    for name, value in props:
        name, value = str(name).strip(), shown(value)
        if not re.fullmatch(r"#?[A-Za-z][\w,-]*", name):
            raise EditError(f"プロパティ名が不正です: {name}")
        if name in [n for n, _ in cleaned]:
            raise EditError(f"プロパティ {name} が重複しています")
        plain = mask(value)
        balanced = all(plain.count(a) == plain.count(b) for a, b in ("<>", "()"))
        if re.search(r"[;{}]", plain) or plain.count('"') % 2 or not balanced:
            raise EditError(f"{name} の値の書式が不正です (; や括弧の閉じ忘れなど)")
        cleaned.append((name, value))
    return cleaned


def apply_spans(text, edits):
    for a, b, value in sorted(edits, reverse=True):  # 後ろから差し替えて位置ずれを防ぐ
        text = text[:a] + value + text[b:]
    return text


def edit_key(text, layer, pos, binding):
    masked = mask(text)
    a, b, nxt = layer_binding_spans(masked, text, section_nodes(masked, "keymap")[layer])[pos]
    gap = text[b:nxt]
    if gap and not gap.strip(" "):
        # 同じ行に次のキーが続くときは、列の位置をなるべく保つ
        padding = max(min(len(gap), 2), (nxt - a) - len(binding))
        return text[:a] + binding + " " * padding + text[nxt:]
    return text[:a] + binding + text[b:]


def ensure_section(text, section):
    """combos / macros などのセクションが無ければ keymap の直前に作る。"""
    masked = mask(text)
    if node_body(masked, section):
        return text
    keymap = re.search(r"(?<![\w-])keymap\s*\{", masked)
    if not keymap:
        raise EditError("keymap ノードが見つかりません")
    at = line_start(text, keymap.start())
    indent = text[at : keymap.start()]
    compatible = f"{indent}    {SECTIONS[section]}\n" if SECTIONS[section] else ""
    return text[:at] + f"{indent}{section} {{\n{compatible}{indent}}};\n\n" + text[at:]


def check_names(masked, siblings, own, label, name):
    if not re.fullmatch(r"[A-Za-z_][\w-]*", name):
        raise EditError("名前は半角英数字と _ で入力してください")
    if label and not re.fullmatch(r"[A-Za-z_]\w*", label):
        raise EditError("ラベルは半角英数字と _ で入力してください")
    if any(node.name == name for node in siblings if node is not own):
        raise EditError(f"{name} という名前は既に使われています")
    if label and label != (own.label if own else None):
        if re.search(rf"(?<![\w&-]){label}\s*:", masked):
            raise EditError(f"ラベル {label} は既に使われています")


def trans_block(key_count):
    keys = ["&trans"] * key_count
    return "<\n" + "\n".join("  ".join(keys[i : i + 10]) for i in range(0, key_count, 10)) + "\n>"


def node_save(text, section, index, label, name, props, key_count):
    label, name = str(label or "").strip(), str(name or "").strip()
    props = clean_props(props)
    if section == "keymap" and any(n == "bindings" for n, _ in props):
        raise EditError("レイヤーの bindings は図のキーをクリックして編集してください")
    head = f"{label}: {name}" if label else name

    if index < 0:  # 追加
        text = ensure_section(text, section)
        masked = mask(text)
        body = node_body(masked, section)
        check_names(masked, children(masked, *body), None, label, name)
        if section == "keymap":
            props.append(("bindings", trans_block(key_count)))
        at = line_start(text, body[1])
        inner = text[at : body[1]] + "    "
        lines = [f"{inner}    {statement(inner + '    ', n, v)}\n" for n, v in props]
        return text[:at] + f"\n{inner}{head} {{\n" + "".join(lines) + f"{inner}}};\n" + text[at:]

    masked = mask(text)
    nodes = section_nodes(masked, section)
    node = nodes[index]
    check_names(masked, nodes, node, label, name)
    current = node_props(masked, text, node)
    wanted = dict(props)
    edits = []
    if (node.label or "", node.name) != (label, name):
        edits.append((node.start, node.open, head + " "))
    for p in current:
        if section == "keymap" and p.name == "bindings":
            continue
        a, b = p.span
        at = line_start(text, a)
        own_line = not text[at:a].strip()
        if p.name not in wanted:  # 削除 (行ごと消す)
            rest = re.match(r"[ \t]*\n", text[b:])
            if own_line and rest:
                a, b = at, b + rest.end()
            edits.append((a, b, ""))
        elif shown(p.value) != wanted[p.name]:
            indent = text[at:a] if own_line else ""
            edits.append((a, b, statement(indent, p.name, wanted[p.name])))
    added = [(n, v) for n, v in props if n not in {p.name for p in current}]
    if added:
        at = line_start(text, node.body_end)
        indent = text[at : node.body_end]
        if indent.strip():
            raise EditError("このノードにはプロパティを追加できません (1 行で書かれています)")
        lines = [f"{indent}    {statement(indent + '    ', n, v)}\n" for n, v in added]
        edits.append((at, at, "".join(lines)))
    text = apply_spans(text, edits)

    if node.label and label and label != node.label:  # &旧ラベル の参照も付け替える
        refs = re.finditer(rf"&{node.label}(?![\w-])", mask(text))
        text = apply_spans(text, [(m.start(), m.end(), f"&{label}") for m in refs])
    return text


def node_delete(text, section, index):
    node = section_nodes(mask(text), section)[index]
    a = line_start(text, node.start)
    b = node.end + 1 if text[node.end : node.end + 1] == "\n" else node.end
    if text[:a].endswith("\n\n"):
        a -= 1
    return text[:a] + text[b:]


def node_move(text, section, index, delta):
    nodes = section_nodes(mask(text), section)
    other = index + delta
    if delta not in (-1, 1) or not 0 <= other < len(nodes):
        raise EditError("これ以上は動かせません")
    first, second = sorted((nodes[index], nodes[other]), key=lambda node: node.start)
    return (
        text[: first.start]
        + text[second.start : second.end]
        + text[first.end : second.start]
        + text[first.start : first.end]
        + text[second.end :]
    )


def apply_edit(text, request, key_count):
    op = request.get("op")
    try:
        if op == "key":
            return edit_key(
                text, int(request["layer"]), int(request["pos"]), clean_binding(request["binding"])
            )
        section, index = request["section"], int(request["index"])
        if section not in SECTIONS:
            raise EditError("不明なセクションです")
        if op == "node-save":
            return node_save(
                text, section, index, request.get("label"), request.get("name"),
                request["props"], key_count,
            )
        if index < 0:
            raise IndexError
        if op == "node-delete":
            return node_delete(text, section, index)
        if op == "node-move":
            return node_move(text, section, index, int(request["delta"]))
    except (KeyError, IndexError, TypeError, ValueError):
        raise EditError("編集対象が見つかりません")
    raise EditError("不明な操作です")


# --------------------------------------------------------------------------
# 描画
# --------------------------------------------------------------------------


def run_keymap(*args, stdin=None):
    result = subprocess.run(
        [str(VENV / "bin" / "keymap"), *args], input=stdin, capture_output=True, text=True
    )
    if result.returncode != 0:
        lines = result.stderr.strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "keymap-drawer が失敗しました")
    return result.stdout


def legend(key):
    """keymap-drawer のキー表現 (文字列 or dict) からタップ時の表示名を取り出す。"""
    if isinstance(key, dict):
        return str(key.get("t") or key.get("tap") or "")
    return "" if key is None else str(key)


def read_keymap():
    return KEYMAP.read_bytes().decode("utf-8")


def write_keymap(text):
    KEYMAP.write_bytes(text.encode("utf-8"))


def one_param_macros(text):
    try:
        macros = read_source(text)["sections"]["macros"]
    except (EditError, ValueError):
        return set()
    return {m["label"] for m in macros if "one-param" in dict(m["props"]).get("compatible", "")}


def tidy(key, macros, names):
    """`&to_layer_0 P` のような引数 1 つのマクロは、引数 (P) だけをキーに表示する。

    引数は keymap-drawer を通らないので、表示名 (⎋ など) への置き換えもここで行う。
    """
    text = key.get("t") if isinstance(key, dict) else key
    m = re.fullmatch(r"&(\w+) (.+)", text) if isinstance(text, str) else None
    if not m or m.group(1) not in macros:
        return key
    shown = str(names.get(m.group(2), m.group(2)))
    return {**key, "t": shown} if isinstance(key, dict) else shown


def build():
    import yaml  # keymap-drawer の依存として venv に入っている

    config = ["-c", str(CONFIG)] if CONFIG.exists() else []
    data = yaml.safe_load(run_keymap(*config, "parse", "-z", str(KEYMAP)))
    layers = list(data["layers"])
    macros = one_param_macros(read_keymap())
    settings = (yaml.safe_load(CONFIG.read_text("utf-8")) or {}) if CONFIG.exists() else {}
    names = (settings.get("parse_config") or {}).get("zmk_keycode_map") or {}
    for name in layers:
        data["layers"][name] = [tidy(key, macros, names) for key in data["layers"][name]]
    tidied = yaml.safe_dump(data, allow_unicode=True, sort_keys=False)
    svg = run_keymap(*config, "draw", "-", "-j", str(LAYOUT), stdin=tidied)
    base = [legend(key) for key in data["layers"][layers[0]]]
    drawn = data.get("combos") or []

    # 自前で読んだ内容が keymap-drawer の解釈と食い違うときは、
    # 間違った場所を書き換えないよう編集を無効にする
    source, note = None, None
    try:
        source = read_source(read_keymap())
        positions = [
            [int(p) for p in dict(node["props"]).get("key-positions", "").strip("<>").split()]
            for node in source["sections"]["combos"]
        ]
        same_combos = positions == [combo["p"] for combo in drawn]
        same_layers = [len(keys) for keys in source["layers"]] == [len(base)] * len(layers)
        if not (same_combos and same_layers):
            source, note = None, "キーマップの構造を読み取れなかったため、編集は無効です"
    except (EditError, ValueError) as exc:
        source, note = None, f"編集は無効です: {exc}"

    combos = []
    for index, combo in enumerate(drawn):
        node = source["sections"]["combos"][index] if source else {"name": "", "props": []}
        combos.append(
            {
                "name": node["name"],
                "positions": combo["p"],
                "label": legend(combo.get("k")),
                "raw": " ".join(dict(node["props"]).get("bindings", "").strip("<>").split()),
                "layers": combo.get("l") or layers,
            }
        )
    return {
        "svg": svg,
        "combos": combos,
        "layers": layers,
        "base": base,
        "sections": source["sections"] if source else None,
        "bindings": source["layers"] if source else None,
        "editable": source is not None,
        "note": note,
    }


class State:
    def __init__(self):
        self.lock = threading.RLock()
        self.stamp = None
        self.version = 0
        self.payload = {"svg": "", "combos": [], "layers": [], "base": [], "editable": False}
        self.error = None

    def current(self):
        """監視対象が変わっていたら再描画して、最新の状態を返す。"""
        with self.lock:
            stamp = tuple(p.stat().st_mtime_ns if p.exists() else 0 for p in WATCHED)
            if stamp != self.stamp:
                self.stamp = stamp
                self.version += 1
                try:
                    self.payload = build()
                    self.error = None
                    print(f"描画しました (v{self.version})")
                except Exception as exc:  # 失敗しても直前の図は残す
                    self.error = str(exc)
                    print(f"描画に失敗: {exc}")
            return {"version": self.version, "error": self.error, **self.payload}

    def edit(self, request):
        with self.lock:
            state = self.current()
            if request.get("version") != state["version"]:
                return {"error": "キーマップが変更されています。もう一度クリックして開き直してください"}
            if state["error"] or not state["editable"]:
                return {"error": "いまは編集できません"}
            old = read_keymap()
            try:
                new = apply_edit(old, request, len(state["base"]))
            except EditError as exc:
                return {"error": str(exc)}
            if new == old:
                return {"ok": True}
            write_keymap(new)
            state = self.current()
            if state["error"] or not state["editable"]:
                reason = state["error"] or state["note"]
                write_keymap(old)
                self.current()
                return {"error": f"描画できなくなるため元に戻しました: {reason}"}
            print(f"書き込みました: {request.get('op')}")
            return {"ok": True}


STATE = State()
BOOT = str(time.time_ns())  # 起動ごとに変わる。ページはこれが変わったら読み込み直す


def restart_on_change():
    """このスクリプトが書き換えられたら、同じ引数で自分を起動し直す。"""
    script = Path(__file__).resolve()
    stamp = script.stat().st_mtime_ns
    while True:
        time.sleep(1)
        try:
            now = script.stat().st_mtime_ns
            if now == stamp:
                continue
            stamp = now
            compile(script.read_text("utf-8"), str(script), "exec")  # 書きかけで壊れている間は待つ
        except (OSError, SyntaxError, ValueError) as exc:
            print(f"再起動を保留: {exc}")
            continue
        print("スクリプトが変更されたので再起動します")
        args = [a for a in sys.argv[1:] if a != "--no-open"]
        os.execv(sys.executable, [sys.executable, str(script), *args, "--no-open"])


class Handler(BaseHTTPRequestHandler):
    hosts = set()

    def trusted(self):
        """他サイトのページからこのサーバーを操作されないようにする。"""
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        return host in self.hosts and origin in (None, f"http://{host}")

    def do_GET(self):
        if not self.trusted():
            return self.send_error(403)
        path, _, query = self.path.partition("?")
        if path == "/":
            page = PAGE.replace("__NAME__", html.escape(KEYMAP.stem)).replace(
                "__KEYMAP__", html.escape(shown_path())
            )
            self.reply(page.encode(), "text/html; charset=utf-8")
        elif path == "/state":
            state = {**STATE.current(), "boot": BOOT}
            if query == f"v={state['version']}":
                state = {"version": state["version"], "boot": BOOT}
            self.reply(json.dumps(state).encode(), "application/json")
        else:
            self.send_error(404)

    def do_POST(self):
        is_json = self.headers.get("Content-Type", "").startswith("application/json")
        if self.path != "/edit" or not self.trusted() or not is_json:
            return self.send_error(403)
        try:
            request = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            result = STATE.edit(request)
        except (ValueError, AttributeError):
            result = {"error": "リクエストが不正です"}
        self.reply(json.dumps(result).encode(), "application/json")

    def reply(self, body, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


PAGE = r"""<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__NAME__ keymap</title>
<link rel="icon" href="data:,">
<script>
  // 描画前にテーマを決める (保存した選択が無ければ OS の設定に合わせる)
  document.documentElement.dataset.theme = localStorage.getItem('theme')
    || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
</script>
<style>
  /* 配色と形は白地 + 赤 (#f00) + 黒の太字、角丸 8px / 16px、2px の枠線で統一する */
  :root {
    color-scheme: light;
    --bg: #ffffff; --band: #f2f2f2; --panel: #f5f5f5; --card: #ffffff; --ink: #000000; --muted: #666666;
    --faint: #b3b3b3; --line: #e6e6e6; --accent: #ff0000; --accent-ink: #e60000; --accent-soft: #ffe5e5;
    --on-accent: #ffffff; --sel: #ffd6d6; --key: #ffffff; --key-line: #b3b3b3; --lip: #b3b3b3;
    --c-mod: #ece8fb; --c-layer: #dde9fb; --c-mouse: #d8f0ee; --c-macro: #e4f1d8;
    --c-system: #fff0bf; --c-held: #ffc9c9; --danger: #e60000; --ok: #1f9d3a;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --sans: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Noto Sans JP", "Yu Gothic", Meiryo, Helvetica, Arial, sans-serif;
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: #1a1a1a; --band: #000000; --panel: #262626; --card: #1a1a1a; --ink: #ffffff; --muted: #b3b3b3;
    --faint: #666666; --line: #333333; --accent: #ff0000; --accent-ink: #ff5c5c; --accent-soft: #4d0a0a;
    --on-accent: #ffffff; --sel: #6b2a2a; --key: #333333; --key-line: #4d4d4d; --lip: #000000;
    --c-mod: #3b3460; --c-layer: #213f63; --c-mouse: #1c4a50; --c-macro: #2f4a26;
    --c-system: #5c4a12; --c-held: #7a1f1f; --danger: #ff5c5c; --ok: #51cf66;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; background: var(--bg); color: var(--ink);
         font: 14px/1.6 var(--sans); -webkit-font-smoothing: antialiased; }
  .app { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100%; }

  /* ヘッダー */
  header { display: flex; align-items: center; gap: 14px; padding: 12px 24px; background: var(--bg);
           border-bottom: 1px solid var(--line); }
  .brand { display: flex; align-items: center; gap: 12px; font-weight: 800; font-size: 14px; letter-spacing: .04em; }
  .brand b { padding: 3px 14px 4px; border-radius: 8px; background: var(--accent); color: var(--on-accent);
             font-size: 19px; font-weight: 900; letter-spacing: .02em; }
  .brand small { font: 12px var(--mono); color: var(--muted); font-weight: 400; letter-spacing: 0; }
  #status { margin-left: auto; font-size: 12px; font-weight: 700; color: var(--muted); display: flex;
            align-items: center; gap: 7px; }
  #status::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--ok);
                    transition: box-shadow .5s; }
  #status.flash::before { box-shadow: 0 0 0 5px color-mix(in srgb, var(--ok) 30%, transparent); }
  #status.down::before { background: var(--danger); }

  /* テーマ切替 */
  .seg { display: inline-flex; padding: 2px; border-radius: 8px; background: var(--band); }
  .seg button { border: 0; padding: 3px 12px; border-radius: 6px; background: none; color: var(--muted); }
  .seg button:hover { background: none; color: var(--accent-ink); }
  :root[data-theme="light"] .seg [data-set="light"], :root[data-theme="dark"] .seg [data-set="dark"] {
    background: var(--card); color: var(--ink); box-shadow: 0 1px 2px rgba(0, 0, 0, .2); }

  /* レイヤー選択 */
  .picker { position: relative; }
  #layer-button { display: flex; align-items: center; gap: 12px; padding: 6px 14px 6px 8px;
                  font-size: 22px; font-weight: 900; letter-spacing: .04em; line-height: 1.3; }
  #layer-button i, .layer-card i { font: 700 13px var(--mono); font-style: normal; min-width: 30px; padding: 4px 0;
                                   border-radius: 6px; text-align: center; background: var(--accent); color: var(--on-accent); }
  #layer-button::after { content: "▾"; font-size: 14px; }
  #layer-button:hover { background: var(--card); color: var(--accent-ink); border-color: var(--accent); }
  #layer-menu { position: absolute; top: calc(100% + 8px); left: 0; z-index: 5; width: min(600px, 76vw);
                display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 8px;
                padding: 14px; background: var(--card); border: 2px solid var(--ink); border-radius: 16px;
                box-shadow: 0 16px 40px rgba(0, 0, 0, .25); }
  #layer-menu[hidden] { display: none; }
  .layer-card { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 0 10px;
                padding: 8px 10px; text-align: left; border-color: var(--line); font-size: 14px; }
  .layer-card i { grid-row: span 2; background: var(--band); color: var(--muted); }
  .layer-card b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .layer-card small { font-size: 11px; font-weight: 400; color: var(--muted); }
  .layer-card:hover { background: var(--card); color: var(--accent-ink); border-color: var(--accent); }
  .layer-card.on { border-color: var(--accent); background: var(--accent-soft); }
  .layer-card.on i { background: var(--accent); color: var(--on-accent); }
  .layer-card.add { border-style: dashed; border-color: var(--faint); color: var(--muted); min-height: 52px; }

  /* 本体 */
  main { display: grid; grid-template-columns: minmax(0, 7fr) 16px minmax(0, 3fr);
         padding: 20px 24px; min-height: 0; background: var(--band); }
  .stage, aside { background: var(--card); border: 1px solid var(--line); border-radius: 16px; min-height: 0; }
  .stage { display: flex; flex-direction: column; padding: 20px 24px; overflow: auto; }
  .stage-body { flex: 1; display: flex; gap: 16px; min-height: 0; margin-top: 12px; }
  .stage-main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  #rail-toggle { display: inline-flex; padding: 9px; }
  #rail-toggle .ic { width: 20px; height: 20px; }
  #rail-toggle.on { background: var(--ink); color: var(--bg); }
  #rail { flex: none; width: 174px; display: flex; flex-direction: column; gap: 4px; padding-right: 12px;
          border-right: 1px solid var(--line); overflow-y: auto; }
  #rail[hidden] { display: none; }
  .rail-tab { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 0; border-left: 4px solid transparent;
              border-radius: 0 8px 8px 0; background: none; text-align: left; font-size: 13px; }
  .rail-tab i { flex: none; font: 700 11px var(--mono); font-style: normal; min-width: 26px; padding: 2px 0; border-radius: 6px;
                text-align: center; background: var(--band); color: var(--muted); }
  .rail-tab span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rail-tab:hover { background: var(--panel); color: var(--accent-ink); }
  .rail-tab.on { background: var(--accent-soft); border-left-color: var(--accent); }
  .rail-tab.on i { background: var(--accent); color: var(--on-accent); }
  .rail-tab.add { margin-top: 6px; color: var(--muted); font-weight: 400; font-size: 12px; }
  .stage-head { display: flex; align-items: center; gap: 12px; }
  #combo-open { margin-left: auto; }
  #combo-open.on { background: var(--ink); color: var(--bg); }
  #pickbar:not([hidden]) + #combo-open { margin-left: 8px; }
  #split { position: relative; cursor: col-resize; touch-action: none; }
  #split::after { content: ""; position: absolute; top: calc(50% - 28px); left: 6px; width: 4px; height: 56px;
                  border-radius: 2px; background: var(--faint); transition: background .15s; }
  #split:hover::after, #split.drag::after { background: var(--accent); }
  #pickbar { margin-left: auto; display: flex; align-items: center; gap: 10px; padding: 3px 4px 3px 14px;
             border: 2px solid var(--accent); border-radius: 8px; background: var(--accent-soft); font-size: 12px; }
  #pickbar[hidden] { display: none; }
  #pickbar b { font-size: 12px; }
  #pickbar button { margin: 0; }
  #map { flex: 1; min-height: 220px; display: flex; align-items: center; justify-content: center; padding: 8px 0; }
  #map svg { width: 100%; height: 100%; max-height: 520px; display: block; }
  #info { flex: none; height: 76px; padding: 8px 16px; border-radius: 8px; background: var(--panel);
          display: flex; flex-wrap: wrap; align-items: center; align-content: center; gap: 4px 12px;
          overflow-y: auto; }
  #info .ht { padding: 2px 8px; gap: 2px; }
  #info .hint { color: var(--muted); font-size: 13px; }
  #info code { font: 13px var(--mono); }
  .alert { display: none; margin-top: 10px; padding: 8px 12px; border-radius: 8px; font-size: 12px;
           font-weight: 700; background: color-mix(in srgb, var(--danger) 12%, var(--card));
           color: var(--danger); word-break: break-word; }
  .alert.ok { background: color-mix(in srgb, var(--ok) 14%, var(--card)); color: var(--ok); }

  /* 部品 */
  kbd { font: 12px var(--mono); padding: 1px 7px; border: 1px solid var(--key-line); border-radius: 5px;
        background: var(--key); color: var(--ink); box-shadow: 0 1.5px 0 var(--lip); white-space: pre; }
  .chip { font-size: 11px; font-weight: 700; padding: 1px 9px; border-radius: 999px; background: var(--ink);
          color: var(--bg); }
  .meta { font: 11px var(--mono); color: var(--muted); word-break: break-all; }
  .out { font: 700 13px var(--mono); white-space: pre; }
  button, select { font: inherit; font-size: 12px; font-weight: 700; padding: 4px 13px;
                   border: 2px solid var(--ink); border-radius: 8px; background: var(--card);
                   color: var(--ink); cursor: pointer; transition: background .15s, color .15s, border-color .15s; }
  button:hover { background: var(--ink); color: var(--bg); }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  button.primary:hover { background: var(--card); color: var(--accent-ink); }
  button.danger { border-color: var(--danger); color: var(--danger); margin-left: auto; }
  button.danger:hover { background: var(--danger); color: var(--on-accent); }
  button.icon { padding: 4px 9px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  /* 動作の図解: 同時押しは + でつないで囲み、順番に押すものは → でつなぐ */
  .viz { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 5px; vertical-align: middle;
         font-size: 12px; line-height: 1.3; }
  .viz.none { color: var(--faint); font: 11px var(--mono); }
  .ic { width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.6;
        stroke-linecap: round; stroke-linejoin: round; }
  .cap { display: inline-flex; align-items: baseline; gap: 4px; min-width: 24px; justify-content: center;
         padding: 2px 7px; font-weight: 700; }
  .cap.sym { font-size: 16px; line-height: 1.1; }
  .cap small { font: 700 9px var(--mono); color: var(--muted); }
  .cap.ph { border-style: dashed; box-shadow: none; background: none; color: var(--muted); font-weight: 400; }
  .chord { display: inline-flex; align-items: center; gap: 3px; padding: 2px 4px; border-radius: 8px;
           background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); }
  .plus { font: 900 12px var(--mono); color: var(--accent-ink); }
  .then { display: inline-flex; color: var(--muted); }
  .then .ic { width: 16px; }
  .seq { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  .holdspan { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 2px 6px 4px;
              border: 2px solid var(--ink); border-top: 0; border-radius: 0 0 8px 8px; }
  .press, .release, .pause, .wait, .lay, .mouse, .sys, .note { display: inline-flex; align-items: center; gap: 4px; }
  .press { color: var(--accent-ink); }
  .press .cap { border-color: var(--accent); box-shadow: 0 1.5px 0 var(--accent); }
  .release { color: var(--muted); }
  .pause, .wait { padding: 1px 8px; border-radius: 999px; border: 1px dashed var(--faint); color: var(--muted);
                  font-size: 11px; white-space: nowrap; }
  .lay, .mouse, .sys { padding: 2px 9px; border-radius: 8px; font-weight: 700; white-space: nowrap; }
  .lay { background: var(--c-layer); }
  .mouse { background: var(--c-mouse); }
  .sys { background: var(--c-system); }
  .lay small, .note small { font-size: 10px; font-weight: 400; color: var(--muted); }
  .note small { white-space: nowrap; }
  .ghost { color: var(--faint); font: 11px var(--mono); white-space: nowrap; }
  .ht { display: inline-grid; gap: 4px; padding: 4px 8px; border-radius: 8px; background: var(--panel);
        border: 1px solid var(--line); }
  .ht-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .ht-row > em { display: inline-flex; align-items: center; gap: 3px; min-width: 4.6em; font-style: normal;
                 font-size: 10px; font-weight: 700; color: var(--muted); white-space: nowrap; }

  /* 右パネル */
  aside { display: flex; flex-direction: column; overflow: hidden; container-type: inline-size; }
  /* 右パネルが狭いときは、見出しを上・中身を下に積む */
  @container (max-width: 400px) {
    aside #editor { padding: 16px; }
    aside .slot { grid-template-columns: minmax(0, 1fr) auto; gap: 8px 10px; padding: 10px 12px; }
    aside .slot > em { grid-column: 1; grid-row: 1; }
    aside .slot::after { grid-column: 2; grid-row: 1; justify-self: end; }
    aside .slot .val { grid-column: 1 / -1; grid-row: 2; }
    aside .effect { grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 10px 12px; }
    aside #editor .names { grid-template-columns: 1fr; }
  }
  #browser { display: flex; flex-direction: column; min-height: 0; flex: 1; }
  #browser[hidden], #editor[hidden] { display: none; }
  #tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 10px 10px 0; border-bottom: 2px solid var(--line); }
  #tabs button { border: 0; border-bottom: 3px solid transparent; border-radius: 0; background: none;
                 margin-bottom: -2px; padding: 7px 9px; color: var(--muted); font-size: 13px; white-space: nowrap; }
  #tabs button:hover { color: var(--accent-ink); background: none; }
  #tabs button.on { color: var(--ink); border-bottom-color: var(--accent); }
  #tabs button small { font: 11px var(--mono); color: var(--faint); margin-left: 3px; }
  #tabs .add { margin: 0 0 0 auto; align-self: center; border: 2px solid var(--accent); border-radius: 8px;
               padding: 2px 10px; color: var(--on-accent); background: var(--accent); }
  #tabs .add:hover { background: var(--card); color: var(--accent-ink); }
  #list { list-style: none; margin: 0; padding: 10px; overflow-y: auto; flex: 1; }
  #list li { padding: 12px 14px; border: 2px solid var(--line); border-radius: 12px; cursor: pointer; background: var(--card);
             display: grid; gap: 5px; }
  #list li + li { margin-top: 8px; }
  #list li:hover, #list li.hl { border-color: var(--accent); background: color-mix(in srgb, var(--accent-soft) 40%, transparent); }
  #list.filtered li:not(.hl) { opacity: .4; }
  #list .layer-row .out { display: flex; align-items: center; gap: 10px; font-family: var(--sans); font-size: 14px; }
  #list .layer-row .out i { font: 700 12px var(--mono); min-width: 28px; padding: 2px 0; border-radius: 6px; text-align: center;
                            background: var(--band); color: var(--muted); }
  #list .layer-row.cur .out i { background: var(--accent); color: var(--on-accent); }
  #list .empty { color: var(--muted); cursor: default; border: 0; background: none; font-size: 13px; }
  .keys { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; font: 12px var(--mono); }
  .keys .arrow { display: inline-flex; color: var(--muted); }

  /* 編集フォーム */
  #editor { padding: 24px; overflow: hidden auto; flex: 1; }
  #editor .title { display: flex; align-items: center; gap: 10px; font-weight: 900; font-size: 20px;
                   letter-spacing: .04em; margin-bottom: 12px; }
  #editor .title::before { content: ""; width: 6px; height: 20px; border-radius: 2px; background: var(--accent); }
  #editor .title .tools { margin-left: auto; display: flex; gap: 6px; }
  .tools button { display: inline-flex; padding: 7px; }
  .tools .ic { width: 18px; height: 18px; }
  .tools button:disabled { opacity: .35; cursor: default; background: var(--card); color: var(--ink); }
  .shade { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; padding: 24px;
           background: rgba(0, 0, 0, .55); }
  .dialog { width: min(460px, 100%); display: grid; gap: 12px; padding: 24px; border-radius: 16px;
            background: var(--card); border: 2px solid var(--ink); box-shadow: 0 24px 60px rgba(0, 0, 0, .4); }
  .dialog .title { display: flex; align-items: center; gap: 10px; font-size: 18px; font-weight: 900; letter-spacing: .04em; }
  .dialog .title::before { content: ""; width: 6px; height: 20px; border-radius: 2px; background: var(--accent); }
  .dialog .effect > div { display: grid; gap: 4px; justify-items: start; }
  .dialog .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
  .dialog .buttons button { padding: 7px 18px; font-size: 13px; min-width: 96px; }
  .dialog .hint { font-size: 13px; color: var(--muted); }
  #editor label { display: block; font-size: 12px; font-weight: 700; color: var(--muted); margin: 18px 0 6px; }
  #editor input, #editor textarea, #editor select.wide {
    width: 100%; font: 13px var(--mono); padding: 9px 12px; border: 2px solid var(--line);
    border-radius: 8px; background: var(--card); color: var(--ink); }
  #editor textarea { resize: vertical; white-space: pre-wrap; word-break: break-all; display: block; }
  #editor input:focus, #editor textarea:focus { outline: none; border-color: var(--ink); }
  #editor .names { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  #editor .prop { display: grid; grid-template-columns: 170px minmax(0, 1fr) auto; gap: 4px;
                  align-items: start; margin-top: 6px; }
  #editor .prop.warn input { border-color: var(--danger); }
  #editor .prop.warn::after { content: "このノードでは使えないプロパティ名かもしれません"; grid-column: 1 / -1;
                              font-size: 11px; color: var(--danger); }
  #editor .prop .preview { grid-column: 1 / -1; }
  #editor .prop .preview:empty { display: none; }
  #editor .preview { padding: 10px 12px; border-radius: 8px; background: var(--panel); }
  .slots { display: grid; gap: 8px; margin-top: 16px; }
  .slot { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; align-items: center; gap: 14px;
          width: 100%; min-height: 64px; padding: 12px 16px; text-align: left; font-weight: 400;
          border-color: var(--line); border-radius: 12px; }
  .slot::after { content: "変更"; font-size: 11px; font-weight: 700; color: var(--muted); }
  .slot:hover { background: color-mix(in srgb, var(--accent-soft) 40%, var(--card)); color: var(--ink);
                border-color: var(--accent); }
  .slot:hover::after { color: var(--accent-ink); }
  .slot > em, .effect > em { display: grid; gap: 2px; font-style: normal; font-size: 12px; font-weight: 700; color: var(--muted); }
  .slot > em span { display: inline-flex; align-items: center; gap: 5px; color: var(--ink); font-size: 13px; }
  .slot > em small { font-size: 10px; font-weight: 400; }
  .slot .val { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 14px; }
  .slot .val code { font: 700 15px var(--mono); word-break: break-all; }
  .slot .val .desc { font-size: 11px; color: var(--muted); white-space: pre-line; }
  .note-text { font-size: 12px; line-height: 1.6; white-space: pre-line; }
  .slot .val .cap { min-width: 36px; padding: 5px 11px; font-size: 16px; border-radius: 7px; }
  .slot .val .cap.sym { font-size: 20px; }
  .slot .val .cap small { font-size: 10px; }
  .slot .val .lay, .slot .val .mouse, .slot .val .sys { padding: 5px 12px; font-size: 14px; }
  .effect { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: 14px;
            padding: 12px 16px; border-radius: 12px; background: var(--panel); }
  .fields { display: grid; gap: 8px; }
  .field { display: grid; gap: 8px; padding: 10px 12px; border: 2px solid var(--line); border-radius: 12px; }
  .field-head { display: flex; align-items: center; gap: 8px; min-height: 30px; }
  .field-head > div { flex: 1; min-width: 0; line-height: 1.4; }
  .field-head b { display: block; font-size: 13px; }
  .field-head code { font: 11px var(--mono); color: var(--muted); }
  .field-head .ctl { display: inline-flex; white-space: nowrap; align-items: center; gap: 6px; font-size: 12px;
                     color: var(--muted); }
  .field-head .ctl.on { color: var(--ok); font-weight: 700; }
  .field-head .x { border-color: transparent; color: var(--muted); }
  #editor .field input[type="number"] { width: 92px; text-align: right; }
  #editor select.wide { font-family: var(--sans); font-weight: 400; }
  .offers { display: grid; gap: 4px; margin-top: 6px; }
  .offer { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 10px; align-items: center; text-align: left;
           padding: 8px 12px; border: 1px dashed var(--faint); font-weight: 400; }
  .offer::before { content: "＋"; grid-row: 1 / span 2; grid-column: 2; font-weight: 700; color: var(--muted); }
  .offer b { grid-column: 1; grid-row: 1; font-size: 12px; }
  .offer small { grid-column: 1; grid-row: 2; font-size: 11px; color: var(--muted); }
  .offer small[title]:not([title=""])::after { content: "  ·  " attr(title); font-family: var(--mono); }
  .offer:hover { background: var(--accent-soft); color: var(--ink); border: 1px solid var(--accent); }
  .offer:hover::before { color: var(--accent-ink); }
  .toggles { display: flex; flex-wrap: wrap; gap: 6px; }
  .toggles button { border-color: var(--line); font-weight: 400; }
  .toggles button:hover { background: var(--card); color: var(--accent-ink); border-color: var(--accent); }
  .toggles button.on { background: var(--ink); border-color: var(--ink); color: var(--bg); font-weight: 700; }
  .toggles .clear { display: inline-flex; padding: 5px; }
  .clear .box { display: grid; place-items: center; width: 18px; height: 18px; border: 2px solid var(--ink);
                border-radius: 5px; background: var(--ink); color: var(--bg); transition: background .2s; }
  .clear .box .ic { stroke-width: 2.4; transition: opacity .2s, transform .2s; }
  .clear:not(:disabled):hover .box { background: transparent; }
  .clear:not(:disabled):hover .box .ic { opacity: 0; transform: scale(.2) rotate(-30deg); }
  .clear:disabled { cursor: default; }
  .clear:disabled .box { background: transparent; border-color: var(--faint); }
  .clear:disabled .box .ic { opacity: 0; }
  .toggles .empty-note { align-self: center; font-size: 11px; color: var(--muted); }
  .acc { margin-top: 16px; border: 2px solid var(--line); border-radius: 12px; overflow: hidden; }
  .acc summary { display: flex; align-items: center; gap: 8px; padding: 10px 14px; font-size: 12px; font-weight: 700;
                 color: var(--muted); cursor: pointer; list-style: none; user-select: none; }
  .acc summary::-webkit-details-marker { display: none; }
  .acc summary::after { content: ""; margin-left: auto; width: 7px; height: 7px; border-right: 2px solid currentColor;
                        border-bottom: 2px solid currentColor; transform: rotate(45deg); transition: transform .2s; }
  .acc[open] summary::after { transform: rotate(-135deg); }
  .acc summary:hover { color: var(--accent-ink); background: var(--panel); }
  .acc-body { padding: 4px 14px 14px; animation: acc .2s ease-out; }
  @keyframes acc { from { opacity: 0; transform: translateY(-6px); } }
  .field.unset { border-style: dashed; }
  .field.unset .field-head b { font-weight: 400; color: var(--muted); }
  .divider { margin: 12px 0 2px; font-size: 12px; font-weight: 700; color: var(--muted); display: flex; align-items: center; gap: 10px; }
  .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }
  .switch { position: relative; flex: none; width: 42px; height: 24px; padding: 0; border-radius: 999px;
            border-color: var(--faint); background: var(--band); }
  .switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
                   background: var(--faint); transition: transform .2s, background .2s; }
  .switch:hover { background: var(--band); border-color: var(--accent); }
  .switch.on { background: var(--accent); border-color: var(--accent); }
  .switch.on::after { transform: translateX(18px); background: var(--on-accent); }
  .choices { display: grid; gap: 6px; }
  .choice { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 0 10px; padding: 8px 12px;
            text-align: left; border-color: var(--line); font-weight: 400; }
  .choice .radio { grid-row: span 2; width: 16px; height: 16px; border: 2px solid var(--faint); border-radius: 50%; }
  .choice b { font-size: 13px; }
  .choice small { grid-column: 2; font-size: 11px; color: var(--muted); }
  .choice:hover { background: var(--card); color: var(--ink); border-color: var(--accent); }
  .choice.on { border-color: var(--ink); }
  .choice.on .radio { border: 5px solid var(--accent); }
  .choices.folded .choice::after { content: "変更"; grid-column: 3; grid-row: 1 / span 2; font-size: 11px; font-weight: 700; color: var(--muted); }
  .choices.folded .choice { grid-template-columns: auto minmax(0, 1fr) auto; }
  .call { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; font-size: 11px; color: var(--muted); }
  .call code { font: 700 12px var(--mono); color: var(--ink); padding: 2px 8px; border-radius: 6px; background: var(--panel); }
  .steps { display: grid; gap: 6px; }
  .step { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 8px; border: 1px solid var(--line);
          border-radius: 10px; background: var(--panel); }
  .step .tokens { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  #editor .step input { display: none; flex-basis: 100%; }
  #editor .step.raw input { display: block; }
  .step .grip { cursor: grab; color: var(--faint); font-size: 16px; line-height: 1; padding: 2px; user-select: none; }
  .step .grip:hover { color: var(--ink); }
  .step.dragging { opacity: .35; }
  .step.drop-before { box-shadow: 0 -3px 0 var(--accent); }
  .step.drop-after { box-shadow: 0 3px 0 var(--accent); }
  button.quiet { border-color: transparent; background: none; color: var(--muted); padding: 2px 7px; }
  .more { border-style: dashed; border-color: var(--faint); color: var(--muted); }
  .steps + .more { margin-top: 8px; }
  .step em { min-width: 2em; font-style: normal; font-size: 11px; font-weight: 700; color: var(--muted); white-space: nowrap; }
  .step button:disabled { opacity: .3; cursor: default; }
  .tok { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border: 1px dashed var(--faint);
         border-radius: 8px; background: none; font-weight: 400; }
  .tok:hover { border: 1px solid var(--accent); background: var(--accent-soft); color: var(--ink); }
  .tok code { font: 700 12px var(--mono); }
  .tok small { font-size: 11px; color: var(--muted); }
  .field .preview { margin-top: 8px; }
  .field .preview:empty { display: none; }
  #editor .pickrow { display: flex; align-items: center; gap: 8px; }
  #editor .pickrow button { margin-left: auto; white-space: nowrap; }
  #editor .hint { font-size: 12px; color: var(--muted); margin-top: 10px; }
  #editor .buttons { display: flex; gap: 6px; margin-top: 16px; }
  #editor .buttons button { padding: 7px 16px; font-size: 13px; }
  #editor .buttons .primary { padding: 7px 28px; }
  #editor .buttons .primary.dirty::after { content: "  ●"; font-size: 9px; vertical-align: middle; }

  /* 入力補完 */
  #ac { position: fixed; z-index: 10; display: flex; flex-direction: column; overflow: hidden;
        background: var(--card); border: 1px solid var(--faint); border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, .25); }
  #ac[hidden] { display: none; }
  .ac-sig { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 7px 10px;
            border-bottom: 1px solid var(--line); background: var(--panel); font: 12px var(--mono); }
  .ac-sig b { font-weight: 700; }
  .ac-sig span { padding: 0 7px; border: 1px dashed var(--faint); border-radius: 5px; color: var(--muted); }
  .ac-sig span.on { border: 1px solid var(--accent); background: var(--accent-soft); color: var(--ink); font-weight: 600; }
  .ac-sig em { margin-left: auto; font: italic 11px -apple-system, sans-serif; color: var(--muted); }
  .ac-list { overflow-y: auto; padding: 4px; }
  .ac-row { display: grid; grid-template-columns: 24px auto minmax(0, 1fr); gap: 8px; align-items: baseline;
            padding: 4px 8px; border-radius: 6px; cursor: pointer; }
  .ac-row:hover { background: color-mix(in srgb, var(--accent-soft) 45%, transparent); }
  .ac-row.on { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); }
  .ac-row .mark { text-align: center; font-size: 14px; line-height: 1; }
  .ac-row code { font: 600 12px var(--mono); white-space: nowrap; }
  .ac-row code small { font-weight: 400; color: var(--faint); margin-left: 7px; }
  .ac-row i { font-size: 11px; color: var(--muted); text-align: right; overflow: hidden;
              text-overflow: ellipsis; white-space: nowrap; }
  .ac-head:empty { display: none; }
  .ac-head { padding: 8px; border-bottom: 1px solid var(--line); background: var(--panel); }
  .ac-search { width: 100%; font: 13px var(--sans); padding: 7px 10px; border: 2px solid var(--ink); border-radius: 8px;
               background: var(--card); color: var(--ink); outline: none; }
  .ac-body { display: flex; flex-direction: column; min-height: 0; }
  .ac-foot { padding: 4px 10px; border-top: 1px solid var(--line); font-size: 10px; color: var(--faint); }

  /* キーボード図 (keymap-drawer の SVG を上書き) */
  #map svg.keymap { fill: var(--ink); font-family: var(--mono); }
  #map text.label { display: none; }
  #map g.key { filter: drop-shadow(0 2px 0 var(--lip)); }
  #map g.key rect.key { fill: var(--key); stroke: var(--key-line); transition: fill .12s, stroke .12s; }
  #map g.key.b-mod rect.key { fill: var(--c-mod); }
  #map g.key.b-layer rect.key { fill: var(--c-layer); }
  #map g.key.b-mouse rect.key { fill: var(--c-mouse); }
  #map g.key.b-macro rect.key { fill: var(--c-macro); }
  #map g.key.b-system rect.key { fill: var(--c-system); }
  #map g.key.b-trans, #map g.key.b-none { filter: none; }
  #map g.key.b-trans rect.key, #map g.key.b-none rect.key { fill: transparent; stroke-dasharray: 3 3; }
  #map g.key.b-none text { fill: var(--faint); }
  #map g.key rect.key.held { fill: var(--c-held); stroke: var(--accent); stroke-dasharray: none; }
  #map text.trans { fill: var(--faint); }
  /* 特殊キーの記号 (⇧ ⌘ ⌫ など) は大きく見せる */
  #map text.key.tap.sym { font-size: 22px; }
  #map text.key.hold.sym, #map text.combo.sym { font-size: 15px; }
  #map text.hold, #map text.shifted { fill: var(--muted); }
  #map a text { cursor: pointer; }
  #map a:hover text { fill: var(--accent); }
  #map rect.combo { fill: var(--accent-soft); stroke: var(--accent); stroke-width: 1; }
  #map text.combo { fill: var(--ink); }
  #map path.combo { stroke: var(--accent); opacity: .55; }
  #map g.key, #map g.combo { transition: opacity .12s; }
  #map.editable g.key, #map g.combo { cursor: pointer; }
  /* ホバー: どのキーも反応する */
  #map g.key:hover rect.key, #map g.combo:hover rect.combo { stroke: var(--accent); stroke-width: 2.5; }
  #map g.key.hot rect.key { stroke: var(--ink); stroke-width: 2.5; stroke-dasharray: none; }
  /* コンボの相手キー */
  #map g.key.hl rect.key { fill: var(--accent-soft); stroke: var(--accent); stroke-width: 2; stroke-dasharray: none; }
  #map g.combo.hl rect.combo { fill: var(--sel); stroke: var(--accent); stroke-width: 2; }
  #map g.combo.hl text { fill: var(--ink); }
  #map g.combo.hl path.combo { opacity: 1; stroke-width: 2; }
  #map.dim g.key:not(.hl), #map.dim g.combo:not(.hl) { opacity: .35; }
  /* 編集中の対象 */
  #map g.key.sel rect.key { fill: var(--sel); stroke: var(--accent); stroke-width: 3; stroke-dasharray: none; }
  #map g.key.sel text { fill: var(--ink); }
  #map g.combo.sel rect.combo { fill: var(--sel); stroke: var(--ink); stroke-width: 2; }
  #map g.combo.sel text { fill: var(--ink); }
  /* キー複数選択モード: キーだけを選べる */
  #map.picking g.combo { pointer-events: none; opacity: .25; }

  @media (max-width: 1000px) {
    .app { height: auto; }
    main { grid-template-columns: 1fr !important; gap: 16px; }
    #split { display: none; }
    #rail { width: 140px; }
    aside { max-height: 80vh; }
  }
  @media (max-width: 640px) {
    header { padding: 8px 12px; gap: 8px; }
    .brand { font-size: 0; gap: 0; }
    .brand b { font-size: 16px; }
    .brand small, #status { display: none; }
    #theme { margin-left: auto; }
    main { padding: 10px; }
    .stage { padding: 12px; }
    .stage-head { flex-wrap: wrap; gap: 8px; }
    #layer-button { font-size: 17px; padding: 4px 10px 4px 6px; gap: 8px; }
    #layer-menu { width: calc(100vw - 44px); grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); }
    #pickbar { order: 3; margin-left: 0; width: 100%; flex-wrap: wrap; padding: 6px 10px; }
    #map { min-height: 0; padding: 4px 0; }
    #map svg { height: auto; }
    #info { height: auto; min-height: 56px; }
    aside { max-height: none; }
    #editor input, #editor textarea, .ac-search { font-size: 16px; }   /* iOS が拡大しない大きさ */
    .dialog { padding: 18px; }
  }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand"><b>__NAME__</b>KEYMAP <small>__KEYMAP__</small></div>
    <div id="status">読み込み中…</div>
    <div class="seg" id="theme" title="テーマ"><button data-set="light">ライト</button><button data-set="dark">ダーク</button></div>
  </header>
  <main>
    <section class="stage">
      <div class="stage-head">
        <button id="rail-toggle" class="icon" title="レイヤー一覧を開く / 閉じる"></button>
        <div class="picker"><button id="layer-button" title="レイヤーを選ぶ"></button><div id="layer-menu" hidden></div></div>
        <div id="pickbar" hidden><b>キー複数選択モード</b><span id="pick-count"></span>
          <button id="pick-done" class="primary">選択を終了</button></div>
        <button id="combo-open" hidden>コンボ設定</button>
      </div>
      <div class="stage-body">
        <nav id="rail" hidden></nav>
        <div class="stage-main">
          <div id="map"></div>
          <div id="info"></div>
          <div id="error" class="alert"></div>
        </div>
      </div>
    </section>
    <div id="split" title="ドラッグで幅を変える (ダブルクリックで元に戻す)"></div>
    <aside>
      <div id="editor" hidden></div>
      <div id="browser">
        <div id="tabs"></div>
        <ul id="list"></ul>
      </div>
    </aside>
  </main>
</div>
<script>
const TITLES = {keymap: 'レイヤー', combos: 'コンボ', macros: 'マクロ', behaviors: 'Behavior',
                conditional_layers: '条件付きレイヤー'};
const KINDS = {key: '文字・記号', mod: '修飾キー', layer: 'レイヤー切替', mouse: 'マウス',
               macro: 'マクロ・特殊', system: 'システム', trans: '透過 (下のレイヤーのキー)', none: '無効'};
// 「追加」で最初に入れておく内容: [種類の表示名, ラベルを付けるか, プロパティ]
const TEMPLATES = {
  keymap: [['レイヤー', false, []]],
  combos: [['コンボ', false, [['bindings', '<&kp A>'], ['key-positions', '<>'], ['layers', '<0>'],
                              ['require-prior-idle-ms', '<150>']]]],
  conditional_layers: [['条件付きレイヤー', false, [['if-layers', '<1 2>'], ['then-layer', '<3>']]]],
  macros: [
    ['マクロ (引数なし)', true, [['compatible', '"zmk,behavior-macro"'], ['#binding-cells', '<0>'],
      ['bindings', '<&macro_tap &kp A &kp B>']]],
    ['マクロ (引数 1 つ)', true, [['compatible', '"zmk,behavior-macro-one-param"'], ['#binding-cells', '<1>'],
      ['bindings', '<&macro_param_1to1 &kp MACRO_PLACEHOLDER>']]],
    ['マクロ (引数 2 つ)', true, [['compatible', '"zmk,behavior-macro-two-param"'], ['#binding-cells', '<2>'],
      ['bindings', '<&macro_param_1to1 &kp MACRO_PLACEHOLDER>,\n<&macro_param_2to1 &kp MACRO_PLACEHOLDER>']]],
  ],
  behaviors: [
    ['Hold-Tap', true, [['compatible', '"zmk,behavior-hold-tap"'], ['#binding-cells', '<2>'],
      ['flavor', '"balanced"'], ['tapping-term-ms', '<200>'], ['quick-tap-ms', '<0>'],
      ['bindings', '<&kp>, <&kp>']]],
    ['Tap-Dance', true, [['compatible', '"zmk,behavior-tap-dance"'], ['#binding-cells', '<0>'],
      ['tapping-term-ms', '<200>'], ['bindings', '<&kp A>, <&kp B>']]],
    ['Mod-Morph', true, [['compatible', '"zmk,behavior-mod-morph"'], ['#binding-cells', '<0>'],
      ['bindings', '<&kp A>, <&kp B>'], ['mods', '<(MOD_LSFT|MOD_RSFT)>']]],
    ['Sticky Key', true, [['compatible', '"zmk,behavior-sticky-key"'], ['#binding-cells', '<1>'],
      ['bindings', '<&kp>'], ['release-after-ms', '<1000>'], ['quick-release', '']]],
    ['Sensor Rotate (エンコーダー)', true, [['compatible', '"zmk,behavior-sensor-rotate"'],
      ['#sensor-binding-cells', '<0>'], ['bindings', '<&kp UP>, <&kp DOWN>']]],
  ],
};

const $ = id => document.getElementById(id);
const map = $('map'), editor = $('editor'), browser = $('browser'), list = $('list');
const statusEl = $('status'), errorEl = $('error'), info = $('info');
let version = null;
let boot = null;           // サーバーの起動 ID。変わったらツールが更新されたので読み込み直す
let state = {combos: [], layers: [], base: []};
let edit = null;           // 編集中の対象 (キー or ノード)
let activeLayer = 0;
let activeTab = 'combos';

const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const layerGroups = () => [...map.querySelectorAll('g[class^="layer-"]')];
const layerOf = node => node.closest('g[class^="layer-"]');
const numberIn = (node, prefix) => +node.getAttribute('class').match(new RegExp(prefix + '-(\\d+)'))[1];
const fit = area => { area.rows = Math.min(12, area.value.split('\n').length); };
const comboRows = () => activeTab === 'combos' ? list.children : [];

function keyChips(positions, output) {
  const box = el('span', {className: 'keys'});
  const caps = positions.map(baseCap);
  box.append(caps.length > 1
    ? el('span', {className: 'chord', title: '同時に押す'}, ...joinWith(caps, () => el('span', {className: 'plus', textContent: '+'})))
    : caps[0] || '');
  if (output !== undefined) box.append(el('span', {className: 'arrow'}, icon('gives', 'を同時に押すと')), output);
  return box;
}

// バインディングの種類 (色分け用)
function kindOf(binding) {
  const [head, ...args] = binding.split(' ');
  const name = head.slice(1);
  if (name === 'trans' || name === 'none') return name;
  for (const section of ['macros', 'behaviors']) {
    const node = state.sections[section].find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const inner = props.bindings || '';
    if (/&(mkp|mmv|msc)\b/.test(inner)) return 'mouse';
    if (section === 'macros') return 'macro';
    if (/&(mo|lt|to|tog|sl)\b/.test(inner.split(',')[0])) return 'layer';
    return (props.compatible || '').includes('hold-tap') ? 'mod' : 'macro';
  }
  if (['mo', 'lt', 'to', 'tog', 'sl'].includes(name)) return 'layer';
  if (['mt', 'sk'].includes(name)) return 'mod';
  if (['mkp', 'mmv', 'msc'].includes(name)) return 'mouse';
  if (['bt', 'out', 'bootloader', 'sys_reset', 'soft_off', 'studio_unlock', 'ext_power'].includes(name)) return 'system';
  if (name !== 'kp') return 'macro';
  const modifier = /^[LR](SHIFT|SHFT|CTRL|ALT|GUI|WIN|CMD|META)$|^(LEFT|RIGHT)_(SHIFT|CONTROL|ALT|GUI|WIN|COMMAND|META)$/;
  return modifier.test(args[0]) ? 'mod' : 'key';
}

// ---- 入力補完: 候補の一覧 ----

// 記号だけで表示されるキー (図で大きく見せる)
const SYMBOLS = /^[⇧⌃⌥⌘⌫⌦⏎␣⇥⎋⇪←→↑↓↖↘⇞⇟⏮⏭⏯🔇🔊🔉🔆🔅]+$/u;

// キーコード: [名前 (別名を空白区切り), 記号, 説明]。先頭の名前が既定で入力される
const KEY_GROUPS = {
  mod: [
    ['LSHFT LEFT_SHIFT LSHIFT', '⇧', '左 Shift'],
    ['LCTRL LEFT_CONTROL', '⌃', '左 Control'],
    ['LALT LEFT_ALT', '⌥', '左 Alt / Option'],
    ['LGUI LEFT_GUI LCMD LEFT_COMMAND LWIN LEFT_WIN LMETA LEFT_META', '⌘', '左 GUI (Command / Windows)'],
    ['RSHFT RIGHT_SHIFT RSHIFT', '⇧', '右 Shift'],
    ['RCTRL RIGHT_CONTROL', '⌃', '右 Control'],
    ['RALT RIGHT_ALT', '⌥', '右 Alt / Option (AltGr)'],
    ['RGUI RIGHT_GUI RCMD RIGHT_COMMAND RWIN RIGHT_WIN RMETA RIGHT_META', '⌘', '右 GUI (Command / Windows)'],
  ],
  fn: [
    ['LS(', '⇧', 'Shift を押しながら… 例: LS(TAB)'],
    ['LC(', '⌃', 'Control を押しながら… 例: LC(A)'],
    ['LA(', '⌥', 'Alt / Option を押しながら…'],
    ['LG(', '⌘', 'GUI (Command) を押しながら… 例: LG(V)'],
    ['RS(', '⇧', '右 Shift を押しながら…'],
    ['RC(', '⌃', '右 Control を押しながら…'],
    ['RA(', '⌥', '右 Alt (AltGr) を押しながら…'],
    ['RG(', '⌘', '右 GUI を押しながら…'],
  ],
  edit: [
    ['BSPC BACKSPACE', '⌫', 'Backspace 後退 (前の文字を消す)'],
    ['DEL DELETE', '⌦', 'Delete 削除 (後ろの文字を消す)'],
    ['RET ENTER RETURN', '⏎', 'Enter / Return 改行'],
    ['SPACE', '␣', 'Space 空白 スペース'],
    ['TAB', '⇥', 'Tab タブ'],
    ['ESC ESCAPE', '⎋', 'Escape エスケープ'],
    ['CAPS CAPSLOCK CLCK', '⇪', 'Caps Lock'],
    ['INS INSERT', '', 'Insert 挿入'],
  ],
  nav: [
    ['LEFT LEFT_ARROW', '←', '左矢印 カーソル左'],
    ['DOWN DOWN_ARROW', '↓', '下矢印 カーソル下'],
    ['UP UP_ARROW', '↑', '上矢印 カーソル上'],
    ['RIGHT RIGHT_ARROW', '→', '右矢印 カーソル右'],
    ['HOME', '↖', 'Home 行頭'],
    ['END', '↘', 'End 行末'],
    ['PG_UP PAGE_UP', '⇞', 'Page Up 前のページ'],
    ['PG_DN PAGE_DOWN', '⇟', 'Page Down 次のページ'],
  ],
  jp: [
    ['LANG1 LANGUAGE_1 LANG_HANGEUL', 'かな', 'かな (macOS の日本語入力オン)'],
    ['LANG2 LANGUAGE_2 LANG_HANJA', '英数', '英数 (macOS の日本語入力オフ)'],
    ['LANG5 LANGUAGE_5 LANG_ZENKAKUHANKAKU', '', '全角/半角'],
    ['LANG3 LANGUAGE_3 LANG_KATAKANA', '', 'カタカナ'],
    ['LANG4 LANGUAGE_4 LANG_HIRAGANA', '', 'ひらがな'],
    ['INT_HENKAN INT4 INTERNATIONAL_4', '', '変換 (JIS)'],
    ['INT_MUHENKAN INT5 INTERNATIONAL_5', '', '無変換 (JIS)'],
    ['INT_KANA INT2 INT_KATAKANAHIRAGANA INTERNATIONAL_2', '', 'カタカナ ひらがな (JIS)'],
    ['INT_YEN INT3 INTERNATIONAL_3', '¥', '円記号 ¥ と | (JIS)'],
    ['INT_RO INT1 INTERNATIONAL_1', '', 'ろ \\ と _ (JIS)'],
    ['GLOBE C_AC_NEXT_KEYBOARD_LAYOUT_SELECT', '🌐', '地球儀キー (fn) 入力ソース切替'],
  ],
  symbol: [
    ['MINUS', '-', 'マイナス ハイフン'], ['UNDER UNDERSCORE', '_', 'アンダースコア 下線'],
    ['EQUAL', '=', 'イコール 等号'], ['PLUS', '+', 'プラス'],
    ['SEMI SEMICOLON', ';', 'セミコロン'], ['COLON', ':', 'コロン'],
    ['SQT SINGLE_QUOTE APOS APOSTROPHE', "'", 'シングルクォート アポストロフィ'],
    ['DQT DOUBLE_QUOTES', '"', 'ダブルクォート 二重引用符'],
    ['COMMA', ',', 'カンマ'], ['DOT PERIOD', '.', 'ピリオド ドット'],
    ['FSLH SLASH', '/', 'スラッシュ'], ['QMARK QUESTION', '?', 'クエスチョン 疑問符'],
    ['BSLH BACKSLASH', '\\', 'バックスラッシュ'], ['PIPE', '|', 'パイプ 縦線'],
    ['GRAVE', '`', 'バッククォート グレイヴ'], ['TILDE', '~', 'チルダ'],
    ['EXCL EXCLAMATION', '!', 'エクスクラメーション 感嘆符'], ['AT AT_SIGN', '@', 'アットマーク'],
    ['HASH POUND', '#', 'ハッシュ シャープ'], ['DLLR DOLLAR', '$', 'ドル'],
    ['PRCNT PERCENT', '%', 'パーセント'], ['CARET', '^', 'キャレット ハット'],
    ['AMPS AMPERSAND', '&', 'アンパサンド アンド'], ['STAR ASTERISK ASTRK', '*', 'アスタリスク 星'],
    ['LPAR LEFT_PARENTHESIS', '(', '左丸括弧 かっこ'], ['RPAR RIGHT_PARENTHESIS', ')', '右丸括弧 かっこ'],
    ['LBKT LEFT_BRACKET', '[', '左角括弧 ブラケット'], ['RBKT RIGHT_BRACKET', ']', '右角括弧 ブラケット'],
    ['LBRC LEFT_BRACE', '{', '左波括弧 ブレース'], ['RBRC RIGHT_BRACE', '}', '右波括弧 ブレース'],
    ['LT LESS_THAN', '<', '小なり 山括弧'], ['GT GREATER_THAN', '>', '大なり 山括弧'],
    ['NUHS NON_US_HASH', '', '# と ~ (ISO 配列)'], ['NUBS NON_US_BACKSLASH NON_US_BSLH', '', '\\ と | (ISO 配列)'],
  ],
  media: [
    ['C_VOL_UP C_VOLUME_UP', '🔊', '音量を上げる volume'],
    ['C_VOL_DN C_VOLUME_DOWN', '🔉', '音量を下げる volume'],
    ['C_MUTE', '🔇', 'ミュート 消音'],
    ['C_PP C_PLAY_PAUSE', '⏯', '再生 / 一時停止 play'],
    ['C_NEXT', '⏭', '次の曲'], ['C_PREV C_PREVIOUS', '⏮', '前の曲'],
    ['C_STOP', '⏹', '停止'], ['C_FF C_FAST_FORWARD', '⏩', '早送り'], ['C_RW C_REWIND', '⏪', '巻き戻し'],
    ['C_EJECT', '⏏', '取り出し'],
    ['C_BRI_UP C_BRIGHTNESS_INC C_BRI_INC', '🔆', '画面を明るく brightness'],
    ['C_BRI_DN C_BRIGHTNESS_DEC C_BRI_DEC', '🔅', '画面を暗く brightness'],
    ['C_AL_LOCK C_AL_SCREENSAVER C_AL_COFFEE', '🔒', '画面ロック lock'],
    ['C_SLEEP', '', 'スリープ sleep'], ['C_PWR C_POWER', '', '電源 power'],
    ['C_AC_DESKTOP_SHOW_ALL_WINDOWS', '', 'すべてのウィンドウを表示 (Mission Control)'],
    ['C_AC_DESKTOP_SHOW_ALL_APPLICATIONS', '', 'すべてのアプリを表示 (Launchpad)'],
    ['C_VOICE_COMMAND', '', '音声コマンド (Siri / 音声入力)'],
    ['C_AC_SEARCH', '', '検索 (Spotlight)'], ['C_AC_HOME', '', 'ホーム'],
    ['C_AC_BACK', '', '戻る (ブラウザ)'], ['C_AC_FORWARD', '', '進む (ブラウザ)'], ['C_AC_REFRESH', '', '再読み込み'],
    ['C_AC_COPY', '', 'コピー'], ['C_AC_CUT', '', '切り取り'], ['C_AC_PASTE', '', '貼り付け ペースト'],
    ['C_AC_UNDO', '', '元に戻す'], ['C_AC_REDO', '', 'やり直す'],
    ['C_AC_ZOOM_IN', '', '拡大'], ['C_AC_ZOOM_OUT', '', '縮小'],
    ['C_AL_CALC C_AL_CALCULATOR', '', '電卓'],
  ],
  system: [
    ['PSCRN PRINTSCREEN', '', 'Print Screen 画面キャプチャ'], ['SLCK SCROLLLOCK', '', 'Scroll Lock'],
    ['PAUSE_BREAK', '', 'Pause / Break'],
    ['K_APP K_APPLICATION K_CMENU K_CONTEXT_MENU', '', 'アプリケーションキー (右クリックメニュー)'],
    ['K_PWR K_POWER', '', '電源'], ['K_SLEEP', '', 'スリープ'], ['K_LOCK K_SCREENSAVER K_COFFEE', '', '画面ロック'],
    ['K_CUT', '', '切り取り'], ['K_COPY', '', 'コピー'], ['K_PASTE', '', '貼り付け'],
    ['K_UNDO', '', '元に戻す'], ['K_REDO K_AGAIN', '', 'やり直す'], ['K_FIND', '', '検索'], ['K_HELP', '', 'ヘルプ'],
    ['K_MUTE', '', 'ミュート (キーボードページ)'], ['K_VOL_UP K_VOLUME_UP', '', '音量を上げる (キーボードページ)'],
    ['K_VOL_DN K_VOLUME_DOWN', '', '音量を下げる (キーボードページ)'],
  ],
  keypad: [
    ['KP_PLUS', '+', 'テンキー +'], ['KP_MINUS KP_SUBTRACT', '-', 'テンキー -'],
    ['KP_MULTIPLY KP_ASTERISK', '*', 'テンキー *'], ['KP_DIVIDE KP_SLASH', '/', 'テンキー /'],
    ['KP_ENTER', '⏎', 'テンキー Enter'], ['KP_DOT', '.', 'テンキー .'], ['KP_EQUAL', '=', 'テンキー ='],
    ['KP_COMMA', ',', 'テンキー ,'], ['KP_NUM KP_NUMLOCK KP_NLCK', '', 'Num Lock'],
    ['KP_LPAR KP_LEFT_PARENTHESIS', '(', 'テンキー ('], ['KP_RPAR KP_RIGHT_PARENTHESIS', ')', 'テンキー )'],
  ],
};
const KEY_ROWS = [];
(() => {
  const add = (group, names, mark, desc, ch) =>
    KEY_ROWS.push({group, names: names.split(' '), mark, desc, ch: ch ?? (group === 'symbol' ? mark : '')});
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') add('letter', c, '', `${c.toLowerCase()} と ${c}`);
  [...')!@#$%^&*('].forEach((shifted, n) => add('number', `N${n} NUMBER_${n}`, '', `${n} と ${shifted} (数字キー)`, String(n)));
  for (const group of ['mod', 'edit', 'nav', 'jp', 'symbol', 'fn']) for (const row of KEY_GROUPS[group]) add(group, ...row);
  for (let n = 1; n <= 24; n++) add('function', `F${n}`, '', `ファンクションキー F${n}`);
  for (const group of ['media', 'system', 'keypad']) for (const row of KEY_GROUPS[group]) add(group, ...row);
  for (let n = 0; n <= 9; n++) add('keypad', `KP_N${n} KP_NUMBER_${n}`, '', `テンキー ${n}`);
})();

// 標準の behavior: [名前, 説明, 引数の種類]
const BEHAVIORS = {
  kp: ['Key Press', 'キーを押す', ['keycode']],
  mt: ['Mod-Tap', '長押しで修飾キー / 単押しでキー', ['mod', 'keycode']],
  lt: ['Layer-Tap', '長押しでレイヤー / 単押しでキー', ['layer', 'keycode']],
  mo: ['Momentary Layer', '押している間だけレイヤーを有効に', ['layer']],
  to: ['To Layer', 'レイヤーへ切り替える', ['layer']],
  tog: ['Toggle Layer', 'レイヤーのオン / オフを切り替える', ['layer']],
  sl: ['Sticky Layer', '次の 1 キーだけレイヤーを有効に', ['layer']],
  sk: ['Sticky Key', '次の 1 キーだけ修飾キーを効かせる', ['mod']],
  kt: ['Key Toggle', 'キーを押しっぱなし / 離すを切り替える', ['keycode']],
  trans: ['Transparent', '透過 (下のレイヤーのキーを使う)', []],
  none: ['None', '何もしない', []],
  caps_word: ['Caps Word', '次の単語だけ大文字で入力', []],
  key_repeat: ['Key Repeat', '直前のキーをもう一度', []],
  gresc: ['Grave Escape', 'Esc。Shift / GUI と一緒なら `', []],
  mkp: ['Mouse Button', 'マウスボタンを押す', ['mkp']],
  mmv: ['Mouse Move', 'カーソルを動かす', ['mmv']],
  msc: ['Mouse Scroll', 'スクロールする', ['msc']],
  bt: ['Bluetooth', 'Bluetooth の接続先を操作する', ['bt', 'profile']],
  out: ['Output Selection', '出力先 (USB / Bluetooth) を切り替える', ['out']],
  bootloader: ['Bootloader', 'ファームウェア書き込みモードに入る', []],
  sys_reset: ['Reset', 'キーボードを再起動する', []],
  soft_off: ['Soft Off', '電源を切る (ソフトオフ)', []],
  studio_unlock: ['Studio Unlock', 'ZMK Studio のロックを解除する', []],
  ext_power: ['External Power', '外部電源 (LED など) を切り替える', ['ep']],
  rgb_ug: ['RGB Underglow', 'RGB ライトを操作する', ['rgb']],
  bl: ['Backlight', 'バックライトを操作する', ['bl']],
  inc_dec_kp: ['Sensor Rotate Key Press', 'エンコーダー: 時計回り / 反時計回りのキー', ['keycode', 'keycode']],
};
const MACRO_CONTROLS = {
  macro_tap: ['これ以降のバインディングをタップする (押して離す)', []],
  macro_press: ['これ以降のバインディングを押したままにする', []],
  macro_release: ['これ以降のバインディングを離す', []],
  macro_pause_for_release: ['マクロのキーを離すまでここで待つ', []],
  macro_wait_time: ['バインディング間の待ち時間を変える', ['ms']],
  macro_tap_time: ['タップで押している時間を変える', ['ms']],
  macro_param_1to1: ['マクロの第 1 引数を、次のバインディングの第 1 引数に渡す', []],
  macro_param_1to2: ['マクロの第 1 引数を、次のバインディングの第 2 引数に渡す', []],
  macro_param_2to1: ['マクロの第 2 引数を、次のバインディングの第 1 引数に渡す', []],
  macro_param_2to2: ['マクロの第 2 引数を、次のバインディングの第 2 引数に渡す', []],
};
// マクロの制御用バインディングの、ひとことでの意味
const MACRO_SHORT = {
  macro_tap: 'ここからタップ (押して離す)', macro_press: 'ここから押したままにする', macro_release: 'ここから離す',
  macro_pause_for_release: 'キーを離すまで待つ', macro_wait_time: '次までの間隔 (ms)', macro_tap_time: '押している長さ (ms)',
  macro_param_1to1: '引数1 → 次の動作の第1引数', macro_param_1to2: '引数1 → 次の動作の第2引数',
  macro_param_2to1: '引数2 → 次の動作の第1引数', macro_param_2to2: '引数2 → 次の動作の第2引数',
};
const PARAM_LABEL = {keycode: 'キーコード', mod: '修飾キー', layer: 'レイヤー', mkp: 'マウスボタン', mmv: '移動方向',
  msc: 'スクロール方向', bt: 'BT コマンド', profile: 'プロファイル番号', out: '出力先', ep: '電源コマンド',
  rgb: 'RGB コマンド', bl: 'バックライトコマンド', ms: 'ミリ秒', any: '引数'};
const enumRows = list => list.map(([names, desc, mark = '']) => ({names: names.split(' '), desc, mark}));
const ENUMS = {
  mkp: enumRows([['MB1 LCLK', '左クリック'], ['MB2 RCLK', '右クリック'], ['MB3 MCLK', '中クリック (ホイール)'],
             ['MB4', '戻るボタン'], ['MB5', '進むボタン']]),
  mmv: enumRows([['MOVE_UP', '上へ', '↑'], ['MOVE_DOWN', '下へ', '↓'], ['MOVE_LEFT', '左へ', '←'], ['MOVE_RIGHT', '右へ', '→']]),
  msc: enumRows([['SCRL_UP', '上スクロール', '↑'], ['SCRL_DOWN', '下スクロール', '↓'],
             ['SCRL_LEFT', '左スクロール', '←'], ['SCRL_RIGHT', '右スクロール', '→']]),
  bt: enumRows([['BT_SEL', 'プロファイルを選ぶ (続けて番号 0-4)'], ['BT_CLR', '今のプロファイルのペアリングを消す'],
            ['BT_CLR_ALL', '全プロファイルのペアリングを消す'], ['BT_NXT', '次のプロファイルへ'],
            ['BT_PRV', '前のプロファイルへ'], ['BT_DISC', 'プロファイルを切断する (続けて番号 0-4)']]),
  profile: enumRows([0, 1, 2, 3, 4].map(n => [String(n), `プロファイル ${n}`])),
  out: enumRows([['OUT_TOG', 'USB と Bluetooth を切り替える'], ['OUT_USB', 'USB に出力'], ['OUT_BLE', 'Bluetooth に出力']]),
  ep: enumRows([['EP_TOG', '外部電源を切り替える'], ['EP_ON', '外部電源オン'], ['EP_OFF', '外部電源オフ']]),
  rgb: enumRows([['RGB_TOG', 'オン / オフ'], ['RGB_ON', 'オン'], ['RGB_OFF', 'オフ'], ['RGB_HUI', '色相 +'], ['RGB_HUD', '色相 -'],
             ['RGB_SAI', '彩度 +'], ['RGB_SAD', '彩度 -'], ['RGB_BRI', '明るさ +'], ['RGB_BRD', '明るさ -'],
             ['RGB_SPI', '速さ +'], ['RGB_SPD', '速さ -'], ['RGB_EFF', '次のエフェクト'], ['RGB_EFR', '前のエフェクト']]),
  bl: enumRows([['BL_TOG', 'オン / オフ'], ['BL_ON', 'オン'], ['BL_OFF', 'オフ'], ['BL_INC', '明るく'], ['BL_DEC', '暗く'],
            ['BL_CYCLE', '明るさを順に切り替える']]),
  mods: enumRows([['MOD_LSFT', '左 Shift', '⇧'], ['MOD_RSFT', '右 Shift', '⇧'], ['MOD_LCTL', '左 Control', '⌃'],
              ['MOD_RCTL', '右 Control', '⌃'], ['MOD_LALT', '左 Alt', '⌥'], ['MOD_RALT', '右 Alt', '⌥'],
              ['MOD_LGUI', '左 GUI', '⌘'], ['MOD_RGUI', '右 GUI', '⌘']]),
  flavor: enumRows([['"balanced"', '他のキーを押して離したら長押し扱い (おすすめ)'],
                ['"hold-preferred"', '他のキーを押した時点で長押し扱い'],
                ['"tap-preferred"', '時間が過ぎるまでは単押し扱い'],
                ['"tap-unless-interrupted"', '時間内に他のキーを押したときだけ長押し扱い']]),
  cells: enumRows([['<0>', '引数なし (&name)'], ['<1>', '引数 1 つ (&name A)'], ['<2>', '引数 2 つ (&name A B)']]),
};
const COMPATIBLES = {
  macros: enumRows([['"zmk,behavior-macro"', 'マクロ (引数なし)'], ['"zmk,behavior-macro-one-param"', 'マクロ (引数 1 つ)'],
                ['"zmk,behavior-macro-two-param"', 'マクロ (引数 2 つ)']]),
  behaviors: enumRows([['"zmk,behavior-hold-tap"', 'Hold-Tap: 長押しと単押しで別の動作'],
                   ['"zmk,behavior-tap-dance"', 'Tap-Dance: 連打の回数で別の動作'],
                   ['"zmk,behavior-mod-morph"', 'Mod-Morph: 修飾キーを押しているとき別の動作'],
                   ['"zmk,behavior-sticky-key"', 'Sticky Key: 次の 1 キーだけ効く'],
                   ['"zmk,behavior-sensor-rotate"', 'Sensor Rotate: エンコーダーの回転'],
                   ['"zmk,behavior-sensor-rotate-var"', 'Sensor Rotate (引数でキーを指定)'],
                   ['"zmk,behavior-caps-word"', 'Caps Word の設定違い'],
                   ['"zmk,behavior-key-repeat"', 'Key Repeat の設定違い']]),
};

// プロパティ: [名前, 選んだときに入れる値, 説明]
const NODE_PROPS = [
  ['compatible', '', '種類'], ['#binding-cells', '<0>', '呼び出すときの引数の数'],
  ['bindings', '<&kp A>', '実行する動作'], ['display-name', '"Name"', 'ZMK Studio に出す名前'],
];
const PROPS = {
  combos: [
    ['bindings', '<&kp A>', '同時押ししたときの動作'],
    ['key-positions', '<>', '同時押しするキーの位置 (「キーを選ぶ」で図から選べます)'],
    ['layers', '<0>', '有効にするレイヤー (無ければ全レイヤー)'],
    ['timeout-ms', '<50>', '同時押しとみなす時間 (既定 50ms)'],
    ['require-prior-idle-ms', '<150>', '直前の打鍵からこの時間内は発動しない (誤爆防止)'],
    ['slow-release', '', '全部のキーを離すまで押したままにする (フラグ)'],
  ],
  keymap: [
    ['display-name', '"Name"', 'ZMK Studio や画面に出すレイヤー名'],
    ['sensor-bindings', '<&inc_dec_kp C_VOL_UP C_VOL_DN>', 'エンコーダーを回したときの動作'],
  ],
  conditional_layers: [
    ['if-layers', '<1 2>', 'これらのレイヤーが全部有効なとき'],
    ['then-layer', '<3>', 'このレイヤーも有効にする'],
  ],
  macro: [
    ...NODE_PROPS,
    ['wait-ms', '<15>', 'バインディング間の待ち時間 (既定 15ms)'],
    ['tap-ms', '<30>', 'タップで押している時間 (既定 30ms)'],
  ],
  'hold-tap': [
    ...NODE_PROPS,
    ['flavor', '"balanced"', '長押し / 単押しの判定方法'],
    ['tapping-term-ms', '<200>', 'これ以上押し続けると長押し'],
    ['quick-tap-ms', '<175>', '単押し直後の再押しは長押しにしない (連打用)'],
    ['require-prior-idle-ms', '<150>', '直前の打鍵からこの時間内は必ず単押し (誤爆防止)'],
    ['hold-trigger-key-positions', '<>', 'ここに挙げた位置のキーを押したときだけ長押しにする'],
    ['hold-trigger-on-release', '', 'hold-trigger の判定をキーを離した時点にする (フラグ)'],
    ['hold-while-undecided', '', '判定が決まる前から長押し側を押しておく (フラグ)'],
    ['hold-while-undecided-linger', '', '単押しに決まっても長押し側をすぐ離さない (フラグ)'],
    ['retro-tap', '', '長押ししたまま何も押さずに離したら単押しを送る (フラグ)'],
  ],
  'tap-dance': [...NODE_PROPS, ['tapping-term-ms', '<200>', '次のタップを待つ時間 (既定 200ms)']],
  'mod-morph': [
    ...NODE_PROPS,
    ['mods', '<(MOD_LSFT|MOD_RSFT)>', 'この修飾キーを押していると 2 つ目の動作になる'],
    ['keep-mods', '<(MOD_LSFT)>', '2 つ目の動作に渡したままにする修飾キー'],
  ],
  'sticky-key': [
    ...NODE_PROPS,
    ['release-after-ms', '<1000>', '何も押さなければ解除するまでの時間'],
    ['quick-release', '', '次のキーを押した時点で解除する (フラグ)'],
    ['lazy', '', '次のキーを押す直前まで修飾キーを送らない (フラグ)'],
    ['ignore-modifiers', '', '修飾キーを押しても解除しない (フラグ)'],
  ],
  'sensor-rotate': [
    ['compatible', '', '種類'], ['#sensor-binding-cells', '<0>', '呼び出すときの引数の数'],
    ['bindings', '<&kp UP>, <&kp DOWN>', '時計回り, 反時計回りの動作'],
    ['tap-ms', '<20>', '1 ノッチごとに押している時間'],
  ],
  'caps-word': [
    ...NODE_PROPS,
    ['continue-list', '<UNDERSCORE BACKSPACE DELETE>', 'これらのキーでは Caps Word を解除しない'],
    ['mods', '<(MOD_LSFT)>', '文字に付ける修飾キー'],
  ],
  'key-repeat': [...NODE_PROPS, ['usage-pages', '<HID_USAGE_KEY>', '繰り返す対象の HID usage page']],
};

// ---- 動作の図解 ----
// バインディングを「何がどの順で押されるか」の木にして、アイコンで描く。
//   同時に押すもの (LG(V)、コンボ) は + でつないで 1 つの枠に入れる
//   順番に押すもの (マクロのタップ) は → でつなぐ
//   押したままにする区間 (macro_press 〜 macro_release) は下側の枠で囲む

const ICONS = {
  tap: [['M4.5 2v6M2.5 6l2 2 2-2M9.5 8V2M7.5 4l2-2 2 2'], ['M2 12h10', 2.4]],
  hold: [['M7 1.5v7M4.2 5.8L7 8.6l2.8-2.8'], ['M2 12h10', 2.4]],
  release: [['M7 8.6v-7M4.2 4.3L7 1.5l2.8 2.8'], ['M2 12h10', 2.4]],
  next: [['M1.5 7h10M8 3.5L11.5 7 8 10.5']],
  gives: [['M1.5 5h8M1.5 9h8M8 2l4.5 5L8 12']],
  pause: [['M5 3v8M9 3v8']],
  clock: [['M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM7 4v3.2l2 1.3']],
  layer: [['M7 2l5 2.8-5 2.8-5-2.8zM2 8.2L7 11l5-2.8']],
  mouse: [['M3.8 5.2a3.2 3.2 0 0 1 6.4 0v3.6a3.2 3.2 0 0 1-6.4 0zM7 2v3.2']],
  copy: [['M5 4.5h6.5v8H5zM2.5 9.5v-8H9']],
  menu: [['M2 3.5h10M2 7h10M2 10.5h10']],
  close: [['M3 3l8 8M11 3l-8 8']],
  check: [['M3 7.4l2.7 2.7L11 4.4']],
  paste: [['M3 3h8v9.5H3zM5.5 1.5h3V4h-3zM5.2 7.5h3.6M5.2 10h3.6']],
  cw: [['M11.5 7a4.5 4.5 0 1 1-1.6-3.4M10.2 1.2v2.6H7.6']],
  ccw: [['M2.5 7a4.5 4.5 0 1 0 1.6-3.4M3.8 1.2v2.6h2.6']],
};
function icon(name, title) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('class', 'ic');
  if (title) svg.append(Object.assign(document.createElementNS(NS, 'title'), {textContent: title}));
  for (const [d, width] of ICONS[name]) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    if (width) path.setAttribute('stroke-width', width);
    svg.append(path);
  }
  return svg;
}

const KEY_INDEX = new Map(KEY_ROWS.flatMap(row => row.names.map(name => [name, row])));
const MOD_FN = {LS: ['⇧', 'Shift'], LC: ['⌃', 'Control'], LA: ['⌥', 'Alt / Option'], LG: ['⌘', 'GUI (Command)'],
                RS: ['⇧', '右 Shift'], RC: ['⌃', '右 Control'], RA: ['⌥', '右 Alt'], RG: ['⌘', '右 GUI']};
const LAYER_MODE = {mo: '押している間', to: 'へ切替', tog: 'オン / オフ', sl: '次の 1 キーだけ'};
const hole = n => `‹引数${n + 1}›`;   // まだ決まっていない引数 (定義を単体で表示するとき)

// キーコード 1 つ → キーの絵。記号だけだと分かりにくいキーには名前も添える (⎋ ESC)
function keyCap(name) {
  if (name.startsWith('‹')) return {t: 'key', text: name, ph: true, title: '呼び出すときに指定する引数'};
  const row = KEY_INDEX.get(name);
  const pad = name.match(/^KP_(?:N|NUMBER_)(\d)$/);
  const text = pad ? pad[1] : row?.mark || row?.ch || name.replace(/^(C_A[CL]_|[CK]_)/, '');
  const sym = SYMBOLS.test(text);
  const sub = sym && ['edit', 'nav'].includes(row?.group) &&!/^[←→↑↓]$/.test(text) ? row.names[0] : '';
  return {t: 'key', text, sym, sub, title: row ? `${name} · ${row.desc}` : name};
}

// LC(LS(TAB)) → ⌃ + ⇧ + ⇥ (同時押し)
function keyNode(expr) {
  const mods = [];
  for (let m; (m = expr.match(/^([LR][SCAG])\((.*)\)$/)); expr = m[2])
    mods.push({t: 'key', text: MOD_FN[m[1]][0], sym: true, title: MOD_FN[m[1]][1]});
  const key = keyCap(expr);
  return mods.length ? {t: 'chord', items: [...mods, key]} : key;
}

const bindingList = text => text.replace(/[<>,]/g, ' ').trim().split(/\s+(?=&)/).filter(Boolean);

function definedNode(name) {
  for (const section of ['behaviors', 'macros']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (node) return {section, note: node.note || '', props: Object.fromEntries(node.props)};
  }
  return null;
}

// マクロの中身を順にたどる。tap / press / release の切り替えと、引数の受け渡しを解決する
function macroSteps(props, args, depth) {
  const words = (props.bindings || '').replace(/[<>,]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const steps = [], pending = [];
  let mode = 'tap';
  for (let i = 0; i < words.length;) {
    const word = words[i++];
    if (word[0] !== '&') continue;
    const own = [];
    while (i < words.length && words[i][0] !== '&') own.push(words[i++]);
    const name = word.slice(1);
    const pass = name.match(/^macro_param_(\d)to(\d)$/);
    if (/^macro_(tap|press|release)$/.test(name)) mode = name.slice(6);
    else if (name === 'macro_pause_for_release') steps.push({t: 'pause'});
    else if (name === 'macro_wait_time') steps.push({t: 'wait', ms: own[0] || '?'});
    else if (name === 'macro_tap_time') continue;
    else if (pass) pending.push([pass[1] - 1, pass[2] - 1]);
    else {
      const resolved = own.map((value, n) => {
        if (value !== 'MACRO_PLACEHOLDER') return value;
        const hit = pending.findIndex(p => p[1] === n);
        if (hit < 0) return '‹?›';
        const from = pending.splice(hit, 1)[0][0];
        return args[from] ?? hole(from);
      });
      pending.length = 0;   // 引数の受け渡しは直後のバインディングにだけ効く
      const binding = [word, ...resolved].join(' ');
      steps.push({t: 'step', mode, key: binding, node: act(binding, depth + 1)});
    }
  }
  return steps;
}

// behaviors / macros に定義したノード → 図解の木 (props はフォームで編集中の値でもよい)
function defAct(section, props, args = [], depth = 0) {
  const compatible = props.compatible || '';
  const arg = i => args[i] ?? hole(i);
  const parts = bindingList(props.bindings || '');
  const sub = (binding, ...rest) => act([binding || '&kp', ...rest].join(' '), depth + 1);
  if (section === 'macros' || compatible.includes('macro')) return {t: 'macro', steps: macroSteps(props, args, depth)};
  if (compatible.includes('hold-tap')) return {t: 'ht', hold: sub(parts[0], arg(0)), tap: sub(parts[1], arg(1))};
  if (compatible.includes('tap-dance'))
    return {t: 'rows', rows: parts.map((part, n) => [null, `${n + 1} 回押す`, sub(part)])};
  if (compatible.includes('mod-morph')) {
    const mods = [...new Set((props.mods || '').match(/MOD_\w+/g)?.map(m => ENUMS.mods.find(r => r.names[0] === m)?.mark || m))];
    return {t: 'rows', rows: [[null, 'そのまま', sub(parts[0])], [null, `${mods.join(' / ') || '修飾キー'} と一緒に`, sub(parts[1])]]};
  }
  if (compatible.includes('sensor-rotate')) {
    const fixed = !compatible.includes('-var');
    return {t: 'rows', rows: [['cw', '時計回り', fixed ? sub(parts[0]) : sub(parts[0], arg(0))],
                              ['ccw', '反時計回り', fixed ? sub(parts[1]) : sub(parts[1], arg(1))]]};
  }
  if (compatible.includes('sticky-key')) return {t: 'note', item: sub(parts[0], arg(0)), text: '次の 1 キーだけ'};
  return null;
}

// バインディング 1 つ (&kp A、&mt LGUI ESC、&my_macro …) → 図解の木
function act(binding, depth = 0) {
  const [head, ...args] = binding.trim().split(/\s+/);
  const name = head.slice(1);
  const arg = i => args[i] ?? hole(i);
  if (!head.startsWith('&') || !name || depth > 6) return {t: 'ghost', text: binding.trim()};
  if (name === 'kp') return keyNode(arg(0));
  if (name === 'mt') return {t: 'ht', hold: keyNode(arg(0)), tap: keyNode(arg(1))};
  if (name === 'lt') return {t: 'ht', hold: {t: 'layer', mode: 'mo', layer: arg(0)}, tap: keyNode(arg(1))};
  if (LAYER_MODE[name]) return {t: 'layer', mode: name, layer: arg(0)};
  if (name === 'sk') return {t: 'note', item: keyNode(arg(0)), text: '次の 1 キーだけ'};
  if (name === 'kt') return {t: 'note', item: keyNode(arg(0)), text: '押しっぱなしを切替'};
  if (name === 'trans') return {t: 'ghost', text: '▽ 透過 (下のレイヤーのキー)'};
  if (name === 'none') return {t: 'ghost', text: '✕ 何もしない'};
  if (name === 'inc_dec_kp')
    return {t: 'rows', rows: [['cw', '時計回り', keyNode(arg(0))], ['ccw', '反時計回り', keyNode(arg(1))]]};
  if (['mkp', 'mmv', 'msc'].includes(name)) {
    const row = ENUMS[name].find(r => r.names.includes(args[0]));
    const text = !row ? arg(0) : name === 'mkp' ? row.desc.replace(/ \(.*/, '') : (name === 'mmv' ? 'カーソル ' : 'スクロール ') + row.mark;
    return {t: 'mouse', text, title: `${BEHAVIORS[name][1]}: ${args[0] || ''}`};
  }
  const defined = definedNode(name);
  if (defined) return defAct(defined.section, defined.props, args, depth) || {t: 'ghost', text: binding.trim()};
  if (BEHAVIORS[name]) {
    const [title, desc, params] = BEHAVIORS[name];
    const row = ENUMS[params[0]]?.find(r => r.names.includes(args[0]));
    const text = row ? `${row.desc.replace(/ \(.*/, '')}${args[1] !== undefined ? ' ' + args[1] : ''}` : title;
    return {t: 'sys', text: row && name === 'bt' ? 'BT: ' + text : text, title: `${title} · ${desc}`};
  }
  return {t: 'ghost', text: binding.trim()};
}

const joinWith = (items, make) => items.flatMap((item, n) => n ? [make(), item] : [item]);
const nextArrow = () => el('span', {className: 'then'}, icon('next', '次に (前のキーを離してから)'));

function drawStep(step) {
  if (step.t === 'pause') return el('span', {className: 'pause'}, icon('pause'), '離すまで待つ');
  if (step.t === 'wait') return el('span', {className: 'wait', title: 'これ以降、キーとキーの間を空ける時間'}, icon('clock'), `間隔 ${step.ms}ms`);
  if (step.mode === 'press') return el('span', {className: 'press'}, icon('hold', '押したままにする'), draw(step.node));
  if (step.mode === 'release') return el('span', {className: 'release'}, icon('release', '離す'), draw(step.node));
  return draw(step.node);
}

// 押す → … → 離す が対になっている区間は、ひとまとまりの枠で囲む
function drawSteps(steps) {
  const out = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const end = step.mode === 'press' ? steps.findIndex((s, n) => n > i && s.mode === 'release' && s.key === step.key) : -1;
    if (end > 0) {
      const inside = [drawStep(step), ...drawSteps(steps.slice(i + 1, end)), drawStep(steps[end])];
      out.push(el('span', {className: 'holdspan', title: 'この枠の間はキーを押したまま'}, ...joinWith(inside, nextArrow)));
      i = end;
    } else out.push(drawStep(step));
  }
  return out;
}

function draw(node) {
  switch (node.t) {
    case 'key': {
      const cap = el('kbd', {className: 'cap' + (node.sym ? ' sym' : '') + (node.ph ? ' ph' : ''), title: node.title || ''}, node.text);
      if (node.sub) cap.append(el('small', {textContent: node.sub}));
      return cap;
    }
    case 'chord':
      return el('span', {className: 'chord', title: '同時に押す'},
        ...joinWith(node.items.map(draw), () => el('span', {className: 'plus', textContent: '+'})));
    case 'ht':
      return el('span', {className: 'ht'},
        el('span', {className: 'ht-row'}, el('em', {}, icon('tap'), 'タップ'), draw(node.tap)),
        el('span', {className: 'ht-row'}, el('em', {}, icon('hold'), '長押し'), draw(node.hold)));
    case 'rows':
      return el('span', {className: 'ht'}, ...node.rows.map(([mark, label, item]) =>
        el('span', {className: 'ht-row'}, el('em', {}, ...(mark ? [icon(mark)] : []), label), draw(item))));
    case 'layer': {
      const index = Number(node.layer);
      const name = Number.isInteger(index) && state.layers[index] !== undefined ? state.layers[index] : node.layer;
      return el('span', {className: 'lay', title: `レイヤー ${node.layer} (${BEHAVIORS[node.mode][1]})`},
        icon('layer'), name, el('small', {textContent: LAYER_MODE[node.mode]}));
    }
    case 'note': return el('span', {className: 'note'}, draw(node.item), el('small', {textContent: node.text}));
    case 'mouse': return el('span', {className: 'mouse', title: node.title || ''}, icon('mouse'), node.text);
    case 'sys': return el('span', {className: 'sys', title: node.title || ''}, node.text);
    case 'macro': return el('span', {className: 'seq'}, ...joinWith(drawSteps(node.steps), nextArrow));
    default: return el('span', {className: 'ghost', textContent: node.text});
  }
}

const vizOf = make => {
  try {
    return el('span', {className: 'viz'}, draw(make()));
  } catch {
    return el('span', {className: 'viz none'});
  }
};
// バインディング (複数なら順に並べる) の図解
function viz(text) {
  const parts = bindingList(String(text || ''));
  if (!parts.length) return el('span', {className: 'viz none'});
  return parts.length === 1 ? vizOf(() => act(parts[0]))
    : el('span', {className: 'viz'}, ...parts.map(part => vizOf(() => act(part)).firstChild).filter(Boolean));
}

// その位置のキーを表す絵 (ベースレイヤーでタップしたときのキー)
function baseCap(pos) {
  const binding = state.bindings?.[0]?.[pos];
  const last = binding?.split(' ').slice(1).pop();
  if (last && /^[A-Z]/.test(last) && /^&(kp|mt|lt)$|_/.test(binding.split(' ')[0])) {
    const node = keyNode(last);
    return draw({...(node.t === 'chord' ? node.items[node.items.length - 1] : node), sub: ''});
  }
  return el('kbd', {className: 'cap', textContent: state.base[pos] || pos});
}

// ---- 入力補完: 候補の絞り込み ----

let usage = new Map();   // このキーマップで使われている回数 (よく使うものを上に出す)
function countUsage() {
  usage = new Map();
  const nodes = Object.values(state.sections || {}).flat();
  const texts = [...(state.bindings || []).flat(), ...nodes.flatMap(node => node.props.map(prop => prop[1]))];
  for (const text of texts)
    for (const word of text.match(/&?[A-Za-z_]\w*\(?/g) || []) usage.set(word, (usage.get(word) || 0) + 1);
}

// 一致の強さ: 完全一致 > 前方一致 > 単語の頭 > 途中 > 飛び飛び (lsft → LSHFT)
function matchScore(query, text, loose) {
  text = text.toLowerCase();
  if (text === query) return 1000;
  if (text.startsWith(query)) return 800 - Math.min(99, text.length - query.length);
  const at = text.indexOf(query);
  if (at > 0) return (/[\W_]/.test(text[at - 1]) ? 600 : 400) - Math.min(99, at);
  if (!loose || query.length < 2 || text[0] !== query[0]) return 0;
  let found = 0, gaps = 0, last = -1;
  for (let i = 0; i < text.length && found < query.length; i++) {
    if (text[i] !== query[found]) continue;
    if (last >= 0) gaps += i - last - 1;
    last = i;
    found++;
  }
  return found === query.length ? 250 - Math.min(99, gaps * 5 + text.length) : 0;
}

// 候補を絞り込んで並べる。名前・別名・説明・入力される文字 (! など) のどれでも探せる
function rank(list, query, {prefix = '', boost = () => 0, weight = 1} = {}) {
  const q = query.toLowerCase();
  const used = name => usage.get(prefix + name) || 0;
  const out = [];
  list.forEach((row, order) => {
    const popular = row.names.reduce((a, b) => used(b) > used(a) ? b : a);
    let name = popular, score = q ? 0 : 1;
    if (q) {
      for (const candidate of row.names) {
        const s = matchScore(q, candidate.replace(/"/g, ''), true) + (candidate === popular ? 1 : 0);
        if (s > score && s > 1) { score = s; name = candidate; }
      }
      const other = Math.max(row.ch && row.ch.toLowerCase() === q ? 950 : 0, 0.6 * matchScore(q, row.desc || '', false));
      if (other > score) { score = other; name = popular; }
    }
    if (!score) return;
    const total = row.names.reduce((n, candidate) => n + used(candidate), 0);
    // 何も打っていないうちは一覧の順のまま、打ち始めたらよく使うものを少し上に出す
    out.push({row, name, order, score: (score + (q ? Math.min(total, 6) * 6 : 0) + boost(row)) * weight});
  });
  return out.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, 60);
}

// behavior の引数の種類。マクロや hold-tap は中身から割り出す
// (&lt_to_layer_0 → レイヤー, キーコード / &mkp_to0 → マウスボタン)
function paramsOf(name, depth = 0) {
  if (BEHAVIORS[name]) return BEHAVIORS[name][2];
  if (MACRO_CONTROLS[name]) return MACRO_CONTROLS[name][1];
  for (const section of ['macros', 'behaviors']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const compatible = props.compatible || '';
    const types = Array(+(props['#binding-cells'] || '').replace(/\D/g, '') || 0).fill('any');
    const words = (props.bindings || '').match(/&\w+|[\w()]+/g) || [];
    if (depth > 4) return types;
    if (/hold-tap|sticky-key/.test(compatible)) {
      words.filter(w => w[0] === '&').slice(0, types.length).forEach((w, i) => {
        types[i] = paramsOf(w.slice(1), depth + 1)?.[0] || 'any';
      });
    } else if (compatible.includes('macro')) {
      const pending = [];   // [マクロの引数, 渡す先の引数]
      let current = null, arg = 0;
      for (const w of words) {
        const pass = w.match(/^&macro_param_(\d)to(\d)$/);
        if (pass) pending.push([pass[1] - 1, pass[2] - 1]);
        else if (w[0] !== '&') {
          const hit = w === 'MACRO_PLACEHOLDER' && current ? pending.findIndex(p => p[1] === arg) : -1;
          if (hit >= 0) {
            const [from] = pending.splice(hit, 1)[0];
            if (from < types.length) types[from] = paramsOf(current, depth + 1)?.[arg] || 'any';
          }
          arg++;
        } else if (!MACRO_CONTROLS[w.slice(1)]) { current = w.slice(1); arg = 0; }
      }
    }
    return types;
  }
  return null;   // 知らない behavior
}

function behaviorRows(macro) {
  const list = [];
  for (const section of ['behaviors', 'macros']) {
    for (const node of state.sections?.[section] || []) {
      if (!node.label) continue;
      const kind = (Object.fromEntries(node.props).compatible || '').replace(/"|zmk,(behavior-)?/g, '');
      list.push({names: [node.label], desc: node.note ? node.note.split('\n')[0] : `${kind || section} (このキーマップで定義)`, mark: '★'});
    }
  }
  for (const [name, [title, desc]] of Object.entries(BEHAVIORS)) list.push({names: [name], desc: `${title} · ${desc}`});
  if (macro) for (const [name, [desc]] of Object.entries(MACRO_CONTROLS)) list.push({names: [name], desc, mark: '⚙'});
  return list;
}

// 候補 1 行の見た目。レイヤーは名前で探せるが、入力されるのは番号
const shownAs = hit => {
  const name = hit.row.layer ? hit.row.names[0] : hit.name;
  return {label: name, insert: name, mark: hit.row.mark, desc: hit.row.desc,
          alias: hit.row.layer ? [] : hit.row.names.filter(n => n !== name).slice(0, 2)};
};

const layerRows = () => state.layers.map((name, i) => ({names: [String(i), name], desc: name, layer: true}));

function sigOf(name, params, index) {
  const title = BEHAVIORS[name]?.[0] || MACRO_CONTROLS[name]?.[0] || '';
  return {name: '&' + name, params: params.map(type => PARAM_LABEL[type] || type), index, title};
}

// バインディングの入力位置から、いま何を入力しようとしているかを割り出して候補を返す
//   multi: 複数のバインディングを並べられる / macro: マクロの中 / bare: 引数なしで behavior だけ並べる
//   smart: & なしでキー名を打ったら &kp 付きで提案する
function bindingContext(text, caret, {multi = false, macro = false, bare = false, smart = false} = {}) {
  const before = text.slice(0, caret);
  const start = before.search(/[^\s<>,]*$/);
  const end = caret + text.slice(caret).search(/\W|$/);
  const token = before.slice(start);
  const amp = start > 0 ? before.lastIndexOf('&', start - 1) : -1;
  const head = amp < 0 ? '' : before.slice(amp, start);
  const item = (hit, extra) => ({...shownAs(hit), from: start, to: end, score: hit.score, ...extra});

  const behaviors = query => {
    const hits = rank(behaviorRows(macro), query, {prefix: '&'}).map(hit => item(hit, {
      label: '&' + hit.name, insert: '&' + hit.name,
      space: !bare && (paramsOf(hit.name) || []).length > 0,
    }));
    if (smart && !bare && query && !token.startsWith('&')) {
      // キー名や説明だけ打った場合 (tab, vol, かな…) は &kp 付きで提案する
      const keys = KEY_ROWS.filter(row => row.group !== 'fn');
      hits.push(...rank(keys, query, {weight: 0.9}).map(hit => item(hit, {label: '&kp ' + hit.name, insert: '&kp ' + hit.name})));
      hits.sort((a, b) => b.score - a.score);
    }
    return {query, items: hits.slice(0, 60)};
  };

  if (token.startsWith('&')) return behaviors(token.slice(1));
  if (!head || bare || /[<>,]/.test(head)) return behaviors(token);

  const words = head.trim().split(/\s+/);
  const name = words[0].slice(1);
  let params = paramsOf(name);
  if (!params) return null;
  if (name === 'bt' && words[1] && !/^BT_(SEL|DISC)$/.test(words[1])) params = ['bt'];
  const index = words.length - 1;
  if (index >= params.length) return multi ? behaviors(token) : {query: token, items: [], sig: sigOf(name, params, -1)};

  const type = params[index];
  const more = index < params.length - 1;
  const sig = sigOf(name, params, index);
  let query = token, from = start, close = 0, list;
  if (type === 'keycode' || type === 'mod' || type === 'any') {
    // LC(LS(TAB)) のように修飾の中にいるときは、括弧の内側だけを補完する
    const paren = token.lastIndexOf('(');
    query = token.slice(paren + 1);
    from = start + paren + 1;
    close = paren < 0 ? 0 : token.split('(').length - token.split(')').length;
    if (query.includes(')')) return {query, items: [], sig};
    list = KEY_ROWS;
  } else if (type === 'layer') list = layerRows();
  else list = ENUMS[type] || [];
  if (macro) list = [{names: ['MACRO_PLACEHOLDER'], desc: 'マクロの引数がここに入る', mark: '⚙'}, ...list];

  const boost = row => type === 'mod' && row.group === 'mod' ? (query ? 40 : 300) : 0;
  const items = rank(list, query, {boost}).map(hit => {
    const fn = hit.name.endsWith('(');
    return item(hit, {from, close: fn ? 0 : close, keep: fn, space: !fn && more});
  });
  return {query, items, sig};
}

const compatibleNow = () => edit?.rows?.find(row => row.name.value.trim() === 'compatible')?.value.value || '';

// いま編集しているノードで使えるプロパティ (種類が分からなければ null)
function knownProps(section) {
  if (PROPS[section]) return PROPS[section];
  const compatible = compatibleNow();
  const kind = Object.keys(PROPS).find(key => compatible.includes('behavior-' + key));
  return kind ? PROPS[kind] : null;
}

function propNameContext(section, row, text) {
  const taken = edit.rows.filter(r => r !== row).map(r => r.name.value.trim());
  const list = (knownProps(section) || NODE_PROPS).filter(([name]) => !taken.includes(name))
    .map(([name, value, desc]) => ({names: [name], desc, value}));
  const items = rank(list, text.trim()).map(hit => ({
    label: hit.name, desc: hit.row.desc, alias: [], insert: hit.name, from: 0, to: text.length,
    then: () => {
      // 値が空なら既定値を入れて、すぐ書き換えられるよう中身を選択する
      if (row.value.value || !hit.row.value) return;
      row.value.value = hit.row.value;
      row.value.dispatchEvent(new Event('input', {bubbles: true}));
      row.value.focus();
      const wrapped = /^[<"][^]*[>"]$/.test(hit.row.value);
      row.value.setSelectionRange(wrapped ? 1 : 0, hit.row.value.length - (wrapped ? 1 : 0));
    },
  }));
  return {query: text.trim(), items};
}

function propValueContext(section, row, text, caret) {
  const name = row.name.value.trim();
  const compatible = compatibleNow();
  if (name === 'bindings' || name === 'sensor-bindings') {
    return bindingContext(text, caret, {
      multi: true, macro: section === 'macros', smart: section !== 'behaviors',
      bare: section === 'behaviors' && /hold-tap|sticky-key/.test(compatible),
    });
  }
  // 値全体を置き換えるもの
  const whole = {flavor: ENUMS.flavor, compatible: COMPATIBLES[section], '#binding-cells': ENUMS.cells,
                 '#sensor-binding-cells': ENUMS.cells}[name];
  // 空白区切りで並べるもの
  const words = {layers: layerRows, 'if-layers': layerRows, 'then-layer': layerRows, mods: () => ENUMS.mods,
                 'keep-mods': () => ENUMS.mods, 'continue-list': () => KEY_ROWS.filter(r => r.group !== 'fn')}[name];
  if (!whole && !words) return null;
  const before = text.slice(0, caret);
  const from = whole ? 0 : before.search(/[^\s<>,()|]*$/);
  const to = whole ? text.length : caret + text.slice(caret).search(/\W|$/);
  const query = (whole ? text : before.slice(from)).replace(/[<>"]/g, '').trim();
  const items = rank(whole || words(), query).map(hit => ({...shownAs(hit), from, to}));
  return {query, items};
}

// ---- 入力補完: 候補の表示と操作 ----

const ac = {box: el('div', {id: 'ac', hidden: true}), head: el('div', {className: 'ac-head'}),
            body: el('div', {className: 'ac-body'}), input: null, items: [], index: -1, quiet: false, pick: null};
ac.box.append(ac.head, ac.body);
const providers = new WeakMap();
document.body.append(ac.box);
ac.box.onmousedown = e => {
  if (e.target === ac.pick?.search) return;   // 検索欄はそのままクリックできるようにする
  e.preventDefault();   // 入力欄のフォーカスを保つ
  const row = e.target.closest('[data-i]');
  if (row) (ac.pick ? pickAccept : acAccept)(ac.items[+row.dataset.i]);
};
editor.addEventListener('scroll', () => acClose());
addEventListener('resize', () => acClose());

function complete(input, provider, {onFocus = false} = {}) {
  providers.set(input, provider);
  const update = () => acUpdate(input);
  input.addEventListener('input', update);
  input.addEventListener('click', update);
  if (onFocus) input.addEventListener('focus', update);
  input.addEventListener('blur', () => { if (!ac.pick) acClose(); });   // 枠から開いた一覧は検索欄が持つ
  input.addEventListener('keydown', acKey);
}

function acClose() {
  ac.box.hidden = true;
  ac.input = null;
  ac.pick = null;
  ac.head.replaceChildren();
}

// 入力欄に打っているときの候補
function acUpdate(input) {
  if (ac.quiet) { ac.quiet = false; return acClose(); }
  const context = providers.get(input)(input.value, input.selectionEnd);
  if (!context || !(context.items.length || context.sig)) return acClose();
  for (const item of context.items)
    item.exact = input.value.slice(item.from, item.to) === item.insert && !item.space && !item.keep;
  ac.head.replaceChildren();
  Object.assign(ac, {input, pick: null, items: context.items, index: context.query && context.items.length ? 0 : -1});
  acRender(context, input);
}

function acRender(context, anchor) {
  const parts = [];
  if (context.sig) {
    const {name, params, index, title} = context.sig;
    parts.push(el('div', {className: 'ac-sig'}, el('b', {textContent: name}),
      ...params.map((label, i) => el('span', {className: i === index ? 'on' : '', textContent: label})),
      el('em', {textContent: params.length ? title : `${title} (引数なし)`})));
  }
  if (ac.items.length) {
    parts.push(el('div', {className: 'ac-list'}, ...ac.items.map((item, i) => {
      const row = el('div', {className: 'ac-row'},
        el('span', {className: 'mark', textContent: item.mark || ''}),
        el('code', {textContent: item.label}, ...(item.alias?.length ? [el('small', {textContent: item.alias.join(' ')})] : [])),
        el('i', {textContent: item.desc || '', title: item.desc || ''}));
      row.dataset.i = i;
      return row;
    })), el('div', {className: 'ac-foot', textContent: '↑↓ 選択 · Enter / Tab 確定 · Esc 閉じる'}));
  } else if (ac.pick) {
    parts.push(el('div', {className: 'ac-foot', textContent: '当てはまる候補がありません'}));
  }
  ac.body.replaceChildren(...parts);
  ac.box.hidden = false;

  // パネルの幅いっぱいに、基準の部品のすぐ下 (入らなければ上) へ出す
  const field = anchor.getBoundingClientRect(), host = editor.getBoundingClientRect();
  const below = innerHeight - field.bottom - 12, above = field.top - 12;
  const under = below >= 220 || below >= above;
  Object.assign(ac.box.style, {
    left: host.left + 10 + 'px', width: host.width - 20 + 'px', maxHeight: Math.min(380, under ? below : above) + 'px',
    top: under ? field.bottom + 4 + 'px' : 'auto', bottom: under ? 'auto' : innerHeight - field.top + 4 + 'px',
  });
  acMark();   // 大きさが決まってから、選択中の行までスクロールする
}

// ---- 枠や部品をクリックして選ぶ ----
// バインディングの n 番目 (0 = 動作、1 以降 = 引数) を選び直す。入力欄には触れず、
// 一覧の中の検索欄で絞り込んで、選んだらその部分だけを置き換える。
//   anchorOf(n): n 番目を表す部品 (一覧を出す位置と、選んだあとのフォーカス先)
function pickToken(n, input = edit.input, anchorOf = () => input) {
  const token = tokensOf(input.value)[n];
  const end = input.value.trimEnd().length;
  const search = el('input', {className: 'ac-search', placeholder: '名前や説明で絞り込む (例: tab、vol、かな)',
                              spellcheck: false, autocomplete: 'off'});
  ac.head.replaceChildren(search);
  Object.assign(ac, {input, pick: {
    n, search, anchorOf, span: token || {from: end, to: input.value.length},
    lead: token || !end ? '' : ' ',   // 引数を足すときは空白で区切る
  }});
  search.oninput = pickRefresh;
  search.onkeydown = pickKey;
  search.onblur = () => { if (ac.pick?.search === search) acClose(); };
  pickRefresh();
  search.focus();
}

function pickRefresh() {
  const {input, pick} = ac;
  const {span, lead, search} = pick;
  const query = search.value;
  const base = span.from + lead.length;
  const virtual = input.value.slice(0, span.from) + lead + query + input.value.slice(span.to);
  const context = providers.get(input)(virtual, base + query.length) || {query, items: []};
  // LC( のように括弧の中を選んでいるときは、外側 (LC() を残して中だけ差し替える
  for (const item of context.items) item.prefix = query.slice(0, Math.max(0, item.from - base));
  const now = input.value.slice(span.from, span.to);
  const current = query ? -1 : context.items.findIndex(item => item.insert === now);
  ac.items = context.items;
  ac.index = current >= 0 ? current : query && context.items.length ? 0 : -1;
  acRender(context, pick.anchorOf(pick.n) || input);
}

function pickAccept(item) {
  const {input, pick} = ac;
  const {span, lead, n, anchorOf} = pick;
  if (item.keep) {   // LC( などは、続けて中のキーを選ぶ
    pick.search.value = item.prefix + item.insert;
    return pickRefresh();
  }
  const text = input.value;
  // 動作ごと入れ替える候補 (&kp TAB など) は、後ろの引数も含めて置き換える
  const whole = n === 0 && item.insert.includes(' ');
  input.value = text.slice(0, span.from) + lead + item.prefix + item.insert + ')'.repeat(item.close || 0)
    + (whole ? '' : text.slice(span.to));
  if (n === 0 && !whole) {   // 動作を変えたら、引数の数を新しい動作に合わせる
    const tokens = tokensOf(input.value);
    const params = paramsOf(tokens[0].text.slice(1));
    if (params && tokens.length - 1 > params.length) input.value = input.value.slice(0, tokens[params.length].to);
  }
  acClose();
  ac.quiet = true;
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  // まだ決まっていない引数があれば、続けて選ぶ
  if (item.space) {
    const tokens = tokensOf(input.value);
    const count = (paramsOf(tokens[0].text.slice(1)) || []).length;
    for (let i = 1; i <= count; i++) if (!tokens[i]) return pickToken(i, input, anchorOf);
  }
  anchorOf(n)?.focus?.();
}

function pickKey(e) {
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
    if (item) pickAccept(item);
  } else if (e.key === 'Escape') {
    const {n, anchorOf} = ac.pick;
    acClose();
    anchorOf(n)?.focus?.();
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

function acMark() {
  ac.box.querySelectorAll('.ac-row').forEach((row, i) => {
    row.classList.toggle('on', i === ac.index);
    if (i === ac.index) row.scrollIntoView({block: 'nearest'});
  });
}

function acAccept(item) {
  const input = ac.input, text = input.value;
  let insert = item.insert, to = item.to;
  if (item.close) {   // 開いたままの括弧を閉じる
    const have = text.slice(to).match(/^\)*/)[0].length;
    to += have;
    insert += ')'.repeat(Math.max(item.close, have));
  }
  if (item.space) {   // 続けて次の引数を入力できるようにする
    if (/^[ \t]/.test(text.slice(to))) to++;
    insert += ' ';
  }
  input.value = text.slice(0, item.from) + insert + text.slice(to);
  input.setSelectionRange(item.from + insert.length, item.from + insert.length);
  ac.quiet = !(item.space || item.keep);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  item.then?.();
}

function acKey(e) {
  const open = !ac.box.hidden && ac.input === e.target;
  if (!open) {
    if (e.key === 'ArrowDown' && e.target.tagName === 'INPUT') { e.preventDefault(); acUpdate(e.target); }
    return;
  }
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && item && !item.exact && !e.isComposing) {
    acAccept(item);
  } else if (e.key === 'Escape') {
    acClose();
  } else {
    if (e.key === 'Enter' || e.key === 'Tab') acClose();   // そのまま保存・移動させる
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}

// ---- ホバー: 詳細表示とハイライト ----

function highlight(indexes, dim) {
  clear();
  map.classList.toggle('dim', !!dim && indexes.length > 0 && !edit);
  if (indexes.length) list.classList.toggle('filtered', activeTab === 'combos');
  const layer = layerGroups()[activeLayer];
  for (const i of indexes) {
    comboRows()[i]?.classList.add('hl');
    const box = layer?.querySelector('g.combopos-' + i);
    if (!box) continue;
    box.classList.add('hl');
    for (const p of state.combos[i].positions) layer.querySelector('g.keypos-' + p)?.classList.add('hl');
  }
}

function clear() {
  map.classList.remove('dim');
  list.classList.remove('filtered');
  for (const node of document.querySelectorAll('.hl')) node.classList.remove('hl');
}

function showInfo(...content) {
  info.replaceChildren(...(content.length ? content : [el('span', {className: 'hint', textContent:
    state.editable ? 'キーやコンボにカーソルを合わせると詳細を表示します。クリックで編集できます。'
                   : 'キーやコンボにカーソルを合わせると詳細を表示します。'})]));
}

// カーソルの下のキーに印を付ける
function hot(key) {
  map.querySelector('g.key.hot')?.classList.remove('hot');
  key?.classList.add('hot');
}

const comboOut = combo => combo.raw ? viz(combo.raw) : el('span', {className: 'out', textContent: combo.label});
const comboInfo = i => keyChips(state.combos[i].positions, comboOut(state.combos[i]));

map.addEventListener('mouseover', e => {
  const combo = e.target.closest('g.combo');
  const key = e.target.closest('g.key');
  if (combo) {
    const i = numberIn(combo, 'combopos');
    showInfo(el('span', {className: 'chip', textContent: 'コンボ'}), comboInfo(i),
             el('code', {textContent: state.combos[i].raw}));
    hot(null);
    if (!edit) highlight([i], true);
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const layer = layerOf(key);
    hot(key);
    const related = state.combos.flatMap((c, i) =>
      c.positions.includes(pos) && layer.querySelector('g.combopos-' + i) ? [i] : []);
    const binding = state.bindings?.[activeLayer]?.[pos];
    showInfo(baseCap(pos),
             el('span', {className: 'meta', textContent: `位置 ${pos}`}),
             ...(binding ? [viz(binding), el('code', {textContent: binding}),
                            el('span', {className: 'chip', textContent: KINDS[kindOf(binding)]})] : []),
             ...related.flatMap(i => [el('span', {className: 'chip', textContent: 'コンボ'}), comboInfo(i)]));
    if (!edit) highlight(related, false);
  } else {
    hot(null);
    showInfo();
    if (!edit) clear();
  }
});
map.addEventListener('mouseleave', () => { hot(null); showInfo(); if (!edit) clear(); });

// ---- クリック: レイヤー移動と編集 ----

map.addEventListener('mousedown', e => { if (e.shiftKey) e.preventDefault(); });   // 文字が選択されないように
map.addEventListener('click', e => {
  const link = e.target.closest('a');
  if (link) {  // 長押しで出るレイヤー名をクリック → そのレイヤーへ
    e.preventDefault();
    const target = state.layers.indexOf(decodeURIComponent(link.getAttribute('href').slice(1)));
    if (target >= 0 && !edit?.picking) return go(() => { if (edit) closeEditor(); showLayer(target); });
  }
  if (!state.editable) return;
  const combo = e.target.closest('g.combo');
  const key = e.target.closest('g.key');
  if (e.shiftKey && key && !edit?.picking) {
    // Shift + クリック: そのキーを含むコンボの設定に入る (編集中のキーがあれば、それも組み合わせに入れる)
    if (edit?.type === 'node' && edit.section === 'combos') edit.picking = true;
    else {
      const pos = numberIn(key, 'keypos');
      const seed = edit?.type === 'key' && edit.layer === activeLayer && edit.pos !== pos ? [edit.pos] : [];
      return go(() => { openNode('combos', -1); setPositions([...seed, pos].sort((a, b) => a - b)); });
    }
  }
  if (edit?.picking) {
    // キー複数選択モード: キーのクリックでコンボの組み合わせに追加・解除する
    if (!key) return;
    const pos = numberIn(key, 'keypos');
    const now = positions();
    setPositions(now.includes(pos) ? now.filter(p => p !== pos) : [...now, pos].sort((a, b) => a - b));
  } else if (combo) {
    // 選択は常に 1 つ。選択中のものをもう一度クリックすると選択を外す
    const index = numberIn(combo, 'combopos');
    const same = edit?.section === 'combos' && edit.index === index;
    go(() => same ? closeEditor() : openNode('combos', index));
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const same = edit?.type === 'key' && edit.layer === activeLayer && edit.pos === pos;
    go(() => same ? closeEditor() : openKey(activeLayer, pos));
  }
});
$('pick-done').onclick = () => { edit.picking = false; paint(); };

function startEditor(title) {
  clear();
  acClose();
  edit.message = el('div', {className: 'alert'});
  editor.replaceChildren(el('div', {className: 'title'}, title, el('span', {className: 'tools'},
    el('button', {type: 'button', className: 'icon', title: '閉じる (Esc)', onclick: () => go(closeEditor)}, icon('close')))));
  editor.hidden = false;
  browser.hidden = true;
  editor.scrollTop = 0;
  editor.onkeydown = e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing) save();
    if (e.key === 'Escape') go(closeEditor);
  };
  editor.oninput = editor.onclick = markDirty;
}

function finishEditor(...extraButtons) {
  edit.saveButton = el('button', {className: 'primary', textContent: '保存', onclick: save});
  editor.append(el('div', {className: 'buttons'}, edit.saveButton, ...extraButtons), edit.message);
  edit.clean = snapshot();   // 開いた時点の内容。これと違えば未保存の変更がある
  paint();
}

// ---- 未保存の変更 ----
function snapshot() {
  if (edit.type === 'key') return edit.input.value.trim().replace(/\s+/g, ' ');
  const fresh = edit.section === 'combos' && edit.index < 0;   // 作りかけのコンボは、キーを選んだだけなら黙って閉じてよい
  return JSON.stringify([edit.name.value, edit.label.value,
    edit.rows.filter(row => row.name.value.trim() && !row.skip && !(fresh && row.name.value.trim() === 'key-positions'))
      .map(row => [row.name.value.trim(), row.value.value.trim()])]);
}
const isDirty = () => !!edit && edit.clean !== undefined && snapshot() !== edit.clean;
function markDirty() {
  edit?.saveButton?.classList.toggle('dirty', isDirty());
}

// 編集画面を閉じたり入れ替えたりする前に呼ぶ。続けてよければ true
async function leave() {
  if (!isDirty()) return true;
  acClose();
  const target = edit;
  const answer = await choiceBox('変更を保存しますか？',
    [el('div', {className: 'hint', textContent: 'まだ保存していない変更があります。'})],
    [['保存する', 'save', 'primary'], ['保存しない', 'discard'], ['キャンセル', null]]);
  if (answer === 'discard') return true;
  if (answer !== 'save' || edit !== target) return false;
  return save();   // 保存に失敗したら (書式エラーなど) 画面に残る
}
const go = async action => { if (await leave()) action(); };

// 選択肢つきのポップアップ。押したボタンの値を返す (Esc / 外側をクリック → null)
function choiceBox(title, content, buttons) {
  return new Promise(resolve => {
    const done = answer => { shade.remove(); resolve(answer); };
    const made = buttons.map(([label, value, className = '']) => el('button', {className, textContent: label, onclick: () => done(value)}));
    const shade = el('div', {className: 'shade', onclick: e => { if (e.target === shade) done(null); }},
      el('div', {className: 'dialog', role: 'dialog'}, el('div', {className: 'title', textContent: title}), ...content,
        el('div', {className: 'buttons'}, ...made)));
    shade.onkeydown = e => {
      e.stopPropagation();
      if (e.key === 'Escape') done(null);
    };
    document.body.append(shade);
    made[0].focus();
  });
}
const confirmBox = (title, ...content) => choiceBox(title, content, [['OK', true, 'primary'], ['キャンセル', false]]);

// 引数 1 つ分の絵 (種類に合わせて描き分ける)
function slotValue(type, value) {
  if (!value) return el('span', {className: 'ghost', textContent: '未設定'});
  if (type === 'layer') {
    const known = state.layers[Number(value)] !== undefined && /^\d+$/.test(value);
    return el('span', {className: 'lay'}, icon('layer'), known ? state.layers[value] : value,
      el('small', {textContent: known ? `レイヤー ${value}` : ''}));
  }
  if (['mkp', 'mmv', 'msc'].includes(type)) return draw(act(`&${type} ${value}`));
  if (type === 'keycode' || type === 'mod' || type === 'any') return draw(keyNode(value));
  const row = ENUMS[type]?.find(r => r.names.includes(value));
  return el('span', {className: 'sys', textContent: row ? row.desc.replace(/ \(.*/, '') : value});
}

// 引数がタップ / 長押しのどちらに当たるか
function slotRoles(name) {
  const holdTap = name === 'mt' || name === 'lt' || (definedNode(name)?.props.compatible || '').includes('hold-tap');
  if (holdTap) return [['hold', '長押し'], ['tap', 'タップ']];
  return name === 'inc_dec_kp' ? [['cw', '時計回り'], ['ccw', '反時計回り']] : [];
}

const tokensOf = text => [...text.matchAll(/\S+/g)].map(m => ({text: m[0], from: m.index, to: m.index + m[0].length}));

// キーの動作を、クリックして変えられる枠として描く
function drawSlots() {
  const text = edit.input.value;
  const tokens = tokensOf(text);
  const head = tokens[0]?.text || '';
  const name = head.startsWith('&') ? head.slice(1) : '';
  let params = (name && paramsOf(name)) || [];
  if (name === 'bt' && tokens[1] && !/^BT_(SEL|DISC)$/.test(tokens[1].text)) params = ['bt'];
  const roles = slotRoles(name);
  const defined = definedNode(name);
  const about = BEHAVIORS[name] ? `${BEHAVIORS[name][0]} · ${BEHAVIORS[name][1]}`
    : defined ? defined.note || 'このキーマップで定義した動作' : name ? '知らない動作です' : '';
  const slot = (n, label, ...content) => el('button', {type: 'button', className: 'slot',
    onclick: () => pickToken(n, edit.input, i => edit.slots.children[i])},
    label, el('span', {className: 'val'}, ...content));
  const rows = [slot(0, el('em', {textContent: '動作'}),
    head ? el('code', {textContent: head}) : el('span', {className: 'ghost', textContent: '未設定'}),
    el('span', {className: 'desc', textContent: about.split('\n')[0], title: about}))];   // 長い説明は 1 行目だけ (全文はツールチップ)
  params.forEach((type, i) => {
    const role = roles[i];
    const label = role ? el('em', {}, el('span', {}, icon(role[0]), role[1]), el('small', {textContent: PARAM_LABEL[type] || ''}))
      : el('em', {textContent: PARAM_LABEL[type] || `引数 ${i + 1}`});
    rows.push(slot(i + 1, label, slotValue(type, tokens[i + 1]?.text)));
  });
  // マクロなど中身のある動作は、実際に何が押されるかも出す
  const plain = roles.length && bindingList(defined?.props.bindings || '').every(part => !definedNode(part.slice(1)));
  if (defined && !plain && tokens.length > params.length)
    rows.push(el('div', {className: 'effect'}, el('em', {textContent: '押すと'}), viz(text)));
  edit.slots.replaceChildren(...rows);
}

// ---- キーの動作のコピーとペースト ----
let clip = localStorage.getItem('clip') || '';   // コピーしたバインディング (ページを開き直しても残す)

function copyKey() {
  clip = edit.input.value.trim().replace(/\s+/g, ' ');
  localStorage.setItem('clip', clip);
  navigator.clipboard?.writeText(clip).catch(() => {});
  edit.paste.disabled = !clip;
  edit.paste.title = pasteTitle();
  notice('コピーしました');
}
const pasteTitle = () => clip ? `ペースト: ${clip}` : 'ペースト (まだ何もコピーしていません)';

async function pasteKey() {
  if (!clip) return;
  const target = edit;
  acClose();
  const row = (label, binding) => el('div', {className: 'effect'}, el('em', {textContent: label}),
    el('div', {}, viz(binding), el('div', {className: 'meta', textContent: binding})));
  const yes = await confirmBox('このキーにペーストしますか？',
    el('div', {className: 'keys'}, baseCap(target.pos),
      el('span', {className: 'meta', textContent: `${state.layers[target.layer]} レイヤー · 位置 ${target.pos}`})),
    row('いまの動作', state.bindings[target.layer][target.pos]), row('ペースト後', clip));
  if (!yes || edit !== target) return target.input?.focus();
  edit.input.value = clip;
  edit.input.dispatchEvent(new Event('input', {bubbles: true}));
  acClose();
  markDirty();
  edit.slots.firstChild.focus();
  notice('ペーストしました。「保存」を押すと反映されます');
}

function openKey(layer, pos) {
  edit = {type: 'key', layer, pos, version};
  startEditor(`キーを編集`);
  edit.input = el('input', {value: state.bindings[layer][pos], spellcheck: false, autocomplete: 'off'});
  complete(edit.input, (text, caret) => bindingContext(text, caret, {smart: true}));
  edit.paste = el('button', {type: 'button', className: 'icon', title: pasteTitle(), disabled: !clip, onclick: pasteKey}, icon('paste'));
  editor.querySelector('.tools').prepend(
    el('button', {type: 'button', className: 'icon', title: 'このキーの動作をコピー', onclick: copyKey}, icon('copy')), edit.paste);
  edit.slots = el('div', {className: 'slots'});
  edit.input.addEventListener('input', drawSlots);
  drawSlots();
  const set = binding => () => {
    edit.input.value = binding;
    edit.input.dispatchEvent(new Event('input', {bubbles: true}));
    acClose();
  };
  editor.append(
    el('div', {className: 'keys'}, baseCap(pos),
      el('span', {className: 'meta', textContent: `${state.layers[layer]} レイヤー · 位置 ${pos}`})),
    edit.slots,
    el('details', {className: 'acc', open: localStorage.getItem('raw') === 'open',
                   ontoggle: e => localStorage.setItem('raw', e.target.open ? 'open' : 'closed')},
      el('summary', {textContent: 'バインディングを文字で直接入力'}),
      el('div', {className: 'acc-body'}, edit.input,
        el('div', {className: 'hint', textContent: 'tab や vol のようにキー名を打つと候補が出ます。Enter で保存。'}))));
  finishEditor(el('button', {textContent: '透過にする', title: '下のレイヤーのキーをそのまま使う (&trans)',
                             style: 'margin-left:auto', onclick: set('&trans')}));
  edit.slots.firstChild.focus();   // 入力欄ではなく「動作」の枠にフォーカスを置く
}

// ---- ノードの編集フォーム ----
// プロパティは生の文字列ではなく、種類に合った入力欄で編集する。そのノードで使える設定は最初から全部並べ、
// 何も入れなければ書かない (= ZMK の既定値)。使える設定はノードの種類 (compatible) で変わるので、そのつど作り直す。

const REQUIRED = ['compatible', '#binding-cells', '#sensor-binding-cells', 'bindings', 'key-positions', 'if-layers', 'then-layer'];
const FIELD_TYPES = {
  bindings: 'bindings', 'sensor-bindings': 'bindings', 'key-positions': 'positions',
  'hold-trigger-key-positions': 'numbers', layers: 'layers', 'if-layers': 'layers', 'then-layer': 'layer',
  mods: 'mods', 'keep-mods': 'mods', flavor: 'enum', compatible: 'enum', '#binding-cells': 'enum',
  '#sensor-binding-cells': 'enum', 'display-name': 'string',
};
// その入力欄で扱える書き方か (扱えない値は、壊さないよう生の文字列のまま編集する)
const FIELD_SHAPE = {
  number: /^<\s*\d+\s*>$/, numbers: /^<[\d\s]*>$/, layers: /^<[\d\s]*>$/, layer: /^<\s*\d+\s*>$/,
  mods: /^<\s*\(?\s*MOD_\w+(\s*\|\s*MOD_\w+)*\s*\)?\s*>$/, string: /^"[^"]*"$/, flag: /^$/,
};
// 種類ごとに決まっている、呼び出すときの引数の数 (#binding-cells)。種類から決まるので入力欄は出さない
const CELLS = {macro: 0, 'macro-one-param': 1, 'macro-two-param': 2, 'hold-tap': 2, 'tap-dance': 0, 'mod-morph': 0,
               'sticky-key': 1, 'sensor-rotate': 0, 'sensor-rotate-var': 2, 'caps-word': 0, 'key-repeat': 0};
const cellsFor = compatible => CELLS[compatible.replace(/"|zmk,behavior-/g, '').trim()];
const isCells = name => /^#(sensor-)?binding-cells$/.test(name);

function fieldInfo(section, name, value) {
  const known = (knownProps(section) || NODE_PROPS).find(([n]) => n === name);
  let type = FIELD_TYPES[name];
  if (type === 'positions' && section !== 'combos') type = 'numbers';
  if (isCells(name) && cellsFor(compatibleNow()) !== undefined) type = 'hidden';
  if (!type && known) type = known[1] === '' ? 'flag' : /^<\d+>$/.test(known[1]) ? 'number' : 'raw';
  if (!type) type = /^<\s*\d+\s*>$/.test(value) ? 'number' : 'raw';
  if (value && FIELD_SHAPE[type] && !FIELD_SHAPE[type].test(value)) type = 'raw';
  return {type, desc: (known?.[2] || '').replace(' (フラグ)', ''), fallback: known?.[1] || ''};
}

// 種類を変えたら、引数の数 (#binding-cells) もそれに合わせる
function syncCells() {
  const compatible = compatibleNow();
  const cells = cellsFor(compatible);
  if (cells === undefined) return;
  const want = compatible.includes('sensor-rotate') ? '#sensor-binding-cells' : '#binding-cells';
  edit.rows = edit.rows.filter(row => !isCells(row.name.value.trim()) || row.name.value.trim() === want);
  const row = edit.rows.find(r => r.name.value.trim() === want) || addProp(want, '');
  row.value.value = `<${cells}>`;
  row.skip = false;
}

// bindings に並べるものの決まり (数が決まっているか、引数なしで書くか、どう書き戻すか)
function bindingRules(section, name) {
  const compatible = compatibleNow();
  if (name === 'sensor-bindings') return {join: 'cell'};
  if (section === 'combos') return {fixed: ['押すと'], join: 'cell'};
  if (section === 'macros') return {join: 'macro', macro: true};
  if (compatible.includes('hold-tap')) return {fixed: ['長押し', 'タップ'], bare: true};
  if (compatible.includes('mod-morph')) return {fixed: ['そのまま', '修飾と一緒']};
  if (compatible.includes('sensor-rotate')) return {fixed: ['時計回り', '反時計回り'], bare: compatible.includes('-var')};
  if (compatible.includes('sticky-key')) return {fixed: ['動作'], bare: true};
  if (compatible.includes('tap-dance')) return {label: n => `${n + 1} 回`};
  return {};
}

// バインディング 1 つを、クリックで変えられる部品の並びにする
function tokenChips(input, opts, box) {
  const tokens = tokensOf(input.value);
  const head = tokens[0]?.text || '';
  const name = head.startsWith('&') ? head.slice(1) : '';
  const params = opts.bare ? [] : (name && paramsOf(name)) || [];
  const chip = (n, ...content) => el('button', {type: 'button', className: 'tok', title: 'クリックして選び直す',
    onclick: () => pickToken(n, input, i => box.children[i])}, ...content);
  return [
    chip(0, ...(head ? [el('code', {textContent: head}), ...(MACRO_SHORT[name] ? [el('small', {textContent: MACRO_SHORT[name]})] : [])]
      : [el('span', {className: 'ghost', textContent: '動作を選ぶ'})])),
    ...params.map((type, i) => chip(i + 1, tokens[i + 1]?.text === 'MACRO_PLACEHOLDER'
      ? el('span', {className: 'ghost', textContent: '‹マクロの引数›'}) : slotValue(type, tokens[i + 1]?.text))),
  ];
}

// バインディングの並び。1 行が 1 つのまとまりで、部品をクリックして選ぶ。
// 数が決まっていないもの (マクロなど) は、左のつまみをドラッグして順番を変えられる
function bindingsControl(row, section, set) {
  const rules = bindingRules(section, row.name.value.trim());
  const opts = {macro: !!rules.macro, bare: !!rules.bare, smart: section !== 'behaviors'};
  let items = row.skip ? [] : bindingList(row.value.value);
  if (rules.fixed && items.length > rules.fixed.length) return null;   // 想定外の形は生の文字列で編集する
  if (rules.fixed) items = rules.fixed.map((_, i) => items[i] || '');
  const list = el('div', {className: 'steps'});
  let dragged = null;
  const write = () => {
    const live = items.map(item => item.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const cells = live.map(item => `<${item}>`);
    set(rules.join === 'cell' ? `<${live.join(' ')}>`
      : rules.join !== 'macro' ? cells.join(', ')
      : live.join(' ').length <= 44 ? `<${live.join(' ')}>` : cells.join(',\n'), !live.length);
  };
  const render = () => {
    list.replaceChildren(...items.map((text, i) => {
      const input = el('input', {value: text, spellcheck: false, autocomplete: 'off', placeholder: opts.bare ? '&kp' : '&kp A'});
      const chips = el('span', {className: 'tokens'});
      const drawChips = () => chips.replaceChildren(...tokenChips(input, opts, chips));
      input.addEventListener('input', () => { items[i] = input.value; drawChips(); write(); });
      complete(input, (value, caret) => bindingContext(value, caret, opts));
      drawChips();
      const label = rules.fixed ? rules.fixed[i] : rules.label ? rules.label(i) : String(i + 1);
      const step = el('div', {className: 'step'});
      const grip = el('span', {className: 'grip', title: 'ドラッグして順番を変える', textContent: '⠿'});
      grip.onmousedown = () => { step.draggable = true; };
      step.ondragstart = e => {
        dragged = i;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', text);
        requestAnimationFrame(() => step.classList.add('dragging'));
      };
      step.ondragend = () => { dragged = null; render(); };
      step.ondragover = e => {
        if (dragged === null || dragged === i) return;
        e.preventDefault();
        const box = step.getBoundingClientRect();
        const after = e.clientY > box.top + box.height / 2;
        step.classList.toggle('drop-after', after);
        step.classList.toggle('drop-before', !after);
      };
      step.ondragleave = () => step.classList.remove('drop-after', 'drop-before');
      step.ondrop = e => {
        if (dragged === null) return;
        e.preventDefault();
        const after = step.classList.contains('drop-after');
        const [moved] = items.splice(dragged, 1);
        const at = i - (dragged < i ? 1 : 0) + (after ? 1 : 0);
        items.splice(at, 0, moved);
        dragged = null;
        render();
        write();
      };
      step.append(
        ...(rules.fixed ? [] : [grip]), el('em', {textContent: label}), chips,
        el('button', {type: 'button', className: 'icon quiet', textContent: '✎', title: '文字で直接入力する',
          onclick: () => { step.classList.toggle('raw'); if (step.classList.contains('raw')) input.focus(); }}),
        ...(rules.fixed ? [] : [el('button', {type: 'button', className: 'icon quiet', textContent: '×', title: 'この行を削除',
          onclick: () => { items.splice(i, 1); render(); write(); }})]),
        input);
      return step;
    }));
  };
  render();
  // マクロは、全体として何がどの順で押されるかも出す
  row.preview = rules.macro ? el('div', {className: 'preview'}) : null;
  return el('div', {}, list,
    ...(rules.fixed ? [] : [el('button', {type: 'button', className: 'more', textContent: '＋ 追加',
      onclick: () => { items.push(''); render(); list.lastChild.querySelector('.tok').click(); }})]),
    ...(row.preview ? [row.preview] : []));
}

// いくつかの中から選んで並べる (レイヤー、修飾キー)。emptyLabel があれば 1 つも選ばなくてよく、
// 先頭に全解除のチェックボックスを出す
function togglesControl(options, picked, onchange, emptyLabel) {
  const box = el('div', {className: 'toggles'});
  const set = next => {
    picked = options.map(([value]) => value).filter(value => next.includes(value));
    render();
    onchange(picked);
  };
  const render = () => box.replaceChildren(
    // チェックの入った箱。カーソルを載せるとチェックが外れて見え、押すと全部の選択を外す
    ...(emptyLabel ? [el('button', {type: 'button', className: 'clear', disabled: !picked.length,
      title: picked.length ? 'すべての選択を外す' : '', onclick: () => set([])}, el('span', {className: 'box'}, icon('check')))] : []),
    ...options.map(([value, label, title]) => el('button', {
      type: 'button', className: picked.includes(value) ? 'on' : '', title: title || '',
      onclick: () => {
        if (!emptyLabel && picked.includes(value) && picked.length === 1) return;   // 空にできないものは最後の 1 つを残す
        set(picked.includes(value) ? picked.filter(v => v !== value) : [...picked, value]);
      },
    }, label)),
    ...(emptyLabel && !picked.length ? [el('span', {className: 'empty-note', textContent: emptyLabel})] : []));
  render();
  return box;
}

// 一覧から 1 つ選ぶ。少なければ全部並べ、多ければ選んだものだけ見せて、クリックで一覧を開く
//   options: [{value, title, desc}]
function choiceControl(options, value, onchange) {
  if (!options.some(option => option.value === value)) options = [...options, {value, title: value.replace(/"/g, '') || '未設定'}];
  const many = options.length > 4;
  const box = el('div', {className: 'choices'});
  let open = !many;
  const render = () => {
    box.classList.toggle('folded', many && !open);
    box.replaceChildren(...(open ? options : options.filter(option => option.value === value)).map(option => el('button', {
      type: 'button', className: option.value === value ? 'choice on' : 'choice',
      title: many && !open ? 'クリックして選び直す' : '',
      onclick: () => {
        if (many && !open) { open = true; return render(); }
        const changed = option.value !== value;
        value = option.value;
        open = !many;
        render();
        if (changed) onchange(value);
      },
    }, el('span', {className: 'radio'}), el('b', {textContent: option.title}),
       ...(option.desc ? [el('small', {textContent: option.desc})] : []))));
  };
  render();
  return box;
}

// プロパティ 1 つ分の入力欄。row.value (画面には出さない textarea) に書き戻す。
// row.skip が true のプロパティは保存しない (= 既定値のまま)
function fieldFor(row, section) {
  const name = row.name.value.trim();
  const value = row.skip ? '' : row.value.value.trim();
  const info = fieldInfo(section, name, value);
  const required = REQUIRED.includes(name);
  let box = null;
  const set = (text, unset = false) => {
    row.value.value = text;
    row.skip = !required && unset;
    box?.classList.toggle('unset', row.skip);
    paint();
    checkProps();
  };
  const drop = () => { edit.rows = edit.rows.filter(r => r !== row); renderFields(); };
  row.preview = null;

  if (info.type === 'positions' || info.type === 'hidden') return null;   // 専用の欄がある / 種類から決まる
  if (row.custom || !name) {
    // 名前から自分で入力するプロパティ
    fit(row.value);
    row.value.oninput = () => { fit(row.value); paint(); checkProps(); };
    row.name.oninput = checkProps;
    row.name.onchange = () => { row.custom = !(knownProps(section) || NODE_PROPS).some(([n]) => n === row.name.value.trim()); renderFields(); };
    return el('div', {className: 'prop'}, row.name, row.value,
      el('button', {type: 'button', className: 'icon', textContent: '×', title: 'このプロパティを削除', onclick: drop}));
  }

  let inline = null, block = null;
  const layerOptions = state.layers.map((layer, i) => [String(i), `${i} ${layer}`]);
  if (info.type === 'number') {
    const input = el('input', {type: 'number', min: 0, value: value.replace(/\D/g, ''),
                               placeholder: required ? '' : '既定'});
    input.oninput = () => input.value === '' && !required ? set('', true) : set(`<${input.value || 0}>`);
    inline = el('span', {className: 'ctl'}, input, name.endsWith('-ms') ? 'ms' : '');
  } else if (info.type === 'flag') {
    const toggle = el('button', {type: 'button', className: row.skip ? 'switch' : 'switch on', title: 'オン / オフ'});
    toggle.onclick = () => { set('', !row.skip); toggle.classList.toggle('on', !row.skip); };
    inline = toggle;
  } else if (info.type === 'enum' || info.type === 'layer') {
    const split = text => { const at = text.indexOf(': '); return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 2)]; };
    const source = {flavor: ENUMS.flavor, compatible: COMPATIBLES[section], '#binding-cells': ENUMS.cells,
                    '#sensor-binding-cells': ENUMS.cells}[name] || [];
    let options = info.type === 'layer' ? layerOptions.map(([v, label]) => ({value: `<${v}>`, title: label}))
      : name === 'compatible' ? source.map(o => ({value: o.names[0], title: split(o.desc)[0], desc: split(o.desc)[1]}))
      : source.map(o => ({value: o.names[0], title: o.names[0].replace(/"/g, ''), desc: o.desc}));
    if (!required) options = [{value: '', title: '指定しない', desc: '既定のまま'}, ...options];
    block = choiceControl(options, info.type === 'layer' && value ? `<${value.replace(/\D/g, '')}>` : value, picked => {
      picked === '' ? set('', true) : set(picked);
      if (name === 'compatible') { syncCells(); renderFields(); }
    });
    if (name === 'compatible') {   // 引数の数は種類から決まるので、呼び出し方として見せる
      const cells = cellsFor(value);
      const call = '&' + (edit.label.value || edit.name.value || 'name') + ['', ' ‹引数1›', ' ‹引数1› ‹引数2›'][cells || 0];
      if (cells !== undefined) block = el('div', {}, block, el('div', {className: 'call'}, 'キーに割り当てるときの書き方', el('code', {textContent: call})));
    }
  } else if (info.type === 'layers') {
    const empty = required ? '' : name === 'layers' ? '未選択 = 全レイヤーで有効' : '未選択';
    block = togglesControl(layerOptions, value.match(/\d+/g) || [], picked => set(`<${picked.join(' ')}>`, !picked.length), empty);
  } else if (info.type === 'mods') {
    const mods = ENUMS.mods.map(mod => [mod.names[0], `${mod.mark} ${mod.desc}`]);
    block = togglesControl(mods, value.match(/MOD_\w+/g) || [], picked => set(`<(${picked.join('|')})>`, !picked.length), '未選択');
  } else if (info.type === 'string' || info.type === 'numbers') {
    const text = el('input', {value: value.slice(1, -1).trim(), spellcheck: false,
                              placeholder: info.type === 'numbers' ? 'キーの位置 (例: 0 1 2)' : '未設定'});
    text.oninput = () => !text.value.trim() ? set('', true)
      : set(info.type === 'string' ? `"${text.value.replace(/"/g, '')}"` : `<${text.value.trim()}>`);
    block = text;
  } else if (info.type === 'bindings') {
    block = bindingsControl(row, section, set);
  }
  if (!inline && !block) {   // 生の文字列で編集する
    fit(row.value);
    row.value.oninput = () => { fit(row.value); set(row.value.value, !row.value.value.trim()); };
    block = row.value;
  }
  box = el('div', {className: row.skip ? 'field unset' : 'field'},
    el('div', {className: 'field-head'}, el('div', {}, el('b', {textContent: info.desc || name}),
      ...(info.desc ? [el('code', {textContent: name})] : [])), ...(inline ? [inline] : [])),
    ...(block ? [block] : []));
  return box;
}

// いまのノードの種類に合わせて入力欄を作り直す
function renderFields() {
  const section = edit.section;
  acClose();
  // まだ設定していない項目も、入力欄だけ出しておく (何も入れなければ保存しない)
  edit.rows = edit.rows.filter(row => !(row.auto && row.skip));
  const taken = edit.rows.map(row => row.name.value.trim());
  for (const [name] of knownProps(section) || NODE_PROPS) {
    if (taken.includes(name)) continue;
    Object.assign(addProp(name, ''), {auto: true, skip: true});
  }
  const set = [], unset = [];
  for (const row of edit.rows) {
    const later = row.auto && row.skip;
    row.box = fieldFor(row, section);
    if (row.box) (later ? unset : set).push(row.box);
  }
  edit.props.replaceChildren(...set,
    ...(unset.length ? [el('div', {className: 'divider', textContent: 'そのほかの設定 (何も入れなければ既定値のまま)'}), ...unset] : []),
    el('button', {type: 'button', className: 'more', textContent: '＋ 一覧にないプロパティを自分で入力', onclick: () => {
      const row = addProp('', '');
      row.custom = true;
      renderFields();
      row.name.focus();
    }}));
  paint();
  checkProps();
}

function openNode(section, index) {
  const isNew = index < 0;
  const source = isNew ? null : state.sections[section][index];
  edit = {type: 'node', section, index, version, rows: [], picking: section === 'combos' && isNew};
  startEditor(isNew ? `${TITLES[section]}を追加` : `${TITLES[section]}: ${source.label || source.name}`);
  if (section === 'combos' && !isNew && !layerGroups()[activeLayer]?.querySelector('g.combopos-' + index)) {
    const box = map.querySelector('g.combopos-' + index);
    if (box) showLayer(layerGroups().indexOf(layerOf(box)));
  }

  if (source?.note) editor.append(el('div', {className: 'note-text', textContent: source.note}));
  edit.props = el('div', {className: 'fields'});
  const fill = props => {
    edit.rows = [];
    props.forEach(([name, value]) => addProp(name, value));
    renderFields();
  };
  const template = TEMPLATES[section];
  if (isNew && template.length > 1) {
    editor.append(el('label', {textContent: '種類'}),
      choiceControl(template.map(([title], i) => ({value: String(i), title})), '0', picked => fill(template[+picked][2])));
  }

  edit.name = el('input', {value: source?.name || '', placeholder: 'my_name', spellcheck: false});
  edit.label = el('input', {value: source?.label || '', spellcheck: false});
  const withLabel = isNew ? template[0][1] : !!source.label || section === 'macros' || section === 'behaviors';
  if (withLabel) {
    if (isNew) edit.name.oninput = () => { edit.label.value = edit.name.value; };
    editor.append(el('div', {className: 'names'},
      el('div', {}, el('label', {textContent: '名前'}), edit.name),
      el('div', {}, el('label', {textContent: 'ラベル (&ラベル で呼び出す)'}), edit.label)));
  } else {
    editor.append(el('label', {textContent: '名前'}), edit.name);
  }

  if (section === 'combos') {
    edit.chips = el('div');
    edit.pick = el('button', {onclick: () => { edit.picking = !edit.picking; paint(); }});
    editor.append(el('label', {textContent: '同時に押すキー'}),
                  el('div', {className: 'pickrow'}, edit.chips, edit.pick));
  }
  editor.append(el('label', {textContent: '設定'}), edit.props);
  // 新しいコンボは、いま見ているレイヤーで有効にしておく
  const initial = section === 'combos'
    ? template[0][2].map(([name, value]) => [name, name === 'layers' ? `<${activeLayer}>` : value])
    : template[0][2];
  fill(isNew ? initial : source.props);

  const extra = [];
  if (section === 'keymap') {
    editor.append(el('div', {className: 'hint', textContent:
      'キーの割り当ては図のキーをクリックして編集します。レイヤーを追加・削除しても、' +
      '&mo 3 や layers = <0> のようなレイヤー番号の参照は自動では変わりません。'}));
  }
  if (!isNew) {
    const remove = el('button', {className: 'danger', textContent: '削除'});
    remove.onclick = () => {
      if (remove.dataset.armed) return send({op: 'node-delete', section, index});
      remove.dataset.armed = '1';
      remove.textContent = '本当に削除する';
    };
    extra.push(remove);
  }
  finishEditor(...extra);
  edit.name.focus();
}

// プロパティ 1 つ分の入れ物を足す (画面への反映は renderFields)
function addProp(name, value) {
  const row = {
    name: el('input', {value: name, placeholder: '名前', spellcheck: false, autocomplete: 'off'}),
    value: el('textarea', {value, spellcheck: false}),
  };
  const section = edit.section;
  complete(row.name, (text, caret) => propNameContext(section, row, text), {onFocus: true});
  complete(row.value, (text, caret) => propValueContext(section, row, text, caret));
  edit.rows.push(row);
  return row;
}

// このノードで使えないプロパティ名 (打ち間違いなど) に印を付ける
function checkProps() {
  const known = knownProps(edit.section)?.map(([name]) => name);
  for (const row of edit.rows) {
    const name = row.name.value.trim();
    row.box?.classList.toggle('warn', !!known && !!name && !known.includes(name));
  }
  // bindings の内容を図解する (マクロや Hold-Tap は、ほかのプロパティも見て中身を展開する)
  const props = Object.fromEntries(edit.rows.filter(row => !row.skip).map(row => [row.name.value.trim(), row.value.value]));
  const whole = ['macros', 'behaviors'].includes(edit.section);
  for (const row of edit.rows) {
    const name = row.name.value.trim();
    if (!row.preview) continue;
    if (!/^(sensor-)?bindings$/.test(name) || !row.value.value.replace(/[<>,\s]/g, '')) row.preview.replaceChildren();
    else if (whole) row.preview.replaceChildren(vizOf(() => defAct(edit.section, props) || {t: 'ghost', text: ''}));
    else row.preview.replaceChildren(viz(row.value.value));
  }
}

const positionRow = () => edit.rows.find(row => row.name.value.trim() === 'key-positions');
const positions = () => (positionRow()?.value.value.match(/\d+/g) || []).map(Number);
function setPositions(next) {
  const row = positionRow();
  (row || addProp('key-positions', '')).value.value = `<${next.join(' ')}>`;
  if (!row) renderFields();
  paint();
}

function closeEditor() {
  acClose();
  edit = null;
  editor.hidden = true;
  browser.hidden = false;
  if (activeTab === 'keymap') renderList();   // 表示中のレイヤーの印を付け直す
  paint();
}

// 編集中の対象を図の上に示す
function paint() {
  markDirty();
  if (edit) map.classList.remove('dim');
  $('combo-open').classList.toggle('on', !!edit?.picking);
  for (const node of map.querySelectorAll('.sel')) node.classList.remove('sel');
  map.classList.toggle('picking', !!edit?.picking);
  $('pickbar').hidden = !edit?.picking;
  if (!edit) return;
  if (edit.type === 'key') {
    layerGroups()[edit.layer]?.querySelector('g.keypos-' + edit.pos)?.classList.add('sel');
  } else if (edit.section === 'combos') {
    const now = positions();
    for (const p of now)
      for (const node of map.querySelectorAll('g.keypos-' + p)) node.classList.add('sel');
    for (const node of map.querySelectorAll('g.combopos-' + edit.index)) node.classList.add('sel');
    edit.chips.replaceChildren(now.length ? keyChips(now) : el('span', {className: 'meta', textContent: '(未選択)'}));
    edit.pick.textContent = edit.picking ? '選択を終了' : now.length ? 'キーを選び直す' : 'キーを選ぶ';
    edit.pick.classList.toggle('primary', edit.picking);
    $('pick-count').textContent = `図のキーをクリックして追加・解除 · ${now.length} 個選択中`;
  }
}

function save() {
  if (edit.type === 'key')
    return send({op: 'key', layer: edit.layer, pos: edit.pos, binding: edit.input.value});
  return send({
    op: 'node-save', section: edit.section, index: edit.index,
    name: edit.name.value, label: edit.label.value,
    props: edit.rows.filter(row => row.name.value.trim() && !row.skip).map(row => [row.name.value, row.value.value]),
  });
}

async function send(request) {
  const target = edit;
  let result;
  try {
    result = await (await fetch('/edit', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...request, version: target.version}),
    })).json();
  } catch {
    result = {error: 'サーバーに接続できません'};
  }
  if (result.error) {
    target.message.textContent = result.error;
    target.message.className = 'alert';
    target.message.style.display = 'block';
    return false;
  }
  // レイヤーを動かしたり足したりしたら、そのレイヤーを表示し続ける
  const added = request.op === 'node-save' && request.index < 0;
  if (request.section === 'keymap') {
    if (request.op === 'node-move') activeLayer = request.index + request.delta;
    if (added) activeLayer = Infinity;
  }
  if (request.op === 'node-delete' || (added && request.section === 'keymap')) {
    closeEditor();
    refresh();
    return true;
  }
  // 保存したあとも、選択していたものの編集画面を開いたままにする
  await refresh();
  if (edit !== target) return true;   // 待っている間に別のものを開いた
  const index = added ? (state.sections?.[request.section] || []).length - 1
    : request.op === 'node-move' ? request.index + request.delta : request.index;
  if (!state.editable) closeEditor();
  else if (request.op === 'key' && state.bindings[target.layer]?.[target.pos] !== undefined) openKey(target.layer, target.pos);
  else if (request.op !== 'key' && state.sections[request.section]?.[index]) openNode(request.section, index);
  else closeEditor();
  if (edit) notice('保存しました');
  return true;
}

function notice(text) {
  const message = edit.message;
  message.textContent = '✓ ' + text;
  message.className = 'alert ok';
  message.style.display = 'block';
  setTimeout(() => { message.style.display = 'none'; }, 2500);
}

// ---- 描画と自動更新 ----

function showLayer(index) {
  const groups = layerGroups();
  activeLayer = Math.max(0, Math.min(index, groups.length - 1));
  groups.forEach((group, i) => { group.style.display = i === activeLayer ? '' : 'none'; });
  const group = groups[activeLayer];
  const svg = map.querySelector('svg');
  if (group && svg) {
    // キーからはみ出す長い文字 (GESTURE_A など) は幅に収まるよう詰める
    for (const text of group.querySelectorAll('g.key text')) {
      if (text.children.length > 1 || text.getComputedTextLength() <= 48) continue;
      text.setAttribute('textLength', 48);
      text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    }
    // 表示中のレイヤーだけが収まるように切り出す
    const box = group.getBBox();
    const [dx, dy] = (group.getAttribute('transform').match(/-?[\d.]+/g) || [0, 0]).map(Number);
    svg.setAttribute('viewBox', `${box.x + dx - 8} ${box.y + dy - 8} ${box.width + 16} ${box.height + 20}`);
    svg.removeAttribute('width');
    svg.removeAttribute('height');
  }
  const assigned = keys => keys.filter(binding => binding !== '&trans' && binding !== '&none').length;
  const card = (name, i) => el('button', {
    className: i === activeLayer ? 'layer-card on' : 'layer-card',
    onclick: () => { $('layer-menu').hidden = true; showLayer(i); },
  }, el('i', {textContent: i}), el('b', {textContent: name}),
     el('small', {textContent: state.bindings ? `${assigned(state.bindings[i])} キーを割り当て` : `レイヤー ${i}`}));
  $('rail').replaceChildren(
    ...state.layers.map((name, i) => el('button', {className: i === activeLayer ? 'rail-tab on' : 'rail-tab', title: name,
      onclick: () => showLayer(i)}, el('i', {textContent: i}), el('span', {textContent: name}))),
    ...(state.editable ? [el('button', {className: 'rail-tab add', textContent: '＋ レイヤーを追加',
      onclick: () => go(() => openNode('keymap', -1))})] : []));
  $('layer-button').replaceChildren(el('i', {textContent: activeLayer}), state.layers[activeLayer] || '');
  $('layer-menu').replaceChildren(
    ...state.layers.map(card),
    ...(state.editable ? [el('button', {className: 'layer-card add', textContent: '＋ レイヤーを追加',
      onclick: () => { $('layer-menu').hidden = true; go(() => openNode('keymap', -1)); }})] : []));
  $('combo-open').hidden = !state.editable;
  paint();
  if (activeTab === 'keymap' && !browser.hidden) renderList();   // 表示中のレイヤーの印を付け直す
}

$('layer-button').onclick = () => { $('layer-menu').hidden = !$('layer-menu').hidden; };
addEventListener('click', e => { if (!e.target.closest('.picker')) $('layer-menu').hidden = true; });
addEventListener('keydown', e => { if (e.key === 'Escape') $('layer-menu').hidden = true; });
$('theme').onclick = e => {
  const theme = e.target.dataset.set;
  if (!theme) return;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('theme', theme);
};

// コンボ設定: 新しいコンボを作る。図のキーをクリックして、同時に押すキーをいくつでも選べる
// (キーを編集中なら、そのキーを最初の 1 つとして選んでおく)
$('combo-open').onclick = () => {
  if (edit?.type === 'node' && edit.section === 'combos') {
    if (edit.picking) return go(closeEditor);   // コンボモード中にもう一度押したら、コンボモードをやめる
    edit.picking = true;   // コンボを編集中なら、そのキーを選び直す
    return paint();
  }
  const seed = edit?.type === 'key' && edit.layer === activeLayer ? [edit.pos] : [];
  go(() => {
    activeTab = 'combos';
    renderList();
    openNode('combos', -1);
    if (seed.length) setPositions(seed);
  });
};

// 右パネルの幅 (全体に対する割合) を境目のドラッグで変える。ダブルクリックで 7:3 に戻す
const split = $('split'), mainEl = document.querySelector('main');
let sideRatio = +localStorage.getItem('side') || 0.3;   // 右パネルの幅 (既定は 7:3)
let railOpen = localStorage.getItem('rail') === 'open';
const mainWidth = () => {
  const pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  return mainEl.getBoundingClientRect().width - pad * 2 - 16;
};
function layoutSide() {
  let side = Math.max(0.18, Math.min(0.7, sideRatio));
  // レイヤー一覧を開いているあいだは、そのぶん右パネルを詰めてキー配置の幅を保つ
  // (ただし右パネルが狭くなりすぎないよう、340px は残す)
  if (railOpen && mainWidth() > 0) side = Math.max(Math.min(side, 340 / mainWidth()), side - 190 / mainWidth());
  mainEl.style.gridTemplateColumns = `minmax(0, ${1 - side}fr) 16px minmax(0, ${side}fr)`;
}
function setRail(open) {
  railOpen = open;
  localStorage.setItem('rail', open ? 'open' : 'closed');
  $('rail').hidden = !open;
  $('rail-toggle').classList.toggle('on', open);
  layoutSide();
}
$('rail-toggle').append(icon('menu'));
$('rail-toggle').onclick = () => setRail(!railOpen);
setRail(railOpen);
addEventListener('resize', layoutSide);
split.onpointerdown = e => {
  split.setPointerCapture(e.pointerId);
  split.classList.add('drag');
  acClose();
};
split.onpointermove = e => {
  if (!split.classList.contains('drag')) return;
  const box = mainEl.getBoundingClientRect(), pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  // レイヤー一覧のぶん詰めて表示しているので、保存する割合には足し戻す
  const shown = (box.right - pad - e.clientX - 8) / mainWidth();
  sideRatio = Math.max(0.18, Math.min(0.7, shown + (railOpen ? 190 / mainWidth() : 0)));
  localStorage.setItem('side', sideRatio);
  layoutSide();
};
split.onpointerup = split.onpointercancel = () => split.classList.remove('drag');
split.ondblclick = () => { localStorage.removeItem('side'); sideRatio = 0.3; layoutSide(); };

function renderList() {
  const sections = ['combos', 'macros', 'behaviors', 'conditional_layers', 'keymap'];
  const count = section => section === 'combos' ? state.combos.length : (state.sections?.[section] || []).length;
  $('tabs').replaceChildren(
    ...sections.map(section => el('button', {
      className: section === activeTab ? 'on' : '', onclick: () => { activeTab = section; renderList(); },
    }, section === 'conditional_layers' ? '条件付き' : TITLES[section], el('small', {textContent: count(section)}))),
    ...(state.editable ? [el('button', {className: 'add', textContent: '＋ 追加', onclick: () => openNode(activeTab, -1)})] : []));

  let rows;
  if (activeTab === 'combos') {
    rows = state.combos.map((c, i) => {
      const all = c.layers.length === state.layers.length;
      const meta = [c.name, all ? '全レイヤー' : c.layers.join(', ')];
      return el('li', {
        onmouseenter: () => edit || highlight([i], true),
        onmouseleave: () => edit || clear(),
        onclick: () => state.editable && openNode('combos', i),
      }, keyChips(c.positions, comboOut(c)), el('div', {className: 'meta', textContent: meta.filter(Boolean).join(' · ')}));
    });
  } else if (activeTab === 'keymap') {
    // レイヤーの設定 (名前、エンコーダーの動作、追加と削除)。クリックでそのレイヤーを表示して設定を開く
    rows = (state.sections?.keymap || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const used = (state.bindings?.[i] || []).filter(binding => binding !== '&trans' && binding !== '&none').length;
      return el('li', {className: i === activeLayer ? 'layer-row cur' : 'layer-row', onclick: () => { showLayer(i); openNode('keymap', i); }},
        el('span', {className: 'out'}, el('i', {textContent: i}), state.layers[i] || node.name),
        ...(node.note ? [el('div', {className: 'note-text', textContent: node.note})] : []),
        ...(props['sensor-bindings'] ? [el('div', {className: 'keys'}, el('span', {className: 'meta', textContent: 'エンコーダー'}), viz(props['sensor-bindings']))] : []),
        el('div', {className: 'meta', textContent: `${node.name} · ${used} キーを割り当て`}));
    });
  } else {
    rows = (state.sections?.[activeTab] || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const kind = (props.compatible || '').replace(/"|zmk,(behavior-)?/g, '');
      const detail = (props.bindings || Object.entries(props).map(([k, v]) => `${k} = ${v}`).join('; ')).replace(/\s+/g, ' ');
      const shown = ['macros', 'behaviors'].includes(activeTab) ? vizOf(() => defAct(activeTab, props) || {t: 'ghost', text: ''}) : '';
      return el('li', {onclick: () => openNode(activeTab, i)},
        el('span', {className: 'out', textContent: node.label ? '&' + node.label : node.name}),
        ...(node.note ? [el('div', {className: 'note-text', textContent: node.note})] : []), shown,
        el('div', {className: 'meta', textContent: shown ? kind : [kind, detail].filter(Boolean).join(' · ')}));
    });
  }
  if (!rows.length) rows = [el('li', {className: 'empty', textContent: 'まだありません。'})];
  list.replaceChildren(...rows);
}

function render() {
  map.innerHTML = state.svg;
  map.classList.toggle('editable', !!state.editable);
  for (const text of map.querySelectorAll('text.tap, text.hold'))
    if (!text.children.length && SYMBOLS.test(text.textContent)) text.classList.add('sym');
  countUsage();
  if (state.bindings) {
    layerGroups().forEach((group, layer) => {
      for (const key of group.querySelectorAll('g.key'))
        key.classList.add('b-' + kindOf(state.bindings[layer][numberIn(key, 'keypos')]));
    });
  }
  renderList();
  showLayer(activeLayer);
  showInfo();
}

async function refresh() {
  try {
    const next = await (await fetch('/state?v=' + version)).json();
    statusEl.classList.remove('down');
    if (boot && next.boot !== boot) return location.reload();
    boot = next.boot;
    if (next.version !== version) {
      version = next.version;
      if (next.svg) { state = next; render(); }
      const problem = next.error ? '描画エラー (直前の図を表示中): ' + next.error : next.note;
      errorEl.style.display = problem ? 'block' : 'none';
      errorEl.textContent = problem || '';
      statusEl.textContent = 'ファイルを監視中 · 更新 ' + new Date().toLocaleTimeString();
      statusEl.classList.add('flash');
      setTimeout(() => statusEl.classList.remove('flash'), 900);
    }
  } catch {
    statusEl.classList.add('down');
    statusEl.textContent = 'サーバーに接続できません';
  }
}

(async function loop() {
  await refresh();
  setTimeout(loop, 1000);
})();
</script>
</body>
</html>
"""


def tailscale_address():
    """この Mac の Tailscale の IPv4 アドレスと名前。Tailscale が動いていなければ None。"""
    exe = shutil.which("tailscale") or "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    try:
        out = subprocess.run([exe, "status", "--json"], capture_output=True, text=True, timeout=5).stdout
        status = json.loads(out)
        me = status["Self"]
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None
    ips = [ip for ip in me.get("TailscaleIPs") or [] if "." in ip]
    if status.get("BackendState") != "Running" or not ips:
        return None
    full = (me.get("DNSName") or "").rstrip(".")
    names = [name for name in (full, full.split(".")[0]) if name]
    return ips[0], names


def serve_tailnet(port):
    """Tailscale のアドレスでも待ち受ける (tailnet の中からだけ届く)。

    起動時に Tailscale が止まっていても、あとでオンになったら待ち受けを始める。
    """
    while True:
        found = tailscale_address()
        if found:
            ip, names = found
            try:
                server = ThreadingHTTPServer((ip, port), Handler)
            except OSError as exc:
                print(f"Tailscale ({ip}) で待ち受けできません: {exc}")
            else:
                Handler.hosts.update(f"{host}:{port}" for host in (ip, *names))
                print(f"Tailscale: http://{(names or [ip])[0]}:{port}/ (または http://{ip}:{port}/) でも表示中")
                server.serve_forever()
        time.sleep(10)


def main():
    parser = argparse.ArgumentParser(description="ZMK キーマップのライブプレビュー兼エディタ")
    parser.add_argument("repo", nargs="?", default=".", help="zmk-config のパス (既定: カレントディレクトリ)")
    parser.add_argument("--keymap", help=".keymap のパス (既定: <repo>/config/*.keymap)")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-open", action="store_true", help="ブラウザを自動で開かない")
    parser.add_argument("--no-tailscale", action="store_true", help="Tailscale からのアクセスを受け付けない")
    args = parser.parse_args()

    locate(args.repo, args.keymap)
    bootstrap()
    sys.stdout.reconfigure(line_buffering=True)
    STATE.current()
    Handler.hosts = {f"127.0.0.1:{args.port}", f"localhost:{args.port}"}
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    threading.Thread(target=restart_on_change, daemon=True).start()
    if not args.no_tailscale:
        threading.Thread(target=serve_tailnet, args=(args.port,), daemon=True).start()
    url = f"http://127.0.0.1:{args.port}/"
    print(f"{url} で表示中 (Ctrl+C で終了)")
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
