"""ブラウザに図と編集画面を出す HTTP サーバー。"""
import html
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .render import State

PACKAGE = Path(__file__).resolve().parent
WEB = PACKAGE / "web"
BOOT = str(time.time_ns())  # 起動ごとに変わる。ページはこれが変わったら読み込み直す


def page(target):
    """index.html に CSS と JS を埋め込んだ 1 枚のページ。"""
    def read(name):
        return (WEB / name).read_text("utf-8")

    parts = {
        "__CSS__": read("app.css"),
        "__JS__": read("app.js"),
        "__NAME__": html.escape(target.name),
        "__KEYMAP__": html.escape(target.shown_path),
    }
    # 埋め込んだ中身に偶然プレースホルダーと同じ文字列があっても置き換えないよう、1 回で差し替える
    return re.sub("|".join(parts), lambda m: parts[m.group()], read("index.html"))


def sources():
    return [*PACKAGE.glob("*.py"), *WEB.iterdir()]


def stamps():
    return {p: p.stat().st_mtime_ns for p in sources()}


def restart_on_change():
    """mappinger 自体 (Python / web) が書き換えられたら、同じ引数で起動し直す。"""
    stamp = stamps()
    while True:
        time.sleep(1)
        try:
            now = stamps()
            if now == stamp:
                continue
            stamp = now
            for p in PACKAGE.glob("*.py"):  # 書きかけで壊れている間は待つ
                compile(p.read_text("utf-8"), str(p), "exec")
        except (OSError, SyntaxError, ValueError) as exc:
            print(f"再起動を保留: {exc}")
            continue
        print("mappinger が変更されたので再起動します")
        args = [a for a in sys.argv[1:] if a != "--no-open"]
        os.execv(sys.executable, [sys.executable, "-m", "mappinger", *args, "--no-open"])


class Handler(BaseHTTPRequestHandler):
    hosts = set()
    state = None  # serve() が入れる

    def trusted(self):
        """他サイトのページからこのサーバーを操作されないようにする。"""
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        return host in self.hosts and origin in (None, f"http://{host}")

    def do_GET(self):
        if not self.trusted():
            return self.send_error(403)
        path, _, query = self.path.partition("?")
        if path == "/":
            self.reply(page(self.state.target).encode(), "text/html; charset=utf-8")
        elif path == "/state":
            state = {**self.state.current(), "boot": BOOT}
            if query == f"v={state['version']}":
                state = {"version": state["version"], "boot": BOOT}
            self.reply(json.dumps(state).encode(), "application/json")
        else:
            self.send_error(404)

    def do_POST(self):
        is_json = self.headers.get("Content-Type", "").startswith("application/json")
        if self.path != "/edit" or not self.trusted() or not is_json:
            return self.send_error(403)
        try:
            request = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            result = self.state.edit(request)
        except (ValueError, AttributeError):
            result = {"error": "リクエストが不正です"}
        self.reply(json.dumps(result).encode(), "application/json")

    def reply(self, body, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def tailscale_address():
    """この Mac の Tailscale の IPv4 アドレスと名前。Tailscale が動いていなければ None。"""
    exe = shutil.which("tailscale") or "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    try:
        out = subprocess.run([exe, "status", "--json"], capture_output=True, text=True, timeout=5).stdout
        status = json.loads(out)
        me = status["Self"]
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None
    ips = [ip for ip in me.get("TailscaleIPs") or [] if "." in ip]
    if status.get("BackendState") != "Running" or not ips:
        return None
    full = (me.get("DNSName") or "").rstrip(".")
    names = [name for name in (full, full.split(".")[0]) if name]
    return ips[0], names


def serve_tailnet(port):
    """Tailscale のアドレスでも待ち受ける (tailnet の中からだけ届く)。

    起動時に Tailscale が止まっていても、あとでオンになったら待ち受けを始める。
    """
    while True:
        found = tailscale_address()
        if found:
            ip, names = found
            try:
                server = ThreadingHTTPServer((ip, port), Handler)
            except OSError as exc:
                print(f"Tailscale ({ip}) で待ち受けできません: {exc}")
            else:
                Handler.hosts.update(f"{host}:{port}" for host in (ip, *names))
                print(f"Tailscale: http://{(names or [ip])[0]}:{port}/ (または http://{ip}:{port}/) でも表示中")
                server.serve_forever()
        time.sleep(10)


def serve(target, port, open_browser=True, tailscale=True):
    state = State(target)
    state.current()
    Handler.state = state
    Handler.hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=restart_on_change, daemon=True).start()
    if tailscale:
        threading.Thread(target=serve_tailnet, args=(port,), daemon=True).start()
    url = f"http://127.0.0.1:{port}/"
    print(f"{url} で表示中 (Ctrl+C で終了)")
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
