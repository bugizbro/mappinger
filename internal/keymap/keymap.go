// Package keymap は ZMK の .keymap (devicetree) を読み書きする。
//
// 整形やコメントを壊さないよう、構文木に直して書き出すのではなく、
// 変更があった箇所の文字列だけを差し替える。位置はすべてバイト単位。
package keymap

import (
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Sections は編集できるセクション (devicetree のノード名)。
var Sections = []string{"keymap", "combos", "macros", "behaviors", "conditional_layers"}

// セクションが無いときに作るノードに入れる compatible。
var sectionCompatible = map[string]string{
	"combos":             `compatible = "zmk,combos";`,
	"conditional_layers": `compatible = "zmk,conditional-layers";`,
}

// EditError は、利用者に見せる編集エラー。
type EditError struct{ Msg string }

func (e *EditError) Error() string { return e.Msg }

func editErr(format string, args ...any) error { return &EditError{fmt.Sprintf(format, args...)} }

var errNotFound = &EditError{"編集対象が見つかりません"}

type node struct {
	label, name               string
	start, open, bodyEnd, end int
}

type prop struct {
	name, value string
	hasValue    bool
	span, vspan [2]int
}

var (
	maskRe = regexp.MustCompile(`(?s)//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\])*"`)
	headRe = regexp.MustCompile(`(?:([\w-]+)\s*:\s*)?([\w-]+)\s*$`)
	tailRe = regexp.MustCompile(`^\s*;`)
	propRe = regexp.MustCompile(`([#\w,-]+)\s*(?:=\s*([^;]*?))?\s*;`)
)

const spaces = " \t\n\r\f\v"

func blank(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c != '\n' {
			b[i] = ' '
		}
	}
	return string(b)
}

// Mask はコメントと文字列の中身を同じ長さの空白にする (位置は変えない)。
func Mask(text string) string {
	return maskRe.ReplaceAllStringFunc(text, func(m string) string {
		if m[0] == '"' {
			return `"` + blank(m[1:len(m)-1]) + `"`
		}
		return blank(m)
	})
}

func isWord(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func matchBrace(masked string, open int) (int, error) {
	depth := 0
	for i := open; i < len(masked); i++ {
		switch masked[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i, nil
			}
		}
	}
	return 0, editErr("波括弧の対応が取れません")
}

// findHead は `name {` を探し、名前の位置と開き括弧の位置を返す (無ければ -1)。
func findHead(masked, name string) (start, open int) {
	re := regexp.MustCompile(regexp.QuoteMeta(name) + `\s*\{`)
	for _, m := range re.FindAllStringIndex(masked, -1) {
		if m[0] > 0 && (isWord(masked[m[0]-1]) || masked[m[0]-1] == '-') {
			continue
		}
		return m[0], m[1] - 1
	}
	return -1, -1
}

// nodeBody は `name { ... }` の中身の範囲 (開始, 閉じ括弧の位置)。
func nodeBody(masked, name string) (start, end int, ok bool, err error) {
	_, open := findHead(masked, name)
	if open < 0 {
		return 0, 0, false, nil
	}
	end, err = matchBrace(masked, open)
	return open + 1, end, err == nil, err
}

// children は範囲直下の子ノード。
func children(masked string, start, end int) ([]node, error) {
	var nodes []node
	i := start
	for {
		rel := strings.IndexByte(masked[i:end], '{')
		if rel < 0 {
			return nodes, nil
		}
		open := i + rel
		closing, err := matchBrace(masked, open)
		if err != nil {
			return nil, err
		}
		head := headRe.FindStringSubmatchIndex(masked[i:open])
		if head == nil {
			return nil, editErr("ノード名を読み取れません")
		}
		n := node{name: masked[i+head[4] : i+head[5]], start: i + head[0], open: open, bodyEnd: closing}
		if head[2] >= 0 {
			n.label = masked[i+head[2] : i+head[3]]
		}
		n.end = closing + 1 + len(tailRe.FindString(masked[closing+1:]))
		nodes = append(nodes, n)
		i = n.end
	}
}

func sectionNodes(masked, section string) ([]node, error) {
	start, end, ok, err := nodeBody(masked, section)
	if err != nil || !ok {
		return nil, err
	}
	return children(masked, start, end)
}

func nodeProps(masked, text string, n node) ([]prop, error) {
	body := masked[n.open+1 : n.bodyEnd]
	if strings.Contains(body, "{") {
		return nil, editErr("%s は入れ子のノードを含むため編集できません", n.name)
	}
	var props []prop
	base := n.open + 1
	for _, m := range propRe.FindAllStringSubmatchIndex(body, -1) {
		p := prop{name: body[m[2]:m[3]], span: [2]int{base + m[0], base + m[1]}}
		if m[4] >= 0 {
			p.hasValue = true
			p.vspan = [2]int{base + m[4], base + m[5]}
			p.value = text[p.vspan[0]:p.vspan[1]]
		}
		props = append(props, p)
	}
	return props, nil
}

// shown はフォームに出す形 (各行の字下げを落とす)。値なしの真偽プロパティは空文字。
func shown(value string) string {
	lines := strings.Split(strings.ReplaceAll(strings.TrimSpace(value), "\r\n", "\n"), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSpace(line)
	}
	return strings.Join(lines, "\n")
}

func statement(indent, name, value string) string {
	if value == "" {
		return name + ";"
	}
	return name + " = " + strings.Join(strings.Split(value, "\n"), "\n"+indent+"    ") + ";"
}

func lineStart(text string, index int) int { return strings.LastIndex(text[:index], "\n") + 1 }

type span struct{ start, end, next int }

// bindingSpans は bindings の中身を & 区切りで (開始, 終了, 次の開始) に分ける。
func bindingSpans(masked string, start, end int) []span {
	var amps []int
	for i := start; i < end; i++ {
		if masked[i] == '&' {
			amps = append(amps, i)
		}
	}
	spans := make([]span, len(amps))
	for n, a := range amps {
		next := end
		if n+1 < len(amps) {
			next = amps[n+1]
		}
		spans[n] = span{a, a + len(strings.TrimRight(masked[a:next], spaces)), next}
	}
	return spans
}

func layerBindingSpans(masked, text string, n node) ([]span, error) {
	props, err := nodeProps(masked, text, n)
	if err != nil {
		return nil, err
	}
	for _, p := range props {
		if p.name != "bindings" || !p.hasValue {
			continue
		}
		value := masked[p.vspan[0]:p.vspan[1]]
		lt, gt := strings.Index(value, "<"), strings.LastIndex(value, ">")
		if lt < 0 || gt < lt {
			return nil, editErr("%s の bindings を読み取れません", n.name)
		}
		return bindingSpans(masked, p.vspan[0]+lt+1, p.vspan[0]+gt), nil
	}
	return nil, editErr("%s に bindings がありません", n.name)
}

// NodeInfo は編集フォームに出すノード 1 つ分。
type NodeInfo struct {
	Label string      `json:"label"`
	Name  string      `json:"name"`
	Note  string      `json:"note"`
	Props [][2]string `json:"props"`
}

// Prop は名前からプロパティの値を返す。
func (n NodeInfo) Prop(name string) (string, bool) {
	for _, p := range n.Props {
		if p[0] == name {
			return p[1], true
		}
	}
	return "", false
}

// Source は .keymap から読んだ「いまの値」。
type Source struct {
	Sections map[string][]NodeInfo `json:"sections"`
	Layers   [][]string            `json:"layers"`
}

var tailNoteRe = regexp.MustCompile(`^[ \t]*//([^\n]*)`)

// nodeNote はノードの直前 (空行をはさんでもよい) と開き括弧の後ろの // コメントを、説明として読む。
func nodeNote(text string, n node) string {
	lines := strings.Split(text[:lineStart(text, n.start)], "\n")
	lines = lines[:len(lines)-1]
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	var note []string
	for len(lines) > 0 && strings.HasPrefix(strings.TrimSpace(lines[len(lines)-1]), "//") {
		line := strings.TrimSpace(strings.TrimSpace(lines[len(lines)-1])[2:])
		note = append([]string{line}, note...)
		lines = lines[:len(lines)-1]
	}
	if m := tailNoteRe.FindStringSubmatch(text[n.open+1:]); m != nil {
		note = append(note, strings.TrimSpace(m[1]))
	}
	kept := note[:0]
	for _, line := range note {
		if line != "" {
			kept = append(kept, line)
		}
	}
	return strings.Join(kept, "\n")
}

// ReadSource は編集フォームに出す「いまの値」を .keymap から読む。
func ReadSource(text string) (*Source, error) {
	masked := Mask(text)
	src := &Source{Sections: map[string][]NodeInfo{}, Layers: [][]string{}}
	for _, section := range Sections {
		nodes, err := sectionNodes(masked, section)
		if err != nil {
			return nil, err
		}
		infos := []NodeInfo{}
		for _, n := range nodes {
			props, err := nodeProps(masked, text, n)
			if err != nil {
				return nil, err
			}
			info := NodeInfo{Label: n.label, Name: n.name, Note: nodeNote(text, n), Props: [][2]string{}}
			for _, p := range props {
				if section == "keymap" && p.name == "bindings" {
					continue
				}
				value := ""
				if p.hasValue {
					value = shown(p.value)
				}
				info.Props = append(info.Props, [2]string{p.name, value})
			}
			infos = append(infos, info)
			if section == "keymap" {
				spans, err := layerBindingSpans(masked, text, n)
				if err != nil {
					return nil, err
				}
				keys := make([]string, len(spans))
				for i, s := range spans {
					keys[i] = strings.Join(strings.Fields(text[s.start:s.end]), " ")
				}
				src.Layers = append(src.Layers, keys)
			}
		}
		src.Sections[section] = infos
	}
	return src, nil
}

var (
	bindingRe  = regexp.MustCompile(`^&[A-Za-z_]\w*(?: [\w(),.+\-]+)*$`)
	propNameRe = regexp.MustCompile(`^#?[A-Za-z][\w,-]*$`)
	nameRe     = regexp.MustCompile(`^[A-Za-z_][\w-]*$`)
	labelRe    = regexp.MustCompile(`^[A-Za-z_]\w*$`)
	restLineRe = regexp.MustCompile(`^[ \t]*\n`)
)

func cleanBinding(value string) (string, error) {
	binding := strings.Join(strings.Fields(value), " ")
	if !bindingRe.MatchString(binding) || strings.Count(binding, "(") != strings.Count(binding, ")") {
		return "", editErr("バインディングの書式が不正です (例: &kp TAB、&kp LC(A))")
	}
	return binding, nil
}

func cleanProps(props [][]string) ([][2]string, error) {
	var cleaned [][2]string
	for _, pair := range props {
		if len(pair) != 2 {
			return nil, errNotFound
		}
		name, value := strings.TrimSpace(pair[0]), shown(pair[1])
		if !propNameRe.MatchString(name) {
			return nil, editErr("プロパティ名が不正です: %s", name)
		}
		for _, c := range cleaned {
			if c[0] == name {
				return nil, editErr("プロパティ %s が重複しています", name)
			}
		}
		plain := Mask(value)
		balanced := strings.Count(plain, "<") == strings.Count(plain, ">") && strings.Count(plain, "(") == strings.Count(plain, ")")
		if strings.ContainsAny(plain, ";{}") || strings.Count(plain, `"`)%2 != 0 || !balanced {
			return nil, editErr("%s の値の書式が不正です (; や括弧の閉じ忘れなど)", name)
		}
		cleaned = append(cleaned, [2]string{name, value})
	}
	return cleaned, nil
}

type edit struct {
	start, end int
	value      string
}

// applySpans は後ろから差し替えて位置ずれを防ぐ。
func applySpans(text string, edits []edit) string {
	sort.SliceStable(edits, func(i, j int) bool {
		a, b := edits[i], edits[j]
		if a.start != b.start {
			return a.start > b.start
		}
		if a.end != b.end {
			return a.end > b.end
		}
		return a.value > b.value
	})
	for _, e := range edits {
		text = text[:e.start] + e.value + text[e.end:]
	}
	return text
}

func editKey(text string, layer, pos int, binding string) (string, error) {
	masked := Mask(text)
	nodes, err := sectionNodes(masked, "keymap")
	if err != nil {
		return "", err
	}
	if layer < 0 || layer >= len(nodes) {
		return "", errNotFound
	}
	spans, err := layerBindingSpans(masked, text, nodes[layer])
	if err != nil {
		return "", err
	}
	if pos < 0 || pos >= len(spans) {
		return "", errNotFound
	}
	s := spans[pos]
	gap := text[s.end:s.next]
	if gap != "" && strings.Trim(gap, " ") == "" {
		// 同じ行に次のキーが続くときは、列の位置をなるべく保つ
		padding := max(min(len(gap), 2), (s.next-s.start)-len(binding))
		return text[:s.start] + binding + strings.Repeat(" ", padding) + text[s.next:], nil
	}
	return text[:s.start] + binding + text[s.end:], nil
}

// ensureSection は combos / macros などのセクションが無ければ keymap の直前に作る。
func ensureSection(text, section string) (string, error) {
	masked := Mask(text)
	if _, open := findHead(masked, section); open >= 0 {
		return text, nil
	}
	start, _ := findHead(masked, "keymap")
	if start < 0 {
		return "", editErr("keymap ノードが見つかりません")
	}
	at := lineStart(text, start)
	indent := text[at:start]
	compatible := ""
	if c := sectionCompatible[section]; c != "" {
		compatible = indent + "    " + c + "\n"
	}
	return text[:at] + indent + section + " {\n" + compatible + indent + "};\n\n" + text[at:], nil
}

func checkNames(masked string, siblings []node, own *node, label, name string) error {
	if !nameRe.MatchString(name) {
		return editErr("名前は半角英数字と _ で入力してください")
	}
	if label != "" && !labelRe.MatchString(label) {
		return editErr("ラベルは半角英数字と _ で入力してください")
	}
	for i := range siblings {
		if siblings[i].name == name && (own == nil || siblings[i].start != own.start) {
			return editErr("%s という名前は既に使われています", name)
		}
	}
	if label != "" && (own == nil || label != own.label) {
		for _, m := range regexp.MustCompile(regexp.QuoteMeta(label)+`\s*:`).FindAllStringIndex(masked, -1) {
			if m[0] == 0 || !(isWord(masked[m[0]-1]) || masked[m[0]-1] == '&' || masked[m[0]-1] == '-') {
				return editErr("ラベル %s は既に使われています", label)
			}
		}
	}
	return nil
}

func transBlock(keyCount int) string {
	var rows []string
	for i := 0; i < keyCount; i += 10 {
		rows = append(rows, strings.TrimSuffix(strings.Repeat("&trans  ", min(10, keyCount-i)), "  "))
	}
	return "<\n" + strings.Join(rows, "\n") + "\n>"
}

func nodeSave(text, section string, index int, label, name string, rawProps [][]string, keyCount int) (string, error) {
	label, name = strings.TrimSpace(label), strings.TrimSpace(name)
	props, err := cleanProps(rawProps)
	if err != nil {
		return "", err
	}
	if section == "keymap" {
		for _, p := range props {
			if p[0] == "bindings" {
				return "", editErr("レイヤーの bindings は図のキーをクリックして編集してください")
			}
		}
	}
	head := name
	if label != "" {
		head = label + ": " + name
	}

	if index < 0 { // 追加
		if text, err = ensureSection(text, section); err != nil {
			return "", err
		}
		masked := Mask(text)
		start, end, _, err := nodeBody(masked, section)
		if err != nil {
			return "", err
		}
		siblings, err := children(masked, start, end)
		if err != nil {
			return "", err
		}
		if err := checkNames(masked, siblings, nil, label, name); err != nil {
			return "", err
		}
		if section == "keymap" {
			props = append(props, [2]string{"bindings", transBlock(keyCount)})
		}
		at := lineStart(text, end)
		inner := text[at:end] + "    "
		var lines strings.Builder
		for _, p := range props {
			lines.WriteString(inner + "    " + statement(inner+"    ", p[0], p[1]) + "\n")
		}
		return text[:at] + "\n" + inner + head + " {\n" + lines.String() + inner + "};\n" + text[at:], nil
	}

	masked := Mask(text)
	nodes, err := sectionNodes(masked, section)
	if err != nil {
		return "", err
	}
	if index >= len(nodes) {
		return "", errNotFound
	}
	n := nodes[index]
	if err := checkNames(masked, nodes, &n, label, name); err != nil {
		return "", err
	}
	current, err := nodeProps(masked, text, n)
	if err != nil {
		return "", err
	}
	wanted := map[string]string{}
	for _, p := range props {
		wanted[p[0]] = p[1]
	}
	var edits []edit
	if n.label != label || n.name != name {
		edits = append(edits, edit{n.start, n.open, head + " "})
	}
	have := map[string]bool{}
	for _, p := range current {
		have[p.name] = true
		if section == "keymap" && p.name == "bindings" {
			continue
		}
		a, b := p.span[0], p.span[1]
		at := lineStart(text, a)
		ownLine := strings.TrimSpace(text[at:a]) == ""
		want, keep := wanted[p.name]
		value := ""
		if p.hasValue {
			value = shown(p.value)
		}
		if !keep { // 削除 (行ごと消す)
			if rest := restLineRe.FindString(text[b:]); ownLine && rest != "" {
				a, b = at, b+len(rest)
			}
			edits = append(edits, edit{a, b, ""})
		} else if value != want {
			indent := ""
			if ownLine {
				indent = text[at:a]
			}
			edits = append(edits, edit{a, b, statement(indent, p.name, want)})
		}
	}
	var added strings.Builder
	at := lineStart(text, n.bodyEnd)
	indent := text[at:n.bodyEnd]
	for _, p := range props {
		if have[p[0]] {
			continue
		}
		if strings.TrimSpace(indent) != "" {
			return "", editErr("このノードにはプロパティを追加できません (1 行で書かれています)")
		}
		added.WriteString(indent + "    " + statement(indent+"    ", p[0], p[1]) + "\n")
	}
	if added.Len() > 0 {
		edits = append(edits, edit{at, at, added.String()})
	}
	text = applySpans(text, edits)

	if n.label != "" && label != "" && label != n.label { // &旧ラベル の参照も付け替える
		masked := Mask(text)
		var refs []edit
		for _, m := range regexp.MustCompile(`&`+regexp.QuoteMeta(n.label)).FindAllStringIndex(masked, -1) {
			if m[1] < len(masked) && (isWord(masked[m[1]]) || masked[m[1]] == '-') {
				continue
			}
			refs = append(refs, edit{m[0], m[1], "&" + label})
		}
		text = applySpans(text, refs)
	}
	return text, nil
}

func nodeDelete(text, section string, index int) (string, error) {
	nodes, err := sectionNodes(Mask(text), section)
	if err != nil {
		return "", err
	}
	if index < 0 || index >= len(nodes) {
		return "", errNotFound
	}
	n := nodes[index]
	a, b := lineStart(text, n.start), n.end
	if strings.HasPrefix(text[n.end:], "\n") {
		b++
	}
	if strings.HasSuffix(text[:a], "\n\n") {
		a--
	}
	return text[:a] + text[b:], nil
}

// Request は画面から送られてくる編集の内容。
type Request struct {
	Op      string     `json:"op"`
	Version int        `json:"version"`
	Layer   int        `json:"layer"`
	Pos     int        `json:"pos"`
	Binding string     `json:"binding"`
	Section string     `json:"section"`
	Index   int        `json:"index"`
	Label   string     `json:"label"`
	Name    string     `json:"name"`
	Props   [][]string `json:"props"`
}

// Apply は編集を 1 つ適用した .keymap の全文を返す。keyCount は新しいレイヤーに並べるキーの数。
func Apply(text string, req Request, keyCount int) (string, error) {
	if req.Op == "key" {
		binding, err := cleanBinding(req.Binding)
		if err != nil {
			return "", err
		}
		return editKey(text, req.Layer, req.Pos, binding)
	}
	known := false
	for _, section := range Sections {
		known = known || section == req.Section
	}
	if !known {
		return "", editErr("不明なセクションです")
	}
	switch req.Op {
	case "node-save":
		return nodeSave(text, req.Section, req.Index, req.Label, req.Name, req.Props, keyCount)
	case "node-delete":
		return nodeDelete(text, req.Section, req.Index)
	}
	return "", editErr("不明な操作です")
}

var defineRe = regexp.MustCompile(`(?m)^[ \t]*#define[ \t]+([A-Za-z_]\w*)[ \t]+(\d+)[ \t]*$`)

// Defines は `#define NAV 2` のように数値に名前を付けた定義を読む (レイヤー番号に名前を付けるのによく使う)。
// 式やマクロの展開はしない。
func Defines(text string) map[string]int {
	out := map[string]int{}
	for _, m := range defineRe.FindAllStringSubmatch(Mask(text), -1) {
		if n, err := strconv.Atoi(m[2]); err == nil {
			out[m[1]] = n
		}
	}
	return out
}

// Ints は `<1 2 NAV>` のような値から数値を取り出す。defines にある名前は数値に直す。
func Ints(value string, defines map[string]int) []int {
	out := []int{}
	for _, word := range strings.Fields(strings.NewReplacer("<", " ", ">", " ").Replace(value)) {
		if n, err := strconv.Atoi(word); err == nil {
			out = append(out, n)
		} else if n, ok := defines[word]; ok {
			out = append(out, n)
		}
	}
	return out
}
