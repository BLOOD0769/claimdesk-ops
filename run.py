"""Start all four ClaimDesk services with one command.

  backend API  ->  http://localhost:8000
  customer app ->  http://localhost:3000
  ops app      ->  http://localhost:3001
  garage app   ->  http://localhost:3002

Ctrl+C stops all four.
"""
import os
import sys
import threading
import time
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "backend"))

import db          # noqa: E402
import server      # noqa: E402  (our Flask app)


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
    server.app.run(host="0.0.0.0", port=8000, threaded=True,
                   use_reloader=False)


def run_sla_scheduler():
    """B5's schedule: the SLA job also runs on a timer, not only on
    demand. Interval is hours (default 6) so a live demo is never
    disturbed mid-flight; set CLAIMDESK_SLA_INTERVAL=0 to disable. The
    job computes against the real clock and is idempotent per episode
    (S1 self-cools 72h, S2 closes the claim, S3 raises one breach per
    status episode)."""
    interval_h = float(os.environ.get("CLAIMDESK_SLA_INTERVAL", "6"))
    if interval_h <= 0:
        print("  sla schedule   disabled (CLAIMDESK_SLA_INTERVAL=0)", flush=True)
        return
    from engine import sla as engine_sla

    def loop():
        while True:
            time.sleep(interval_h * 3600)
            now = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
            try:
                with db.connect() as conn:
                    actions = engine_sla.run_sla(conn, now)
                if actions:
                    print(f"  sla schedule   {now} -> {actions}", flush=True)
            except Exception as e:  # noqa: BLE001  (a schedule never dies)
                print(f"  sla schedule   error: {e}", flush=True)

    threading.Thread(target=loop, daemon=True).start()
    print(f"  sla schedule   every {interval_h:g}h (plus on-demand run-sla)", flush=True)


if __name__ == "__main__":
    # Fault tolerance: if the database file is missing or half-built,
    # a fresh start recreates and reseeds it automatically.
    db.init_db()

    import logging
    logging.getLogger("werkzeug").setLevel(logging.WARNING)

    print("ClaimDesk is starting:", flush=True)
    run_sla_scheduler()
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
