"""Start all three ClaimDesk services with one command.

  backend API  ->  http://localhost:8000
  customer app ->  http://localhost:3000
  ops app      ->  http://localhost:3001

Ctrl+C stops all three.
"""
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "backend"))

import db          # noqa: E402
import server      # noqa: E402  (our Flask app)


def run_static(port, directory, label):
    handler = partial(SimpleHTTPRequestHandler, directory=str(directory))
    httpd = ThreadingHTTPServer(("0.0.0.0", port), handler)
    print(f"  {label:<14} http://localhost:{port}", flush=True)
    httpd.serve_forever()


def run_backend():
    print(f"  {'backend API':<14} http://localhost:8000", flush=True)
    server.app.run(host="0.0.0.0", port=8000, threaded=True,
                   use_reloader=False)


if __name__ == "__main__":
    # Fault tolerance: if the database file is missing or half-built,
    # a fresh start recreates and reseeds it automatically.
    db.init_db()

    import logging
    logging.getLogger("werkzeug").setLevel(logging.WARNING)

    print("ClaimDesk is starting:", flush=True)
    for port, folder, label in (
        (3000, ROOT / "customer-app", "customer app"),
        (3001, ROOT / "ops-app", "ops app"),
    ):
        threading.Thread(
            target=run_static, args=(port, folder, label), daemon=True
        ).start()
    try:
        run_backend()
    except KeyboardInterrupt:
        print("\nClaimDesk stopped.")
