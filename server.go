package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/bugizbro/mappinger/internal/keymap"
)

type app struct {
	store *store
	web   fs.FS
	dev   string // 開発用: 画面のファイルを読むフォルダ
	mux   *http.ServeMux

	mu    sync.RWMutex
	hosts map[string]bool // 受け付ける Host ヘッダー
}

func newApp(files paths, web fs.FS, dev string) *app {
	a := &app{store: newStore(files), web: web, dev: dev, mux: http.NewServeMux(), hosts: map[string]bool{}}
	a.mux.HandleFunc("GET /{$}", a.index)
	a.mux.HandleFunc("GET /state", a.state)
	a.mux.HandleFunc("GET /events", a.events)
	a.mux.HandleFunc("POST /edit", a.edit)
	a.mux.Handle("GET /", http.FileServerFS(web))
	return a
}

func (a *app) allow(hosts ...string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, host := range hosts {
		a.hosts[host] = true
	}
}

// hostNames は、ブラウザが Host ヘッダーに書く形 (<名前>:<ポート>) を返す。
// ポート 80 のときはブラウザが ":80" を省くので、名前だけのものも含める。
func hostNames(port int, names ...string) []string {
	var hosts []string
	for _, name := range names {
		hosts = append(hosts, fmt.Sprintf("%s:%d", name, port))
		if port == 80 {
			hosts = append(hosts, name)
		}
	}
	return hosts
}

// ServeHTTP は、他サイトのページからこのサーバーを操作されないよう、Host と Origin を確かめてから処理する。
func (a *app) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.RLock()
	known := a.hosts[r.Host]
	a.mu.RUnlock()
	if origin := r.Header.Get("Origin"); !known || (origin != "" && origin != "http://"+r.Host) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	a.mux.ServeHTTP(w, r)
}

func (a *app) index(w http.ResponseWriter, r *http.Request) {
	page, err := fs.ReadFile(a.web, "index.html")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	files := a.store.files
	out := strings.NewReplacer("__NAME__", html.EscapeString(files.name()), "__KEYMAP__", html.EscapeString(files.shown())).Replace(string(page))
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprint(w, out)
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(value)
}

func (a *app) state(w http.ResponseWriter, r *http.Request) { writeJSON(w, a.store.current()) }

func (a *app) edit(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	var req keymap.Request
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, map[string]any{"error": "リクエストが不正です"})
		return
	}
	if err := a.store.edit(req); err != nil {
		var known *keymap.EditError
		if !errors.As(err, &known) {
			log.Printf("編集に失敗: %v", err)
		}
		writeJSON(w, map[string]any{"error": err.Error()})
		return
	}
	log.Printf("書き込みました: %s", req.Op)
	writeJSON(w, map[string]any{"ok": true})
}

// events は、キーマップが変わったことを画面に知らせる (Server-Sent Events)。
func (a *app) events(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	send := func(value any) {
		raw, _ := json.Marshal(value)
		fmt.Fprintf(w, "data: %s\n\n", raw)
		flusher.Flush()
	}
	state := a.store.current()
	version, assets := state.Version, a.assetStamp()
	send(map[string]any{"version": version, "boot": state.Boot})
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if state := a.store.current(); state.Version != version {
				version = state.Version
				send(map[string]any{"version": version, "boot": state.Boot})
			}
			if now := a.assetStamp(); now != assets {
				assets = now
				send(map[string]any{"reload": true})
			}
		}
	}
}

// assetStamp は、開発用フォルダの画面のファイルが変わったら変わる値。
func (a *app) assetStamp() string {
	if a.dev == "" {
		return ""
	}
	var b strings.Builder
	fs.WalkDir(a.web, ".", func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, err := d.Info(); err == nil {
				fmt.Fprintf(&b, "%s:%d;", path, info.ModTime().UnixNano())
			}
		}
		return nil
	})
	return b.String()
}

// tailscaleAddress は、この端末の Tailscale の IPv4 アドレスと名前。Tailscale が動いていなければ ok は false。
func tailscaleAddress() (ip string, names []string, ok bool) {
	exe, err := exec.LookPath("tailscale")
	if err != nil {
		exe = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
	}
	out, err := exec.Command(exe, "status", "--json").Output()
	if err != nil {
		return "", nil, false
	}
	var status struct {
		BackendState string
		Self         struct {
			DNSName      string
			TailscaleIPs []string
		}
	}
	if json.Unmarshal(out, &status) != nil || status.BackendState != "Running" {
		return "", nil, false
	}
	for _, candidate := range status.Self.TailscaleIPs {
		if strings.Contains(candidate, ".") {
			ip = candidate
			break
		}
	}
	if full := strings.TrimSuffix(status.Self.DNSName, "."); full != "" {
		names = []string{full, strings.Split(full, ".")[0]}
	}
	return ip, names, ip != ""
}

// serveTailnet は Tailscale のアドレスでも待ち受ける (tailnet の中からだけ届く)。
// 起動時に Tailscale が止まっていても、あとでオンになったら待ち受けを始める。
func (a *app) serveTailnet(port int) {
	for ; ; time.Sleep(10 * time.Second) {
		ip, names, ok := tailscaleAddress()
		if !ok {
			continue
		}
		listener, err := net.Listen("tcp", fmt.Sprintf("%s:%d", ip, port))
		if err != nil {
			log.Printf("Tailscale (%s) で待ち受けできません: %v", ip, err)
			continue
		}
		a.allow(hostNames(port, append([]string{ip}, names...)...)...)
		log.Printf("Tailscale: http://%s:%d/ でも表示中", append(names, ip)[0], port)
		http.Serve(listener, a)
	}
}
