""".keymap (devicetree) の読み書き。

整形やコメントを壊さないよう、変更があった箇所の文字列だけを差し替える。
ここにある関数はすべて「文字列を受け取って文字列を返す」だけで、ファイルには触らない。
"""
import re
from collections import namedtuple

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


def block_start(text, node):
    """ノードの説明として読むコメント (node_note と同じ範囲) まで含めた、ノードの先頭行の位置。

    ノードが行の途中から始まるときは None。
    """
    at = line_start(text, node.start)
    if text[at : node.start].strip():
        return None
    lines = text[:at].split("\n")[:-1]
    end = len(lines)
    while end and not lines[end - 1].strip():
        end -= 1
    first = end
    while first and lines[first - 1].strip().startswith("//"):
        first -= 1
    if first == end:
        return at
    return at - sum(len(line) + 1 for line in lines[first:])


def node_delete(text, section, index):
    node = section_nodes(mask(text), section)[index]
    a = block_start(text, node)
    if a is None:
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
    # 説明のコメントはノードと一緒に動かす
    a, b = block_start(text, first), block_start(text, second)
    if a is None or b is None or b < first.end:
        a, b = first.start, second.start
    return text[:a] + text[b : second.end] + text[first.end : b] + text[a : first.end] + text[second.end :]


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
