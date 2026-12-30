#!/usr/bin/env python3
"""Tests scripts/upgrade-preflight.sh against a fake Cloudflare API."""

import json
import os
import sqlite3
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SCRIPT = Path(__file__).with_name("upgrade-preflight.sh")
MIGRATION = "0010_site_key_isolation.sql"
WORKERS = "/accounts/acc/workers/scripts"
DATABASES = "/accounts/acc/d1/database?name=acme-db"
QUERY = "/accounts/acc/d1/database/u1/query"


class FakeApi(BaseHTTPRequestHandler):
    def reply(self, sql=None):
        result = self.server.routes.get(self.path)
        if sql and isinstance(result, sqlite3.Connection):
            result = [{"success": True, "results": [{"name": n} for (n,) in result.execute(sql)]}]
        body = json.dumps({"success": result is not None, "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply()

    def do_POST(self):
        self.reply(json.loads(self.rfile.read(int(self.headers["Content-Length"])))["sql"])

    def log_message(self, *args):
        pass


def history(*names):
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("CREATE TABLE __alchemy_migrations (name TEXT)")
    conn.executemany("INSERT INTO __alchemy_migrations VALUES (?)", [(n,) for n in names])
    return conn


class UpgradePreflight(unittest.TestCase):
    def check(self, routes, code, message):
        server = HTTPServer(("127.0.0.1", 0), FakeApi)
        server.routes = routes
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run = subprocess.run(
                ["bash", str(SCRIPT), "acme"],
                env={
                    "PATH": os.environ["PATH"],
                    "CLOUDFLARE_API_TOKEN": "token",
                    "CLOUDFLARE_ACCOUNT_ID": "acc",
                    "CLOUDFLARE_API_BASE": f"http://127.0.0.1:{server.server_port}",
                },
                capture_output=True,
                text=True,
            )
        finally:
            server.shutdown()
            server.server_close()
        output = run.stdout + run.stderr
        self.assertEqual(run.returncode, code, output)
        self.assertIn(message, output)

    def test_upgrade_check(self):
        web = [{"id": "acme-web"}]
        db = [{"name": "acme-db-pr-1", "uuid": "u0"}, {"name": "acme-db", "uuid": "u1"}]
        too_old = "too old to upgrade"
        api_error = "unexpected Cloudflare API response"
        cases = {
            "new install": ({WORKERS: [{"id": "other"}]}, 0, "new install"),
            "0010 applied": ({WORKERS: web, DATABASES: db, QUERY: history("0009.sql", MIGRATION)}, 0, "safe to upgrade"),
            "0010 missing": ({WORKERS: web, DATABASES: db, QUERY: history("0009.sql")}, 1, too_old),
            "no fixed-name database": ({WORKERS: web, DATABASES: db[:1]}, 1, too_old),
            "worker list fails": ({}, 1, api_error),
            "database list fails": ({WORKERS: web}, 1, api_error),
            "query fails": ({WORKERS: web, DATABASES: db}, 1, api_error),
        }
        for name, case in cases.items():
            with self.subTest(name):
                self.check(*case)

    def test_migration_file_exists(self):
        self.assertTrue((SCRIPT.parent.parent / "apps/web/migrations" / MIGRATION).is_file())


if __name__ == "__main__":
    unittest.main()
