package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

func TestUnevenLayersNote(t *testing.T) {
	files := testRepo(t, "")
	os.WriteFile(files.keymap, []byte("/ { keymap {\n a { bindings = <&kp A &kp B>; };\n b { bindings = <&kp A &kp B &kp C>; };\n c { bindings = <&kp A>; };\n}; };"), 0o644)
	state := newStore(files).current()
	if state.Editable || !strings.Contains(state.Note, "(a: 2 個、b: 3 個)") {
		t.Errorf("最初に食い違ったレイヤーを、正しい数で知らせていない: editable=%v note=%q", state.Editable, state.Note)
	}
	if len(state.Layout) != 3 {
		t.Errorf("いちばん多いレイヤーに合わせて並べていない: %d keys", len(state.Layout))
	}
}

// 更新時刻もサイズも同じまま中身だけ変わっても気づく (cp -p、rsync -t、touch -r など)。
func TestStoreNoticesSameSizeSameTimeChange(t *testing.T) {
	files := testRepo(t, "")
	stamp := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
	os.Chtimes(files.keymap, stamp, stamp)
	s := newStore(files)
	state := s.current()
	raw, _ := os.ReadFile(files.keymap)
	changed := strings.Replace(string(raw), "&kp BACKSLASH", "&kp BACKSPACE", 1)
	if changed == string(raw) || len(changed) != len(raw) {
		t.Fatal("テストの前提が崩れている: 同じ長さの書き換えになっていない")
	}
	os.WriteFile(files.keymap, []byte(changed), 0o644)
	os.Chtimes(files.keymap, stamp, stamp)
	after := s.current()
	if after.Version == state.Version || after.Combos[0].Raw != "&kp BACKSPACE" {
		t.Errorf("変更に気づいていない: version %d -> %d, combo=%q", state.Version, after.Version, after.Combos[0].Raw)
	}
	// 古い内容を見たままの編集は受け付けない
	req := keymap.Request{Op: "key", Version: state.Version, Layer: 0, Pos: 0, Binding: "&kp F13"}
	if err := s.edit(req); err == nil || !strings.Contains(err.Error(), "変更されています") {
		t.Errorf("古い版の編集: %v", err)
	}
	if now, _ := os.ReadFile(files.keymap); string(now) != changed {
		t.Error("古い版の編集でファイルが変わった")
	}
}

// 時刻の刻みが粗いファイルシステムでも、読めなくなる編集を元に戻したあとは編集できる状態に戻る。
func TestStoreRecoversAfterSameStampRevert(t *testing.T) {
	files := testRepo(t, "")
	stamp := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
	s := newStore(files)
	good := s.current()
	raw, _ := os.ReadFile(files.keymap)
	// 同じサイズで読めない内容にしてから元に戻す (どちらも同じ更新時刻)
	os.WriteFile(files.keymap, []byte(strings.Repeat("{", len(raw))), 0o644)
	os.Chtimes(files.keymap, stamp, stamp)
	if broken := s.current(); broken.Error == "" {
		t.Fatal("壊れたファイルを読めたことになっている")
	}
	os.WriteFile(files.keymap, raw, 0o644)
	os.Chtimes(files.keymap, stamp, stamp)
	if state := s.current(); state.Error != "" || !state.Editable || state.Version == good.Version {
		t.Errorf("元に戻したのに編集できない: error=%q editable=%v", state.Error, state.Editable)
	}
}

func TestLocateWithGlobCharacters(t *testing.T) {
	repo := filepath.Join(t.TempDir(), "zmk[v2]*?")
	if err := os.MkdirAll(filepath.Join(repo, "config"), 0o755); err != nil {
		t.Skip(err) // このファイルシステムでは作れない名前
	}
	os.WriteFile(filepath.Join(repo, "config", "a.keymap"), []byte("/ {};"), 0o644)
	os.WriteFile(filepath.Join(repo, "config", "a.conf"), nil, 0o644)
	files, err := locate(repo, "", "")
	if err != nil || files.keymap != filepath.Join(repo, "config", "a.keymap") {
		t.Errorf("keymap=%q err=%v", files.keymap, err)
	}
}

func TestExplicitLayout(t *testing.T) {
	files := testRepo(t, "")
	missing := filepath.Join(files.repo, "config", "roBa.jsn")
	if _, err := locate(files.repo, "", missing); err == nil {
		t.Error("-layout のファイルが無いのにエラーにならない")
	}
	// 既定の <名前>.json は無くてもよい
	if _, err := locate(files.repo, "", ""); err != nil {
		t.Error(err)
	}
	os.WriteFile(missing, []byte(`{"layouts": {}}`), 0o644)
	given, err := locate(files.repo, "", missing)
	if err != nil || given.layout != missing || !given.layoutGiven {
		t.Fatalf("paths=%+v err=%v", given, err)
	}
	// 起動したあとで無くなったら、黙って格子にせず知らせる
	os.Remove(missing)
	if state := newStore(given).current(); state.Note == "" || len(state.Layout) != 43 || !state.Editable {
		t.Errorf("指定したレイアウトが無いことを知らせていない: note=%q keys=%d", state.Note, len(state.Layout))
	}
	if state := newStore(files).current(); state.Note != "" {
		t.Errorf("既定のレイアウトが無いだけで知らせている: %q", state.Note)
	}
}

func TestReadLayoutUnreadable(t *testing.T) {
	// ファイルが無い以外の理由で読めないとき (ここではフォルダ) は、既定の場所でも知らせる
	if keys, note := readLayout(t.TempDir(), 4, false); note == "" || len(keys) != 4 {
		t.Errorf("note=%q keys=%d", note, len(keys))
	}
}

func TestHostNames(t *testing.T) {
	if got := strings.Join(hostNames(8765, "127.0.0.1", "localhost"), " "); got != "127.0.0.1:8765 localhost:8765" {
		t.Errorf("hostNames(8765) = %q", got)
	}
	// ポート 80 では、ブラウザは Host に ":80" を書かない
	a := newApp(testRepo(t, ""), os.DirFS("web"), "")
	a.allow(hostNames(80, "127.0.0.1", "localhost")...)
	for host, want := range map[string]int{"127.0.0.1": 200, "localhost": 200, "127.0.0.1:80": 200, "example.com": 403, "127.0.0.1:8765": 403} {
		r := httptest.NewRequest("GET", "/state", nil)
		r.Host = host
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("Host %q: %d (want %d)", host, w.Code, want)
		}
	}
	r := httptest.NewRequest("GET", "/state", nil)
	r.Host = "127.0.0.1"
	r.Header.Set("Origin", "http://127.0.0.1")
	w := httptest.NewRecorder()
	if a.ServeHTTP(w, r); w.Code != http.StatusOK {
		t.Errorf("Origin 付き: %d", w.Code)
	}
}
