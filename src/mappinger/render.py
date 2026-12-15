"""対象の zmk-config を見つけて keymap-drawer で描画し、編集を書き戻す。"""
import re
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path

import yaml

from .dts import EditError, apply_edit, read_source


@dataclass(frozen=True)
class Target:
    """編集する .keymap と、その隣のレイアウト・設定ファイル。"""

    root: Path
    keymap: Path
    layout: Path
    config: Path

    @property
    def watched(self):
        return (self.keymap, self.layout, self.config)

    @property
    def name(self):
        return self.keymap.stem

    @property
    def shown_path(self):
        try:
            return str(self.keymap.relative_to(self.root))
        except ValueError:
            return str(self.keymap)

    def read(self):
        return self.keymap.read_bytes().decode("utf-8")

    def write(self, text):
        self.keymap.write_bytes(text.encode("utf-8"))


class TargetError(Exception):
    pass


def locate(repo, keymap=None):
    """zmk-config のパスから Target を決める。見つからなければ TargetError。"""
    root = Path(repo).resolve()
    if keymap:
        keymap = Path(keymap).resolve()
        if not keymap.is_file():
            raise TargetError(f"{keymap} がありません")
    else:
        found = sorted((root / "config").glob("*.keymap"))
        if not found:
            raise TargetError(
                f"{root / 'config'} に .keymap がありません。zmk-config のパスを引数で指定してください"
            )
        if len(found) > 1:
            names = ", ".join(p.name for p in found)
            raise TargetError(f".keymap が複数あります ({names})。--keymap で指定してください")
        keymap = found[0]
    layout = keymap.with_suffix(".json")
    if not layout.is_file():
        raise TargetError(f"レイアウト {layout} がありません")
    return Target(root, keymap, layout, root / "keymap_drawer.config.yaml")


def run_keymap(*args, stdin=None):
    """keymap-drawer を、いま動いている Python と同じ環境で実行する。"""
    result = subprocess.run(
        [sys.executable, "-m", "keymap_drawer", *args], input=stdin, capture_output=True, text=True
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


def build(target):
    config = ["-c", str(target.config)] if target.config.exists() else []
    data = yaml.safe_load(run_keymap(*config, "parse", "-z", str(target.keymap)))
    layers = list(data["layers"])
    macros = one_param_macros(target.read())
    settings = (yaml.safe_load(target.config.read_text("utf-8")) or {}) if target.config.exists() else {}
    names = (settings.get("parse_config") or {}).get("zmk_keycode_map") or {}
    for name in layers:
        data["layers"][name] = [tidy(key, macros, names) for key in data["layers"][name]]
    tidied = yaml.safe_dump(data, allow_unicode=True, sort_keys=False)
    svg = run_keymap(*config, "draw", "-", "-j", str(target.layout), stdin=tidied)
    base = [legend(key) for key in data["layers"][layers[0]]]
    drawn = data.get("combos") or []

    # 自前で読んだ内容が keymap-drawer の解釈と食い違うときは、
    # 間違った場所を書き換えないよう編集を無効にする
    source, note = None, None
    try:
        source = read_source(target.read())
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
    def __init__(self, target):
        self.target = target
        self.lock = threading.RLock()
        self.stamp = None
        self.version = 0
        self.payload = {"svg": "", "combos": [], "layers": [], "base": [], "editable": False}
        self.error = None

    def current(self):
        """監視対象が変わっていたら再描画して、最新の状態を返す。"""
        with self.lock:
            stamp = tuple(p.stat().st_mtime_ns if p.exists() else 0 for p in self.target.watched)
            if stamp != self.stamp:
                self.stamp = stamp
                self.version += 1
                try:
                    self.payload = build(self.target)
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
            old = self.target.read()
            try:
                new = apply_edit(old, request, len(state["base"]))
            except EditError as exc:
                return {"error": str(exc)}
            if new == old:
                return {"ok": True}
            self.target.write(new)
            state = self.current()
            if state["error"] or not state["editable"]:
                reason = state["error"] or state["note"]
                self.target.write(old)
                self.current()
                return {"error": f"描画できなくなるため元に戻しました: {reason}"}
            print(f"書き込みました: {request.get('op')}")
            return {"ok": True}
