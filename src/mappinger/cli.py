"""コマンドライン: mappinger [zmk-config のパス] [--keymap FILE] [--port N] …"""
import argparse
import sys

from . import __version__
from .render import TargetError, locate
from .server import serve


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="mappinger", description="ZMK キーマップのライブプレビュー兼エディタ"
    )
    parser.add_argument("repo", nargs="?", default=".", help="zmk-config のパス (既定: カレントディレクトリ)")
    parser.add_argument("--keymap", help=".keymap のパス (既定: <repo>/config/*.keymap)")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-open", action="store_true", help="ブラウザを自動で開かない")
    parser.add_argument("--no-tailscale", action="store_true", help="Tailscale からのアクセスを受け付けない")
    parser.add_argument("--version", action="version", version=f"mappinger {__version__}")
    args = parser.parse_args(argv)

    try:
        target = locate(args.repo, args.keymap)
    except TargetError as exc:
        sys.exit(str(exc))
    sys.stdout.reconfigure(line_buffering=True)
    serve(target, args.port, open_browser=not args.no_open, tailscale=not args.no_tailscale)


if __name__ == "__main__":
    main()
