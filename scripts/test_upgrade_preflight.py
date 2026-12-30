#!/usr/bin/env python3
"""Tests scripts/upgrade-preflight.sh against a fake Cloudflare API.

The fake is strict: it checks the Authorization header and the exact `name`
query param, honours `page`/`per_page`, answers /query only for the matched
database uuid, and records any unexpected request so the test fails. The D1
query endpoint runs the exact SQL the script sends against a real sqlite3
database built from the repo's migrations, including a real
`__alchemy_migrations` table with one row per applied file.
"""

import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "upgrade-preflight.sh"
MIGRATIONS = sorted((REPO / "apps/web/migrations").glob("*.sql"))
TOKEN = "test-token"

HISTORY_DDL = """CREATE TABLE __alchemy_migrations (
    id INTEGER PRIMARY KEY,
    hash text NOT NULL,
    created_at numeric,
    name text,
    applied_at TEXT
)"""


def statements(path):
    return [s.strip() for s in Path(path).read_text().split("--> statement-breakpoint") if s.strip()]


def scratch_db():
    fd, path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    return path


def build_db(migrations_through=None, history=True):
    """Apply migration files to a scratch sqlite3 DB, recording one
    __alchemy_migrations row per applied file (unless history=False)."""
    path = scratch_db()
    conn = sqlite3.connect(path)
    files = MIGRATIONS if migrations_through is None else MIGRATIONS[:migrations_through]
    if history:
        conn.execute(HISTORY_DDL)
    for f in files:
        for stmt in statements(f):
            conn.executescript(stmt)
        if history:
            conn.execute(
                "INSERT INTO __alchemy_migrations (hash, created_at, name, applied_at) VALUES ('h', 0, ?, '')",
                (f.name,),
            )
    conn.commit()
    conn.close()
    return path


def build_partial_0010(k):
    """A 0009 database plus the first k statements of 0010, with no history
    row for 0010 — a migration that stopped partway."""
    path = build_db(migrations_through=9)
    conn = sqlite3.connect(path)
    for stmt in statements(MIGRATIONS[9])[:k]:
        conn.executescript(stmt)
    conn.commit()
    conn.close()
    return path


class FakeApi(BaseHTTPRequestHandler):
    def _send(self, payload, code=200):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _error(self):
        self._send({"success": False, "errors": [{"code": 10000, "message": "boom"}], "result": None})

    def _unexpected(self):
        self.server.unexpected.append(self.path)
        self._error()

    def _fails(self):
        return any(s in self.path for s in self.server.state.get("fail", []))

    def _raw(self):
        for s, (body, code) in self.server.state.get("raw", {}).items():
            if s in self.path:
                return body, code
        return None

    def do_GET(self):
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self._unexpected()
        raw = self._raw()
        if raw:
            return self._send(*raw)
        if self._fails():
            return self._error()
        state = self.server.state
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if parsed.path == "/accounts/acc/d1/database":
            if qs.get("name") != [state["db_name"]]:
                return self._unexpected()
            per_page = int(qs.get("per_page", ["100"])[0])
            page = int(qs.get("page", ["1"])[0])
            if state.get("endless"):
                return self._send({"success": True, "errors": [], "result": [
                    {"name": f"{state['db_name']}-other-{i}", "uuid": f"u{i}"}
                    for i in range(per_page)]})
            items = state["dbs"]
            start = (page - 1) * per_page
            return self._send({"success": True, "errors": [], "result": items[start:start + per_page]})
        if parsed.path == "/accounts/acc/workers/scripts":
            return self._send(
                {"success": True, "errors": [], "result": [{"id": w} for w in state["workers"]]}
            )
        self._unexpected()

    def do_POST(self):
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self._unexpected()
        raw = self._raw()
        if raw:
            return self._send(*raw)
        if self._fails():
            return self._error()
        parsed = urlparse(self.path)
        uuid = parsed.path.rsplit("/", 2)[-2] if parsed.path.endswith("/query") else None
        if uuid != self.server.state.get("matched_uuid"):
            return self._unexpected()
        length = int(self.headers["Content-Length"])
        sql = json.loads(self.rfile.read(length))["sql"]
        conn = sqlite3.connect(self.server.state["sqlite_path"])
        try:
            cur = conn.execute(sql)
            row = cur.fetchone()
            cols = [d[0] for d in cur.description]
            results = [dict(zip(cols, row))] if row else []
        finally:
            conn.close()
        self._send({"success": True, "errors": [], "result": [{"success": True, "results": results}]})

    def log_message(self, *args):
        pass


class PreflightCase(unittest.TestCase):
    maxDiff = None

    def run_script(self, state, name="noomers", confirmed=None):
        state.setdefault("db_name", f"{name}-db")
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeApi)
        server.state = state
        server.unexpected = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = {
            "PATH": os.environ["PATH"],
            "CLOUDFLARE_API_TOKEN": TOKEN,
            "CLOUDFLARE_ACCOUNT_ID": "acc",
            "CLOUDFLARE_API_BASE": f"http://127.0.0.1:{server.server_address[1]}",
        }
        if confirmed is not None:
            env["UPGRADE_CONFIRMED"] = confirmed
        try:
            proc = subprocess.run(
                ["bash", str(SCRIPT), name], env=env, capture_output=True, text=True
            )
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(server.unexpected, [], "script made unexpected API requests")
        return proc.returncode, proc.stdout + proc.stderr

    def db_state(self, path=None, migrations_through=None, **extra):
        if path is None:
            path = build_db(migrations_through)
        self.addCleanup(os.unlink, path)
        state = {"dbs": [{"name": "noomers-db", "uuid": "u1"}], "workers": ["noomers-web"],
                 "matched_uuid": "u1", "sqlite_path": path, "fail": []}
        state.update(extra)
        return state

    # --- no database ---
    def test_fresh_account_passes(self):
        code, out = self.run_script({"dbs": [], "workers": [], "fail": []})
        self.assertEqual(code, 0, out)
        self.assertIn("fresh install", out)

    def test_old_install_without_db_fails(self):
        code, out = self.run_script({"dbs": [], "workers": ["noomers-web"], "fail": []})
        self.assertEqual(code, 1, out)
        self.assertIn("predates 10 December 2026", out)

    def test_old_install_still_fails_when_confirmed(self):
        code, out = self.run_script(
            {"dbs": [], "workers": ["noomers-web"], "fail": []}, confirmed="true"
        )
        self.assertEqual(code, 1, out)

    def test_dev_deploy_worker_fails(self):
        code, out = self.run_script(
            {"dbs": [{"name": "noomers-db-dev", "uuid": "u2"}], "workers": ["noomers-web"],
             "fail": []},
            confirmed="true",
        )
        self.assertEqual(code, 1, out)
        self.assertIn("dev deploy", out)

    def test_similar_db_name_with_worker_fails(self):
        # The name filter is a prefix match: "noomers-db-old" must not count.
        code, out = self.run_script(
            {"dbs": [{"name": "noomers-db-old", "uuid": "u9"}], "workers": ["noomers-web"],
             "fail": []}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("predates 10 December 2026", out)

    # --- response validation fails closed ---
    def test_null_result_on_databases_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": [], "fail": [],
             "raw": {"d1/database?": (b'{"success": true, "result": null}', 200)}}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_null_result_on_workers_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": ["noomers-web"], "fail": [],
             "raw": {"workers/scripts": (b'{"success": true, "result": null}', 200)}}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_matching_db_with_null_uuid_fails(self):
        code, out = self.run_script(
            {"dbs": [{"name": "noomers-db", "uuid": None}], "workers": ["noomers-web"],
             "fail": []}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("no usable uuid", out)

    def test_non_json_body_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": [], "fail": [],
             "raw": {"d1/database?": (b"<html>not json</html>", 200)}}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_http_500_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": [], "fail": [],
             "raw": {"d1/database?": (b'{"success": false, "errors": [], "result": null}', 500)}}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_inner_query_failure_fails(self):
        state = self.db_state(migrations_through=10)
        state["raw"] = {"/query": (b'{"success": true, "result": [{"success": false}]}', 200)}
        code, out = self.run_script(state, confirmed="true")
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_endless_pages_fail(self):
        code, out = self.run_script(
            {"dbs": [], "workers": [], "fail": [], "endless": True}
        )
        self.assertEqual(code, 1, out)
        self.assertIn("did not converge", out)

    # --- pagination finds the exact database ---
    def paged_state(self, migrations_through):
        # The target sits on page 2 behind 105 names that share the prefix.
        path = build_db(migrations_through)
        self.addCleanup(os.unlink, path)
        similar = [{"name": f"noomers-db-{i}", "uuid": f"s{i}"} for i in range(105)]
        return {"dbs": similar + [{"name": "noomers-db", "uuid": "u1"}],
                "workers": ["noomers-web"], "matched_uuid": "u1",
                "sqlite_path": path, "fail": []}

    def test_db_on_page_two_at_0010_passes(self):
        code, out = self.run_script(self.paged_state(migrations_through=10))
        self.assertEqual(code, 0, out)
        self.assertIn("0010 or newer", out)

    def test_db_on_page_two_at_0009_gated(self):
        code, out = self.run_script(self.paged_state(migrations_through=9))
        self.assertEqual(code, 1, out)
        self.assertIn("maintenance window", out)

    # --- database exists ---
    def test_empty_db_passes(self):
        path = scratch_db()
        state = self.db_state(path=path)
        code, out = self.run_script(state)
        self.assertEqual(code, 0, out)
        self.assertIn("never run", out)

    def test_only_cf_kv_passes(self):
        path = scratch_db()
        conn = sqlite3.connect(path)
        conn.execute("CREATE TABLE _cf_KV (key TEXT)")
        conn.close()
        code, out = self.run_script(self.db_state(path=path))
        self.assertEqual(code, 0, out)
        self.assertIn("never run", out)

    def test_only_empty_history_passes(self):
        path = scratch_db()
        conn = sqlite3.connect(path)
        conn.execute(HISTORY_DDL)
        conn.close()
        code, out = self.run_script(self.db_state(path=path))
        self.assertEqual(code, 0, out)
        self.assertIn("never run", out)

    def test_tables_without_history_fails(self):
        state = self.db_state(path=build_db(migrations_through=9, history=False))
        code, out = self.run_script(state)
        self.assertEqual(code, 1, out)
        self.assertIn("unrecognised migration state", out)

    def test_schema_0009_unconfirmed_fails(self):
        code, out = self.run_script(self.db_state(migrations_through=9))
        self.assertEqual(code, 1, out)
        self.assertIn("maintenance window", out)

    def test_schema_0009_confirmed_passes(self):
        code, out = self.run_script(self.db_state(migrations_through=9), confirmed="true")
        self.assertEqual(code, 0, out)
        self.assertIn("Maintenance window confirmed", out)

    def test_schema_0009_confirmed_false_fails(self):
        code, out = self.run_script(self.db_state(migrations_through=9), confirmed="false")
        self.assertEqual(code, 1, out)
        self.assertIn("maintenance window", out)

    def test_schema_0009_confirmed_empty_fails(self):
        code, out = self.run_script(self.db_state(migrations_through=9), confirmed="")
        self.assertEqual(code, 1, out)
        self.assertIn("maintenance window", out)

    def test_schema_0010_passes(self):
        code, out = self.run_script(self.db_state(migrations_through=10))
        self.assertEqual(code, 0, out)
        self.assertIn("0010 or newer", out)

    def test_schema_latest_passes(self):
        code, out = self.run_script(self.db_state())
        self.assertEqual(code, 0, out)
        self.assertIn("0010 or newer", out)

    def test_half_applied_0010_fails(self):
        n = len(statements(MIGRATIONS[9]))
        for k in range(1, n + 1):
            with self.subTest(statements_applied=k):
                state = self.db_state(path=build_partial_0010(k))
                code, out = self.run_script(state, confirmed="true")
                self.assertEqual(code, 1, out)
                self.assertIn("stopped partway", out)

    # --- API errors fail closed, even confirmed ---
    def test_d1_list_error_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": [], "fail": ["/d1/database?name="]}, confirmed="true"
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_workers_list_error_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": ["noomers-web"], "fail": ["/workers/scripts"]},
            confirmed="true",
        )
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    def test_d1_query_error_fails(self):
        state = self.db_state(migrations_through=10)
        state["fail"] = ["/query"]
        code, out = self.run_script(state, confirmed="true")
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)

    # --- hyphenated project name ---
    def test_hyphenated_name_fresh(self):
        code, out = self.run_script({"dbs": [], "workers": [], "fail": []}, name="my-app")
        self.assertEqual(code, 0, out)
        self.assertIn("fresh install", out)

    def test_hyphenated_name_old_install_fails(self):
        code, out = self.run_script(
            {"dbs": [], "workers": ["my-app-web"], "fail": []}, name="my-app"
        )
        self.assertEqual(code, 1, out)
        self.assertIn("predates 10 December 2026", out)


if __name__ == "__main__":
    unittest.main()
