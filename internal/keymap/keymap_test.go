package keymap

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

// golden.json は、元になった Python 実装に同じ入力を与えた結果。Go 版が 1 文字も違わないことを確かめる。
// (ノードの削除だけは Python 版と違う: 説明として読む直前の // コメントも一緒に消す)
type golden struct {
	Source   json.RawMessage `json:"source"`
	Masked   string          `json:"masked"`
	NoCombos string          `json:"nocombos"`
	Readd    string          `json:"readd"`
	Cases    []struct {
		Req   Request `json:"req"`
		Text  string  `json:"text"`
		Error string  `json:"error"`
	} `json:"cases"`
}

func load(t *testing.T) (string, golden) {
	t.Helper()
	text, err := os.ReadFile("testdata/roBa.keymap")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("testdata/golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var g golden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	return string(text), g
}

func TestMask(t *testing.T) {
	text, g := load(t)
	masked := Mask(text)
	if len(masked) != len(text) {
		t.Fatalf("長さが変わった: %d != %d", len(masked), len(text))
	}
	// Python 版は文字単位、Go 版はバイト単位で空白にするので、空白の数だけが違う
	if squeeze(masked) != squeeze(g.Masked) {
		t.Error("マスクの結果が Python 版と違う")
	}
}

func squeeze(s string) string {
	out := []rune{}
	for _, r := range s {
		if r != ' ' {
			out = append(out, r)
		}
	}
	return string(out)
}

func TestReadSource(t *testing.T) {
	text, g := load(t)
	src, err := ReadSource(text)
	if err != nil {
		t.Fatal(err)
	}
	var want, got any
	json.Unmarshal(g.Source, &want)
	raw, _ := json.Marshal(src)
	json.Unmarshal(raw, &got)
	if !reflect.DeepEqual(want, got) {
		t.Errorf("読み取り結果が Python 版と違う\n got: %s", raw)
	}
}

func TestApply(t *testing.T) {
	text, g := load(t)
	for i, c := range g.Cases {
		got, err := Apply(text, c.Req, 43)
		switch {
		case c.Error != "":
			if err == nil || err.Error() != c.Error {
				t.Errorf("case %d (%s): エラー %q を期待したが %v", i, c.Req.Op, c.Error, err)
			}
		case err != nil:
			t.Errorf("case %d (%s): %v", i, c.Req.Op, err)
		case got != c.Text:
			t.Errorf("case %d (%s %s %d): 結果が Python 版と違う", i, c.Req.Op, c.Req.Section, c.Req.Index)
		}
	}
}

func TestRecreateSection(t *testing.T) {
	text, g := load(t)
	var err error
	for err == nil {
		var next string
		if next, err = Apply(text, Request{Op: "node-delete", Section: "combos", Index: 0}, 43); err == nil {
			text = next
		}
	}
	if text != g.NoCombos {
		t.Fatal("コンボを全部消した結果が Python 版と違う")
	}
	got, err := Apply(text, g.Cases[9].Req, 43)
	if err != nil || got != g.Readd {
		t.Errorf("消したあとの追加が Python 版と違う: %v", err)
	}
}

// 編集しても、触っていないレイヤーのキーの数は変わらない
func TestEditKeepsOtherKeys(t *testing.T) {
	text, _ := load(t)
	before, _ := ReadSource(text)
	out, err := Apply(text, Request{Op: "key", Layer: 2, Pos: 5, Binding: "&kp F1"}, 43)
	if err != nil {
		t.Fatal(err)
	}
	after, err := ReadSource(out)
	if err != nil {
		t.Fatal(err)
	}
	before.Layers[2][5] = "&kp F1"
	if !reflect.DeepEqual(before.Layers, after.Layers) {
		t.Error("指定したキー以外が変わった")
	}
}

func TestDefines(t *testing.T) {
	text := "#define DEFAULT 0\n  #define NAV   2\n// #define OLD 9\n#define MASK (1 << 2)\n#define NAME foo\n"
	got := Defines(text)
	want := map[string]int{"DEFAULT": 0, "NAV": 2}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Defines = %v, want %v", got, want)
	}
	if ints := Ints("<DEFAULT 1 NAV UNKNOWN>", got); !reflect.DeepEqual(ints, []int{0, 1, 2}) {
		t.Errorf("Ints = %v", ints)
	}
}

// 以下は、小さな .keymap に編集を 1 つずつ当てて確かめる。

func wrap(body string) string {
	return "/ {\n" + body + "\n    keymap {\n        compatible = \"zmk,keymap\";\n\n        base {\n            bindings = <&kp A &kp B>;\n        };\n    };\n};\n"
}

func apply(t *testing.T, text string, req Request) string {
	t.Helper()
	out, err := Apply(text, req, 2)
	if err != nil {
		t.Fatalf("%s: %v", req.Op, err)
	}
	if _, err := ReadSource(out); err != nil {
		t.Fatalf("%s のあと読み取れない: %v\n%s", req.Op, err, out)
	}
	return out
}

func names(t *testing.T, text, section string) []string {
	t.Helper()
	src, err := ReadSource(text)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, n := range src.Sections[section] {
		out = append(out, n.Name)
	}
	return out
}

// 同じ行でノードの前にある内容は、削除で消えない
func TestDeleteKeepsRestOfLine(t *testing.T) {
	del := func(text string, index int) string {
		return apply(t, text, Request{Op: "node-delete", Section: "combos", Index: index})
	}
	one := "combo_a { key-positions = <0 1>; bindings = <&kp X>; };"
	two := "combo_b { key-positions = <2 3>; bindings = <&kp Y>; };"

	text := wrap("    combos {\n        compatible = \"zmk,combos\";\n        " + one + " " + two + "\n    };")
	if got, want := del(text, 1), strings.Replace(text, " "+two, "", 1); got != want {
		t.Errorf("後ろのノードの削除:\n%s", got)
	}
	if got, want := del(text, 0), strings.Replace(text, one+" ", "", 1); got != want {
		t.Errorf("前のノードの削除:\n%s", got)
	}

	text = wrap("    combos {\n        compatible = \"zmk,combos\"; combo_a {\n            bindings = <&kp X>;\n        };\n    };")
	want := wrap("    combos {\n        compatible = \"zmk,combos\";\n    };")
	if got := del(text, 0); got != want {
		t.Errorf("プロパティと同じ行のノードの削除:\n%s", got)
	}

	text = wrap("    combos { compatible = \"zmk,combos\"; " + one + " " + two + " };")
	want = wrap("    combos { compatible = \"zmk,combos\"; " + one + " };")
	if got := del(text, 1); got != want {
		t.Errorf("1 行で書いたセクションでの削除:\n%s", got)
	}
}

// 説明として読むコメントは、ノードと一緒に消す
func TestDeleteRemovesNote(t *testing.T) {
	text := wrap("    combos {\n        compatible = \"zmk,combos\";\n\n        // first\n        combo_a {\n            bindings = <&kp X>;\n        };\n\n        // second\n\n        combo_b {\n            bindings = <&kp Y>;\n        }; // tail\n    };")
	out := apply(t, text, Request{Op: "node-delete", Section: "combos", Index: 1})
	want := wrap("    combos {\n        compatible = \"zmk,combos\";\n\n        // first\n        combo_a {\n            bindings = <&kp X>;\n        };\n    };")
	if out != want {
		t.Fatalf("削除の結果:\n%s", out)
	}
	out = apply(t, out, Request{Op: "node-save", Section: "combos", Index: -1, Name: "combo_new", Props: [][]string{{"bindings", "<&kp Z>"}}})
	src, _ := ReadSource(out)
	if n := src.Sections["combos"][1]; n.Name != "combo_new" || n.Note != "" {
		t.Errorf("追加したノード: %+v", n)
	}
}

// プロパティを消すとき、行末のコメントも消す
func TestRemovePropWithComment(t *testing.T) {
	text := wrap("    combos {\n        combo_a {\n            timeout-ms = <50>; // fast\n            bindings = <&kp X>;\n        };\n    };")
	out := apply(t, text, Request{Op: "node-save", Section: "combos", Index: 0, Name: "combo_a", Props: [][]string{{"bindings", "<&kp X>"}}})
	if want := strings.Replace(text, "            timeout-ms = <50>; // fast\n", "", 1); out != want {
		t.Errorf("結果:\n%s", out)
	}
}

// 値の末尾のコメントは ; を飲み込むので受け付けない
func TestRejectTrailingComment(t *testing.T) {
	text := wrap("    combos {\n        combo_a {\n            key-positions = <0 1>;\n            bindings = <&kp X>;\n        };\n    };")
	for _, value := range []string{"<1 2> // right", "<1 2> /* x", "<1 2>, // a\n<3> // b"} {
		req := Request{Op: "node-save", Section: "combos", Index: 0, Name: "combo_a", Props: [][]string{{"key-positions", value}, {"bindings", "<&kp X>"}}}
		if out, err := Apply(text, req, 2); err == nil {
			t.Errorf("%q が通った:\n%s", value, out)
		}
	}
	// 途中の行のコメントと、閉じたコメントは使える
	for _, value := range []string{"<1 2>, // a\n<3>", "<1 2> /* x */"} {
		out := apply(t, text, Request{Op: "node-save", Section: "combos", Index: 0, Name: "combo_a", Props: [][]string{{"key-positions", value}, {"bindings", "<&kp X>"}}})
		src, _ := ReadSource(out)
		if v, _ := src.Sections["combos"][0].Prop("bindings"); v != "<&kp X>" {
			t.Errorf("%q のあと bindings = %q", value, v)
		}
	}
}

// #define の中やレイヤーの中にある同じ名前のノードは、セクションとして扱わない
func TestSectionNotInDefineOrLayer(t *testing.T) {
	define := "#define COMBO(NAME, KEYS) \\\n    / { combos { \\\n        combo_##NAME { \\\n            key-positions = <KEYS>; \\\n        }; \\\n    }; };\n\n"
	text := define + wrap("")
	if got := names(t, text, "combos"); len(got) != 0 {
		t.Errorf("マクロの雛形をコンボとして読んだ: %v", got)
	}
	add := Request{Op: "node-save", Section: "combos", Index: -1, Name: "combo_a", Props: [][]string{{"bindings", "<&kp X>"}}}
	out := apply(t, text, add)
	if !strings.HasPrefix(out, define) {
		t.Errorf("#define が書き換わった:\n%s", out)
	}
	if got := names(t, out, "combos"); !reflect.DeepEqual(got, []string{"combo_a"}) {
		t.Errorf("combos = %v", got)
	}

	text = define + wrap("    combos {\n        compatible = \"zmk,combos\";\n    };")
	if out := apply(t, text, add); !strings.HasPrefix(out, define) || !reflect.DeepEqual(names(t, out, "combos"), []string{"combo_a"}) {
		t.Errorf("本物の combos に追加されない:\n%s", out)
	}

	text = "/ {\n    keymap {\n        compatible = \"zmk,keymap\";\n\n        macros {\n            bindings = <&kp A &kp B>;\n        };\n    };\n};\n"
	out = apply(t, text, Request{Op: "node-save", Section: "macros", Index: -1, Name: "m1", Props: [][]string{{"bindings", "<&kp A>"}}})
	if got := names(t, out, "keymap"); !reflect.DeepEqual(got, []string{"macros"}) {
		t.Errorf("レイヤーが変わった: %v\n%s", got, out)
	}
	if got := names(t, out, "macros"); !reflect.DeepEqual(got, []string{"m1"}) {
		t.Errorf("macros = %v", got)
	}
}

// 閉じ括弧が単独の行に無いセクションにも追加できる
func TestAddToInlineSection(t *testing.T) {
	add := func(section string) Request {
		return Request{Op: "node-save", Section: section, Index: -1, Name: "m1", Props: [][]string{{"bindings", "<&kp A>"}}}
	}
	node := "        m1 {\n            bindings = <&kp A>;\n        };\n"
	if got, want := apply(t, wrap("    macros {};"), add("macros")), wrap("    macros {\n"+node+"    };"); got != want {
		t.Errorf("空のセクション:\n%s", got)
	}
	line := "    combos { compatible = \"zmk,combos\"; combo_a { bindings = <&kp X>; };"
	if got, want := apply(t, wrap(line+" };"), add("combos")), wrap(line+"\n"+node+"    };"); got != want {
		t.Errorf("1 行で書いたセクション:\n%s", got)
	}
}

// 参照されているラベルは消せない
func TestClearReferencedLabel(t *testing.T) {
	macro := "    macros {\n        mm: mm {\n            bindings = <&kp A>;\n        };\n    };"
	req := Request{Op: "node-save", Section: "macros", Index: 0, Name: "mm", Props: [][]string{{"bindings", "<&kp A>"}}}
	text := strings.Replace(wrap(macro), "&kp B", "&mm", 1)
	if out, err := Apply(text, req, 2); err == nil {
		t.Errorf("参照が残ったままラベルが消えた:\n%s", out)
	}
	if out := apply(t, wrap(macro), req); !strings.Contains(out, "\n        mm {\n") {
		t.Errorf("参照が無いのにラベルを消せない:\n%s", out)
	}
}

// `<...>, <...>` と分けて書いた bindings も、キーごとに読み書きする
func TestSplitBindingCells(t *testing.T) {
	text := strings.Replace(wrap(""), "<&kp A &kp B>", "<&kp A &kp B>, <&kp C &kp D>", 1)
	src, err := ReadSource(text)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"&kp A", "&kp B", "&kp C", "&kp D"}; !reflect.DeepEqual(src.Layers[0], want) {
		t.Errorf("layers = %q", src.Layers[0])
	}
	out := apply(t, text, Request{Op: "key", Layer: 0, Pos: 1, Binding: "&kp Z"})
	if !strings.Contains(out, "bindings = <&kp A &kp Z>, <&kp C &kp D>;") {
		t.Errorf("結果:\n%s", out)
	}
}

// ユニットアドレス付きの名前と、名前の後ろのコメント
func TestNodeHead(t *testing.T) {
	text := wrap("    combos {\n        combo@1 {\n            bindings = <&kp X>;\n        };\n\n        combo_a /* keep */ {\n            bindings = <&kp Y>;\n        };\n    };")
	if got := names(t, text, "combos"); !reflect.DeepEqual(got, []string{"combo@1", "combo_a"}) {
		t.Fatalf("names = %v", got)
	}
	props := [][]string{{"bindings", "<&kp X>"}}
	// 名前を変えずに保存できる
	out := apply(t, text, Request{Op: "node-save", Section: "combos", Index: 0, Name: "combo@1", Props: [][]string{{"bindings", "<&kp Q>"}}})
	if !strings.Contains(out, "combo@1 {\n            bindings = <&kp Q>;") {
		t.Errorf("結果:\n%s", out)
	}
	out = apply(t, text, Request{Op: "node-save", Section: "combos", Index: 0, Name: "combo_z", Props: props})
	if !strings.Contains(out, "\n        combo_z {\n") || strings.Contains(out, "@") {
		t.Errorf("名前の変更:\n%s", out)
	}
	out = apply(t, text, Request{Op: "node-save", Section: "combos", Index: 1, Label: "cb", Name: "combo_b", Props: [][]string{{"bindings", "<&kp Y>"}}})
	if !strings.Contains(out, "\n        cb: combo_b /* keep */ {\n") {
		t.Errorf("コメントが消えた:\n%s", out)
	}
}

// CRLF のファイルは CRLF のまま編集する
func TestCRLF(t *testing.T) {
	crlf := func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }
	body := "    combos {\n        compatible = \"zmk,combos\";\n\n        combo_a {\n            timeout-ms = <50>;\n            bindings = <&kp X>;\n        };\n\n        combo_b {\n            bindings = <&kp Y>;\n        };\n    };"
	steps := []Request{
		{Op: "node-save", Section: "combos", Index: 0, Name: "combo_a", Props: [][]string{{"bindings", "<&kp X>"}}},
		{Op: "node-save", Section: "combos", Index: 0, Name: "combo_a", Props: [][]string{{"bindings", "<&kp X>,\n<&kp W>"}, {"layers", "<0>"}}},
		{Op: "node-delete", Section: "combos", Index: 1},
		{Op: "node-save", Section: "combos", Index: -1, Name: "combo_c", Props: [][]string{{"bindings", "<&kp Z>"}}},
		{Op: "node-save", Section: "macros", Index: -1, Name: "m1", Props: [][]string{{"bindings", "<&kp A>"}}},
		{Op: "node-save", Section: "keymap", Index: -1, Name: "extra"},
	}
	lf, cr := wrap(body), crlf(wrap(body))
	for i, req := range steps {
		lf, cr = apply(t, lf, req), apply(t, cr, req)
		if cr != crlf(lf) {
			t.Fatalf("step %d: LF のときと結果が違う\n%q", i, cr)
		}
	}
}
