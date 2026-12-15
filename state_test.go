package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bugizbro/mappinger/internal/keymap"
)

// testRepo は、テスト用の zmk-config を一時フォルダに作る。
func testRepo(t *testing.T, layout string) paths {
	t.Helper()
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "config"), 0o755)
	raw, err := os.ReadFile("internal/keymap/testdata/roBa.keymap")
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "config", "roBa.keymap"), raw, 0o644)
	if layout != "" {
		os.WriteFile(filepath.Join(dir, "config", "roBa.json"), []byte(layout), 0o644)
	}
	files, err := locate(dir, "", "")
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestLocate(t *testing.T) {
	files := testRepo(t, "")
	if files.name() != "roBa" || files.shown() != filepath.Join("config", "roBa.keymap") {
		t.Errorf("name=%q shown=%q", files.name(), files.shown())
	}
	if !strings.HasSuffix(files.layout, "roBa.json") {
		t.Errorf("layout = %q", files.layout)
	}
	os.WriteFile(filepath.Join(files.repo, "config", "other.keymap"), []byte("/ {};"), 0o644)
	if _, err := locate(files.repo, "", ""); err == nil {
		t.Error(".keymap が複数あるのにエラーにならない")
	}
	if _, err := locate(t.TempDir(), "", ""); err == nil {
		t.Error(".keymap が無いのにエラーにならない")
	}
}

func TestStoreReadsKeymap(t *testing.T) {
	s := newStore(testRepo(t, ""))
	state := s.current()
	if state.Error != "" || !state.Editable {
		t.Fatalf("error=%q note=%q editable=%v", state.Error, state.Note, state.Editable)
	}
	if len(state.Layers) != 12 || state.Layers[0] != "default" || state.Layers[3] != "ARROW" {
		t.Errorf("layers = %v", state.Layers)
	}
	// レイアウトの JSON が無いので、格子状に並べたもので代用する
	if len(state.Layout) != len(state.Bindings[0]) || state.Layout[10].Y != 1 {
		t.Errorf("layout: %d keys, key 10 = %+v", len(state.Layout), state.Layout[10])
	}
	first := state.Combos[0]
	if first.Raw != "&kp BACKSLASH" || len(first.Positions) != 2 || len(first.Layers) != 1 || first.Layers[0] != "default" {
		t.Errorf("combo = %+v", first)
	}
	if again := s.current(); again.Version != state.Version {
		t.Error("ファイルが変わっていないのに版が進んだ")
	}
}

func TestStoreLayout(t *testing.T) {
	keys := make([]string, 43)
	for i := range keys {
		keys[i] = `{"x": 1, "y": 2}`
	}
	good := `{"layouts": {"a": {"layout": [{"x": 0, "y": 0}]}, "b": {"layout": [` + strings.Join(keys, ",") + `]}}}`
	state := newStore(testRepo(t, good)).current()
	if state.Note != "" || len(state.Layout) != 43 || state.Layout[0].X != 1 || state.Layout[0].W != 1 {
		t.Errorf("キーの数が合うレイアウトを使っていない: note=%q first=%+v", state.Note, state.Layout[0])
	}
	state = newStore(testRepo(t, `{"layouts": {"a": {"layout": [{"x": 0, "y": 0}]}}}`)).current()
	if state.Note == "" || len(state.Layout) != 43 || !state.Editable {
		t.Errorf("キーの数が合わないときは格子で代用して知らせる: note=%q keys=%d", state.Note, len(state.Layout))
	}
}

func TestStoreEdit(t *testing.T) {
	files := testRepo(t, "")
	s := newStore(files)
	state := s.current()
	req := keymap.Request{Op: "key", Version: state.Version, Layer: 0, Pos: 0, Binding: "&kp F13"}
	if err := s.edit(req); err != nil {
		t.Fatal(err)
	}
	after := s.current()
	if after.Bindings[0][0] != "&kp F13" || after.Version != state.Version+1 {
		t.Errorf("binding=%q version %d -> %d", after.Bindings[0][0], state.Version, after.Version)
	}
	// 古い版を見たままの編集は受け付けない
	if err := s.edit(req); err == nil || !strings.Contains(err.Error(), "変更されています") {
		t.Errorf("古い版の編集: %v", err)
	}
	// 書式が不正な編集は、ファイルに触らない
	before, _ := os.ReadFile(files.keymap)
	bad := keymap.Request{Op: "key", Version: after.Version, Layer: 0, Pos: 0, Binding: "kp A"}
	if err := s.edit(bad); err == nil {
		t.Error("不正なバインディングが通った")
	}
	if now, _ := os.ReadFile(files.keymap); string(now) != string(before) {
		t.Error("失敗した編集でファイルが変わった")
	}
}

func TestStoreKeepsLastGoodState(t *testing.T) {
	files := testRepo(t, "")
	s := newStore(files)
	good := s.current()
	os.WriteFile(files.keymap, []byte("/ { keymap { broken {"), 0o644)
	broken := s.current()
	if broken.Error == "" || broken.Editable {
		t.Fatalf("壊れたファイルを読めたことになっている: %+v", broken.Error)
	}
	if len(broken.Layers) != len(good.Layers) || broken.Version == good.Version {
		t.Errorf("直前の内容を残していない: layers=%d version %d -> %d", len(broken.Layers), good.Version, broken.Version)
	}
	if err := s.edit(keymap.Request{Op: "key", Version: broken.Version, Binding: "&kp A"}); err == nil {
		t.Error("読めない状態なのに編集できた")
	}
}

func TestUnevenLayersDisableEditing(t *testing.T) {
	files := testRepo(t, "")
	os.WriteFile(files.keymap, []byte("/ { keymap {\n a { bindings = <&kp A &kp B>; };\n b { bindings = <&kp A>; };\n}; };"), 0o644)
	state := newStore(files).current()
	if state.Editable || state.Note == "" || state.Error != "" {
		t.Errorf("editable=%v note=%q error=%q", state.Editable, state.Note, state.Error)
	}
}
