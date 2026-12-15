// mappinger: ZMK キーマップのライブプレビュー兼エディタ。
//
// Copyright (C) 2026 bugizbro
// SPDX-License-Identifier: GPL-3.0-or-later
//
//	mappinger [オプション] [zmk-config のパス]
//
// zmk-config の config/<名前>.keymap を読んでブラウザに表示し、画面での編集を .keymap に書き戻す。
package main

import (
	"embed"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

//go:embed web
var embedded embed.FS

func main() {
	log.SetFlags(log.Ltime)
	keymapFlag := flag.String("keymap", "", "編集する .keymap (既定: <repo>/config/*.keymap)")
	layoutFlag := flag.String("layout", "", "物理レイアウトの JSON (既定: .keymap と同じ名前の .json)")
	port := flag.Int("port", 8765, "待ち受けポート")
	noOpen := flag.Bool("no-open", false, "ブラウザを自動で開かない")
	noTailscale := flag.Bool("no-tailscale", false, "Tailscale からのアクセスを受け付けない")
	dev := flag.String("dev", "", "画面のファイルをこのフォルダから読む (開発用。変更するとページを読み込み直す)")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "使い方: mappinger [オプション] [zmk-config のパス (既定: カレントディレクトリ)]")
		flag.PrintDefaults()
	}
	flag.Parse()

	repo := "."
	if flag.NArg() > 0 {
		repo = flag.Arg(0)
	}
	files, err := locate(repo, *keymapFlag, *layoutFlag)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}

	var web fs.FS
	if *dev != "" {
		web = os.DirFS(*dev)
	} else if web, err = fs.Sub(embedded, "web"); err != nil {
		log.Fatal(err)
	}

	app := newApp(files, web, *dev)
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		log.Fatalf("ポート %d で待ち受けできません: %v", *port, err)
	}
	// -port 0 のときは空いているポートが割り当てられるので、実際に待ち受けているポートを使う
	actual := listener.Addr().(*net.TCPAddr).Port
	app.allow(hostNames(actual, "127.0.0.1", "localhost")...)
	if !*noTailscale {
		go app.serveTailnet(actual)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", actual)
	log.Printf("%s を %s で表示中 (Ctrl+C で終了)", files.shown(), url)
	if !*noOpen {
		openBrowser(url)
	}
	log.Fatal(http.Serve(listener, app))
}

// paths は読むファイルの場所。
type paths struct {
	repo, keymap, layout string
	layoutGiven          bool // -layout で指定された (無いときに黙って格子で代用しない)
}

func (p paths) name() string { return strings.TrimSuffix(filepath.Base(p.keymap), ".keymap") }

// shown は画面やログに出す .keymap の場所 (zmk-config からの相対パス)。
func (p paths) shown() string {
	if rel, err := filepath.Rel(p.repo, p.keymap); err == nil && !strings.HasPrefix(rel, "..") {
		return rel
	}
	return p.keymap
}

func locate(repo, keymap, layout string) (paths, error) {
	repo, err := filepath.Abs(repo)
	if err != nil {
		return paths{}, err
	}
	if keymap == "" {
		// filepath.Glob は使わない (パスに [ ] * ? があると、パターンとして解釈されて見つからない)
		entries, err := os.ReadDir(filepath.Join(repo, "config"))
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return paths{}, fmt.Errorf("config を読めません: %v", err)
		}
		var found []string
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".keymap") {
				found = append(found, filepath.Join(repo, "config", entry.Name()))
			}
		}
		switch len(found) {
		case 0:
			return paths{}, fmt.Errorf("%s に config/*.keymap が見つかりません。zmk-config のパスか --keymap を指定してください", repo)
		case 1:
			keymap = found[0]
		default:
			return paths{}, fmt.Errorf(".keymap が複数あります。--keymap で指定してください:\n  %s", strings.Join(found, "\n  "))
		}
	}
	if keymap, err = filepath.Abs(keymap); err != nil {
		return paths{}, err
	}
	if _, err := os.Stat(keymap); err != nil {
		return paths{}, fmt.Errorf(".keymap を開けません: %v", err)
	}
	given := layout != ""
	if given {
		file, err := os.Open(layout)
		if err != nil {
			return paths{}, fmt.Errorf("レイアウトを開けません: %v", err)
		}
		file.Close()
	} else {
		layout = strings.TrimSuffix(keymap, ".keymap") + ".json"
	}
	return paths{repo: repo, keymap: keymap, layout: layout, layoutGiven: given}, nil
}

func openBrowser(url string) {
	command := map[string][]string{"darwin": {"open"}, "windows": {"rundll32", "url.dll,FileProtocolHandler"}}[runtime.GOOS]
	if command == nil {
		command = []string{"xdg-open"}
	}
	if err := exec.Command(command[0], append(command[1:], url)...).Start(); err != nil {
		log.Printf("ブラウザを開けませんでした: %v", err)
	}
}
