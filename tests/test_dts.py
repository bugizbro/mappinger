"""dts.py は利用者の .keymap を書き換えるので、変更箇所以外を 1 文字も壊さないことを確かめる。"""
import pytest

from mappinger.dts import EditError, apply_edit, clean_binding, mask, read_source

KEYMAP = """\
#include <behaviors.dtsi>

/ {
    combos {
        compatible = "zmk,combos";

        // 同時押しで Tab
        combo_tab {
            bindings = <&kp TAB>;
            key-positions = <0 1>;
        };
    };

    macros {
        hello: hello {
            compatible = "zmk,behavior-macro";
            #binding-cells = <0>;
            bindings = <&kp H &kp I>;
        };
    };

    keymap {
        compatible = "zmk,keymap";

        default_layer {
            bindings = <
&kp Q      &kp W  &hello
&kp LC(A)  &mo 1  &trans  // { コメントの中の括弧 }
            >;
        };

        // 記号
        SYM {
            bindings = <
&kp N1  &kp N2  &kp N3
&trans  &trans  &trans
            >;
        };
    };
};
"""


def edit(text=KEYMAP, key_count=6, **request):
    return apply_edit(text, request, key_count)


def changed_lines(before, after):
    old, new = before.split("\n"), after.split("\n")
    assert len(old) == len(new)
    return [(a, b) for a, b in zip(old, new) if a != b]


def test_mask_keeps_positions_and_hides_comments_and_strings():
    masked = mask(KEYMAP)
    assert len(masked) == len(KEYMAP)
    assert "コメント" not in masked and "zmk,combos" not in masked
    assert masked.count("{") == masked.count("}") == KEYMAP.count("{") - 1


def test_read_source():
    source = read_source(KEYMAP)
    assert source["layers"] == [
        ["&kp Q", "&kp W", "&hello", "&kp LC(A)", "&mo 1", "&trans"],
        ["&kp N1", "&kp N2", "&kp N3", "&trans", "&trans", "&trans"],
    ]
    assert [n["name"] for n in source["sections"]["keymap"]] == ["default_layer", "SYM"]
    assert source["sections"]["keymap"][1]["note"] == "記号"
    combo = source["sections"]["combos"][0]
    assert combo["note"] == "同時押しで Tab"
    assert dict(combo["props"]) == {"bindings": "<&kp TAB>", "key-positions": "<0 1>"}
    assert source["sections"]["macros"][0]["label"] == "hello"
    assert source["sections"]["behaviors"] == []


def test_edit_key_changes_only_that_line_and_keeps_columns():
    after = edit(op="key", layer=0, pos=0, binding="&kp A")
    assert changed_lines(KEYMAP, after) == [("&kp Q      &kp W  &hello", "&kp A      &kp W  &hello")]


def test_edit_key_longer_binding_keeps_a_gap():
    after = edit(op="key", layer=1, pos=0, binding="&kp LS(LC(N1))")
    assert changed_lines(KEYMAP, after) == [("&kp N1  &kp N2  &kp N3", "&kp LS(LC(N1))  &kp N2  &kp N3")]
    assert read_source(after)["layers"][1][0] == "&kp LS(LC(N1))"


def test_edit_last_key_of_a_line_keeps_the_trailing_comment():
    after = edit(op="key", layer=0, pos=5, binding="&kp Z")
    assert "&mo 1  &kp Z  // { コメントの中の括弧 }\n" in after


@pytest.mark.parametrize("binding", ["kp A", "&kp A; };", "&kp LC(A", "&kp <A>", ""])
def test_bad_bindings_are_rejected(binding):
    with pytest.raises(EditError):
        clean_binding(binding)


def test_clean_binding_normalizes_spaces():
    assert clean_binding("  &lt   1  SPACE ") == "&lt 1 SPACE"


def test_edit_property():
    props = [["bindings", "<&kp ESC>"], ["key-positions", "<0 1>"]]
    after = edit(op="node-save", section="combos", index=0, name="combo_tab", props=props)
    assert changed_lines(KEYMAP, after) == [
        ("            bindings = <&kp TAB>;", "            bindings = <&kp ESC>;")
    ]


def test_add_and_remove_property():
    props = [["bindings", "<&kp TAB>"], ["timeout-ms", "<50>"]]
    after = edit(op="node-save", section="combos", index=0, name="combo_tab", props=props)
    assert dict(read_source(after)["sections"]["combos"][0]["props"]) == dict(props)
    assert "            timeout-ms = <50>;\n        };" in after
    assert "key-positions" not in after


def test_rename_label_updates_references():
    props = read_source(KEYMAP)["sections"]["macros"][0]["props"]
    after = edit(op="node-save", section="macros", index=0, label="hi", name="hello", props=props)
    assert "hi: hello {" in after
    assert "&kp W  &hi\n" in after and "&hello" not in after


def test_add_layer_fills_with_trans():
    after = edit(op="node-save", section="keymap", index=-1, name="NEW", props=[])
    source = read_source(after)
    assert [n["name"] for n in source["sections"]["keymap"]] == ["default_layer", "SYM", "NEW"]
    assert source["layers"][2] == ["&trans"] * 6
    assert after.startswith(KEYMAP[: KEYMAP.index("        // 記号")])


def test_add_node_creates_missing_section():
    props = [["if-layers", "<1 2>"], ["then-layer", "<3>"]]
    after = edit(op="node-save", section="conditional_layers", index=-1, name="tri", props=props)
    assert 'conditional_layers {\n        compatible = "zmk,conditional-layers";' in after
    assert dict(read_source(after)["sections"]["conditional_layers"][0]["props"]) == dict(props)
    assert read_source(after)["layers"] == read_source(KEYMAP)["layers"]


def test_duplicate_names_are_rejected():
    with pytest.raises(EditError):
        edit(op="node-save", section="keymap", index=-1, name="SYM", props=[])
    with pytest.raises(EditError):
        edit(op="node-save", section="combos", index=-1, label="hello", name="x", props=[])


def test_layer_bindings_cannot_be_set_through_the_form():
    with pytest.raises(EditError):
        edit(op="node-save", section="keymap", index=1, name="SYM", props=[["bindings", "<&trans>"]])


@pytest.mark.parametrize("value", ["<1>; evil", "<1", '"open', "{ }"])
def test_bad_property_values_are_rejected(value):
    with pytest.raises(EditError):
        edit(op="node-save", section="combos", index=0, name="combo_tab", props=[["bindings", value]])


def test_delete_node_removes_its_lines_and_its_comment():
    after = edit(op="node-delete", section="keymap", index=1)
    assert [n["name"] for n in read_source(after)["sections"]["keymap"]] == ["default_layer"]
    assert after == KEYMAP[: KEYMAP.index("\n        // 記号")] + "    };\n};\n"


def test_delete_node_keeps_the_previous_nodes_comment():
    after = edit(op="node-delete", section="keymap", index=0)
    assert [(n["name"], n["note"]) for n in read_source(after)["sections"]["keymap"]] == [("SYM", "記号")]
    assert 'compatible = "zmk,keymap";\n\n        // 記号\n        SYM {' in after


def test_move_node_swaps_and_is_reversible():
    after = edit(op="node-move", section="keymap", index=0, delta=1)
    moved = read_source(after)["sections"]["keymap"]
    assert [(n["name"], n["note"]) for n in moved] == [("SYM", "記号"), ("default_layer", "")]
    assert edit(after, op="node-move", section="keymap", index=1, delta=-1) == KEYMAP


@pytest.mark.parametrize(
    "request_",
    [
        {"op": "key", "layer": 9, "pos": 0, "binding": "&kp A"},
        {"op": "key", "layer": 0, "pos": 99, "binding": "&kp A"},
        {"op": "node-delete", "section": "keymap", "index": 5},
        {"op": "node-delete", "section": "chosen", "index": 0},
        {"op": "node-move", "section": "keymap", "index": 0, "delta": -1},
        {"op": "explode", "section": "keymap", "index": 0},
        {"op": "node-save"},
    ],
)
def test_bad_requests_raise_edit_error(request_):
    with pytest.raises(EditError):
        apply_edit(KEYMAP, request_, 6)
