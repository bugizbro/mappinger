package keymap

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// golden.json は、元になった Python 実装に同じ入力を与えた結果。Go 版が 1 文字も違わないことを確かめる。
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
