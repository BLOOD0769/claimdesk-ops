"""Start ClaimDesk with one command.

  python run.py          backend API on :8000 + the built React portals
                         customer :3000 · ops :3001 · garage :3002
                         (build them first: npm --prefix web run build)
  python run.py --api    backend API only, for `npm --prefix web run dev`
                         (Vite serves the portals with hot reload)

Ctrl+C stops everything.
"""
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "web" / "dist"
sys.path.insert(0, str(ROOT / "backend"))

import server  # noqa: E402

PORTALS = (
    (3000, "customer", "customer app"),
    (3001, "ops", "ops app"),
    (3002, "garage", "garage app"),
)


class PortalHandler(SimpleHTTPRequestHandler):
    # Explicit types: on Windows the registry can map .js to text/plain,
    # and browsers refuse to run ES modules served that way.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
        ".woff": "font/woff",
        ".json": "application/json",
        ".map": "application/json",
    }

    def end_headers(self):
        # Hashed assets can be cached forever; index.html must revalidate so
        # a new build shows up on a plain reload.
        if self.path.startswith("/assets/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *_args):
        pass  # keep the console for the API log


def run_static(port, directory, label):
    handler = partial(PortalHandler, directory=str(directory))
    httpd = ThreadingHTTPServer(("0.0.0.0", port), handler)
    print(f"  {label:<14} http://localhost:{port}", flush=True)
    httpd.serve_forever()


def main():
    api_only = "--api" in sys.argv[1:]
    print("ClaimDesk is starting:", flush=True)
    if not api_only:
        missing = [name for _, name, _ in PORTALS if not (DIST / name / "index.html").exists()]
        if missing:
            print("  ! The React portals aren't built yet. Run:\n"
                  "      npm --prefix web install\n"
                  "      npm --prefix web run build\n"
                  "    then start again (or use `python run.py --api` with "
                  "`npm --prefix web run dev`). Starting the API only.", flush=True)
        else:
            for port, name, label in PORTALS:
                threading.Thread(target=run_static, args=(port, DIST / name, label),
                                 daemon=True).start()
    print(f"  {'backend API':<14} http://localhost:8000", flush=True)
    try:
        uvicorn.run(server.app, host="0.0.0.0", port=8000)
    except KeyboardInterrupt:
        print("\nClaimDesk stopped.")


if __name__ == "__main__":
    main()
