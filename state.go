package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/bugizbro/mappinger/internal/keymap"
)

// key は物理レイアウトのキー 1 つ (単位はキー 1 個分の幅)。
type key struct {
	X  float64  `json:"x"`
	Y  float64  `json:"y"`
	W  float64  `json:"w"`
	H  float64  `json:"h"`
	R  float64  `json:"r"`
	Rx *float64 `json:"rx"` // 回転の中心 (無ければキーの中心)
	Ry *float64 `json:"ry"`
}

type combo struct {
	Name      string   `json:"name"`
	Positions []int    `json:"positions"`
	Raw       string   `json:"raw"`
	Layers    []string `json:"layers"`
}

// payload は画面に渡す、いまのキーマップの内容。
type payload struct {
	Version  int                          `json:"version"`
	Boot     string                       `json:"boot"`
	Name     string                       `json:"name"`
	Path     string                       `json:"path"`
	Layers   []string                     `json:"layers"`
	Bindings [][]string                   `json:"bindings"`
	Sections map[string][]keymap.NodeInfo `json:"sections"`
	Combos   []combo                      `json:"combos"`
	Layout   []key                        `json:"layout"`
	Defines  map[string]int               `json:"defines"` // #define した数値 (レイヤー名など)
	Editable bool                         `json:"editable"`
	Note     string                       `json:"note"`
	Error    string                       `json:"error"`
}

// store は .keymap を見張り、変わっていたら読み直す。
type store struct {
	mu    sync.Mutex
	files paths
	boot  string
	stamp string
	data  payload
}

func newStore(files paths) *store {
	return &store{files: files, boot: fmt.Sprint(time.Now().UnixNano()),
		data: payload{Layers: []string{}, Bindings: [][]string{}, Combos: []combo{}, Layout: []key{}}}
}

// stampOf は、ファイルの中身が変わったら変わる値。更新時刻とサイズでは、どちらも同じまま中身だけ
// 変わったとき (cp -p や、時刻の刻みが粗いファイルシステムでの続けざまの書き込み) に気づけない。
func stampOf(files ...string) string {
	var b strings.Builder
	for _, file := range files {
		if raw, err := os.ReadFile(file); err == nil {
			fmt.Fprintf(&b, "%x;", sha256.Sum256(raw))
		} else {
			b.WriteString("-;")
		}
	}
	return b.String()
}

// current は、監視対象が変わっていたら読み直して、最新の内容を返す。
func (s *store) current() payload {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.refresh()
}

func (s *store) refresh() payload {
	if stamp := stampOf(s.files.keymap, s.files.layout); stamp != s.stamp {
		s.stamp = stamp
		version := s.data.Version + 1
		if next, err := s.build(); err != nil { // 失敗しても直前の内容は残す
			s.data.Error = err.Error()
			s.data.Editable = false
		} else {
			s.data = next
		}
		s.data.Version = version
	}
	s.data.Boot, s.data.Name, s.data.Path = s.boot, s.files.name(), s.files.shown()
	return s.data
}

func (s *store) build() (payload, error) {
	raw, err := os.ReadFile(s.files.keymap)
	if err != nil {
		return payload{}, err
	}
	src, err := keymap.ReadSource(string(raw))
	if err != nil {
		return payload{}, err
	}
	layers := src.Sections["keymap"]
	if len(layers) == 0 {
		return payload{}, fmt.Errorf("keymap にレイヤーがありません")
	}
	p := payload{Sections: src.Sections, Bindings: src.Layers, Editable: true, Layers: []string{}, Combos: []combo{},
		Defines: keymap.Defines(string(raw))}
	for _, layer := range layers {
		name := strings.TrimSuffix(layer.Name, "_layer")
		if display, ok := layer.Prop("display-name"); ok && strings.Trim(display, `"`) != "" {
			name = strings.Trim(display, `"`)
		}
		p.Layers = append(p.Layers, name)
	}
	first := len(src.Layers[0])
	count := first // いちばんキーの多いレイヤーの数
	for i, keys := range src.Layers {
		if len(keys) != first && p.Editable { // 最初に食い違ったレイヤーを知らせる
			p.Editable = false
			p.Note = fmt.Sprintf("レイヤーごとのキーの数が違うため、編集は無効です (%s: %d 個、%s: %d 個)", p.Layers[0], first, p.Layers[i], len(keys))
		}
		count = max(count, len(keys))
	}
	for _, node := range src.Sections["combos"] {
		positions, _ := node.Prop("key-positions")
		bindings, _ := node.Prop("bindings")
		c := combo{Name: node.Name, Positions: keymap.Ints(positions, p.Defines), Layers: []string{},
			Raw: strings.Join(strings.Fields(strings.NewReplacer("<", " ", ">", " ").Replace(bindings)), " ")}
		if value, ok := node.Prop("layers"); ok {
			for _, n := range keymap.Ints(value, p.Defines) {
				if n >= 0 && n < len(p.Layers) {
					c.Layers = append(c.Layers, p.Layers[n])
				}
			}
		} else {
			c.Layers = p.Layers
		}
		p.Combos = append(p.Combos, c)
	}
	layout, note := readLayout(s.files.layout, count, s.files.layoutGiven)
	p.Layout = layout
	if note != "" && p.Note == "" {
		p.Note = note
	}
	return p, nil
}

// readLayout は物理レイアウト (QMK の info.json と同じ形) を読む。読めないときやキーの数が合わないときは、
// 格子状に並べたレイアウトで代用する。ファイルが無いだけなら何も知らせないが、-layout で指定された
// ファイル (given) が無いときや、あるのに読めないときは知らせる。
func readLayout(file string, count int, given bool) ([]key, string) {
	note := ""
	raw, err := os.ReadFile(file)
	if err != nil {
		if given || !errors.Is(err, fs.ErrNotExist) {
			note = fmt.Sprintf("レイアウト (%s) を読めないため、格子状に表示しています: %v", file, err)
		}
	} else {
		var doc struct {
			Layouts map[string]struct {
				Layout []key `json:"layout"`
			} `json:"layouts"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			note = fmt.Sprintf("レイアウト (%s) を読めないため、格子状に表示しています: %v", file, err)
		} else {
			names := make([]string, 0, len(doc.Layouts))
			for name := range doc.Layouts {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range names { // キーの数が合うものを使う
				if keys := doc.Layouts[name].Layout; len(keys) == count {
					for i := range keys {
						if keys[i].W == 0 {
							keys[i].W = 1
						}
						if keys[i].H == 0 {
							keys[i].H = 1
						}
					}
					return keys, ""
				}
			}
			note = fmt.Sprintf("レイアウト (%s) にキーが %d 個のものが無いため、格子状に表示しています", file, count)
		}
	}
	columns := 10
	if count%12 == 0 || count > 50 {
		columns = 12
	}
	keys := make([]key, count)
	for i := range keys {
		keys[i] = key{X: float64(i % columns), Y: math.Floor(float64(i) / float64(columns)), W: 1, H: 1}
	}
	return keys, note
}

// edit は画面からの編集を .keymap に書き込む。読めなくなる編集は元に戻す。
func (s *store) edit(req keymap.Request) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.refresh()
	if req.Version != state.Version {
		return fmt.Errorf("キーマップが変更されています。もう一度クリックして開き直してください")
	}
	if state.Error != "" || !state.Editable {
		return fmt.Errorf("いまは編集できません")
	}
	old, err := os.ReadFile(s.files.keymap)
	if err != nil {
		return err
	}
	updated, err := keymap.Apply(string(old), req, len(state.Layout))
	if err != nil {
		return err
	}
	if updated == string(old) {
		return nil
	}
	info, _ := os.Stat(s.files.keymap)
	mode := os.FileMode(0o644)
	if info != nil {
		mode = info.Mode().Perm()
	}
	if err := os.WriteFile(s.files.keymap, []byte(updated), mode); err != nil {
		return err
	}
	if state = s.refresh(); state.Error != "" || !state.Editable {
		reason := state.Error
		if reason == "" {
			reason = state.Note
		}
		os.WriteFile(s.files.keymap, old, mode)
		s.refresh()
		return fmt.Errorf("読み取れなくなるため元に戻しました: %s", reason)
	}
	return nil
}
