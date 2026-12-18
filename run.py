"""Start all four ClaimDesk services with one command.

  backend API  ->  http://localhost:8000
  customer app ->  http://localhost:3000
  ops app      ->  http://localhost:3001
  garage app   ->  http://localhost:3002

Ctrl+C stops all four.
"""
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "backend"))

import server  # noqa: E402


def run_static(port, directory, label):
    # no-cache on everything static: the browser must revalidate HTML
    # before using its cached copy, so UI changes show up on a plain
    # reload (the ?v=N on asset URLs keeps versioned files fast).
    handler = partial(NoCacheHandler, directory=str(directory))
    httpd = ThreadingHTTPServer(("0.0.0.0", port), handler)
    print(f"  {label:<14} http://localhost:{port}", flush=True)
    httpd.serve_forever()


class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def run_backend():
    print(f"  {'backend API':<14} http://localhost:8000", flush=True)
    uvicorn.run(server.app, host="0.0.0.0", port=8000)


if __name__ == "__main__":
    print("ClaimDesk is starting:", flush=True)
    for port, folder, label in (
        (3000, ROOT / "customer-app", "customer app"),
        (3001, ROOT / "ops-app", "ops app"),
        (3002, ROOT / "garage-app", "garage app"),
    ):
        threading.Thread(
            target=run_static, args=(port, folder, label), daemon=True
        ).start()
    try:
        run_backend()
    except KeyboardInterrupt:
        print("\nClaimDesk stopped.")
