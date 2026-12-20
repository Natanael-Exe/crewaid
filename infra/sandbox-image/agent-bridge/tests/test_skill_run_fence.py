#!/usr/bin/env python3
"""PR 3.2 — Skills v2 (D-252): the bridge's skill-run fence.

A skill runs as `bot` on the same machine as every seat, so code inside a run
can reach 127.0.0.1:7070 like anything else here. The fence has three parts:

* a bearer token minted per run, bound to the run's seat, handed to the
  runner on stdin and accepted for exactly one call — starting its own seat's
  browser;
* a peer check: a local request from a process inside a live run's
  session must carry that token, so the script itself (which never holds it)
  cannot call the bridge at all;
* a page in a seat's Chrome is refused by its `Sec-Fetch-Site` header too, so
  `ctx.page.goto('http://127.0.0.1:7070/...')` is not a way around either.

And the bridge stops the runner when the orchestrator stops waiting, so a
cancelled turn does not leave a skill driving the seat.
"""

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest import mock

BRIDGE_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))
SPEC = importlib.util.spec_from_file_location("crewaid_agent_bridge_fence", BRIDGE_DIR / "bridge.py")
assert SPEC is not None and SPEC.loader is not None
bridge = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = bridge
SPEC.loader.exec_module(bridge)

SEAT = {"seatId": "seat-a", "botId": "bot-a", "display": ":10", "cdpPort": 9301}


class Server:
    def __enter__(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), bridge.BridgeHandler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, method, path, body=None, headers=None):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        raw = response.read()
        connection.close()
        try:
            return response.status, json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return response.status, raw


class TokenScopeTests(unittest.TestCase):
    def setUp(self):
        self.token = bridge.SKILL_TOKENS.mint(SEAT)

    def tearDown(self):
        bridge.SKILL_TOKENS.revoke(self.token)

    def bearer(self, token=None):
        return {"Authorization": f"Bearer {token or self.token}", "Content-Type": "application/json"}

    def test_a_token_starts_its_own_seats_browser(self):
        with Server() as server, mock.patch.object(
            bridge.SEATS, "ensure_browser", return_value=dict(SEAT, browserReady=True)
        ) as ensure:
            status, body = server.request(
                "POST", "/seats/browser", json.dumps({"botId": "bot-a"}), self.bearer()
            )
        self.assertEqual(status, 200, body)
        ensure.assert_called_once()

    def test_a_token_cannot_reach_another_bots_seat(self):
        with Server() as server, mock.patch.object(bridge.SEATS, "ensure_browser") as ensure:
            status, body = server.request(
                "POST", "/seats/browser", json.dumps({"botId": "bot-b"}), self.bearer()
            )
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "BRIDGE_TOKEN_SCOPE")
        ensure.assert_not_called()

    def test_a_token_reaches_no_other_route(self):
        with Server() as server, mock.patch.object(bridge, "capture_screenshot") as capture:
            for method, path, body in (
                ("POST", "/seats/control?botId=bot-a", json.dumps({"action": "release", "token": "x"})),
                ("POST", "/skill/run?botId=bot-b", json.dumps({"script": "x", "params": {}})),
                ("POST", "/exec", ""),
                ("GET", "/seats", None),
                ("GET", "/screenshot?botId=bot-b", None),
                ("GET", "/processes", None),
            ):
                status, answer = server.request(method, path, body, self.bearer())
                self.assertEqual(status, 403, path)
                self.assertEqual(answer["code"], "BRIDGE_TOKEN_SCOPE", path)
        capture.assert_not_called()

    def test_an_unknown_or_revoked_token_is_401(self):
        with Server() as server:
            status, body = server.request(
                "POST", "/seats/browser", json.dumps({"botId": "bot-a"}), self.bearer("not-a-live-token")
            )
            self.assertEqual(status, 401)
            self.assertEqual(body["code"], "BRIDGE_TOKEN_INVALID")
            bridge.SKILL_TOKENS.revoke(self.token)
            status, body = server.request(
                "POST", "/seats/browser", json.dumps({"botId": "bot-a"}), self.bearer()
            )
            self.assertEqual(status, 401)


class PeerFenceTests(unittest.TestCase):
    def test_a_process_inside_a_live_run_is_refused_without_the_token(self):
        token = bridge.SKILL_TOKENS.mint(SEAT)
        bridge.SKILL_TOKENS.bind_session(token, 4242)
        try:
            with Server() as server, mock.patch.object(
                bridge, "peer_skill_session", return_value=4242
            ), mock.patch.object(bridge.SEATS, "ensure_browser") as ensure:
                status, body = server.request(
                    "POST", "/seats/browser", json.dumps({"botId": "bot-a"}),
                    {"Content-Type": "application/json"},
                )
            self.assertEqual(status, 403)
            self.assertEqual(body["code"], "SKILL_RUN_REFUSED")
            ensure.assert_not_called()
        finally:
            bridge.SKILL_TOKENS.revoke(token)

    def test_a_process_outside_every_run_is_served_as_before(self):
        token = bridge.SKILL_TOKENS.mint(SEAT)
        bridge.SKILL_TOKENS.bind_session(token, 4242)
        try:
            with Server() as server, mock.patch.object(
                bridge, "peer_skill_session", return_value=None
            ), mock.patch.object(bridge, "capture_screenshot", return_value=bridge.PNG_SIGNATURE + b"x"):
                status, _ = server.request("GET", "/screenshot")
            self.assertEqual(status, 200)
        finally:
            bridge.SKILL_TOKENS.revoke(token)

    def test_no_peer_lookup_happens_while_no_run_is_live(self):
        with Server() as server, mock.patch.object(
            bridge, "peer_skill_session", side_effect=AssertionError("looked up")
        ), mock.patch.object(bridge, "capture_screenshot", return_value=bridge.PNG_SIGNATURE + b"x"):
            status, _ = server.request("GET", "/screenshot")
        self.assertEqual(status, 200)

    @unittest.skipUnless(sys.platform.startswith("linux"), "the bridge uses Linux /proc")
    def test_a_local_client_on_a_different_address_is_fenced_by_its_live_session(self):
        token = bridge.SKILL_TOKENS.mint(SEAT)
        bridge.SKILL_TOKENS.bind_session(token, os.getsid(0))
        try:
            # Exercise the actual accepted socket and /proc lookup, with a
            # source address outside the old loopback allowlist.
            with Server() as server, mock.patch.object(bridge.SEATS, "ensure_browser") as ensure:
                connection = HTTPConnection(
                    "127.0.0.1", server.server.server_port, timeout=5,
                    source_address=("127.0.0.2", 0),
                )
                try:
                    connection.request(
                        "POST", "/seats/browser", json.dumps({"botId": "bot-a"}),
                        {"Content-Type": "application/json"},
                    )
                    response = connection.getresponse()
                    self.assertEqual(response.status, 403)
                    self.assertEqual(json.loads(response.read())["code"], "SKILL_RUN_REFUSED")
                finally:
                    connection.close()
            ensure.assert_not_called()
        finally:
            bridge.SKILL_TOKENS.revoke(token)

    def test_a_page_navigation_is_refused_by_its_fetch_metadata(self):
        with Server() as server:
            status, body = server.request("GET", "/seats", None, {"Sec-Fetch-Site": "none"})
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "BROWSER_REQUEST_REFUSED")


class PeerSessionLookupTests(unittest.TestCase):
    """`peer_skill_session` reads /proc: the client's socket, then who holds it."""

    CLIENT = ("127.0.0.1", 50123)
    SERVER = ("127.0.0.1", 7070)

    def proc(self, *, client_port, server_port, inode, pid, session, fd_target, addr_hex="0100007F"):
        root = pathlib.Path(tempfile.mkdtemp(prefix="crewaid-proc-"))
        (root / "net").mkdir()
        header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
        server_side = f"   0: {addr_hex}:{server_port:04X} {addr_hex}:{client_port:04X} 01 00000000:00000000 00:00000000 00000000  1000        0 9999 1\n"
        client_side = f"   1: {addr_hex}:{client_port:04X} {addr_hex}:{server_port:04X} 01 00000000:00000000 00:00000000 00000000  1000        0 {inode} 1\n"
        (root / "net" / "tcp").write_text(header + server_side + client_side)
        (root / "net" / "tcp6").write_text(header)
        process = root / str(pid)
        (process / "fd").mkdir(parents=True)
        (process / "stat").write_text(f"{pid} (node runner) S 1 {session} {session} 0 -1 4194560\n")
        os.symlink(fd_target, process / "fd" / "3")
        (root / "self").mkdir()
        return str(root)

    def test_finds_the_run_session_holding_the_clients_socket(self):
        root = self.proc(client_port=50123, server_port=7070, inode=4242, pid=321, session=300,
                         fd_target="socket:[4242]")
        self.assertEqual(bridge.peer_skill_session(self.CLIENT, self.SERVER, {300}, proc_root=root), 300)

    def test_answers_none_for_a_socket_held_outside_every_run(self):
        root = self.proc(client_port=50123, server_port=7070, inode=4242, pid=321, session=300,
                         fd_target="socket:[4242]")
        self.assertIsNone(bridge.peer_skill_session(self.CLIENT, self.SERVER, {999}, proc_root=root))

    def test_answers_none_when_the_socket_is_not_found(self):
        root = self.proc(client_port=50123, server_port=7070, inode=4242, pid=321, session=300,
                         fd_target="socket:[1]")
        self.assertIsNone(bridge.peer_skill_session(self.CLIENT, self.SERVER, {300}, proc_root=root))

    def test_answers_none_when_proc_is_unreadable(self):
        self.assertIsNone(bridge.peer_skill_session(self.CLIENT, self.SERVER, {300}, proc_root="/nonexistent-proc"))

    def test_reused_ports_are_matched_by_both_addresses(self):
        root = self.proc(client_port=50123, server_port=7070, inode=4242, pid=321, session=300,
                         fd_target="socket:[4242]", addr_hex="0F00000A")
        table = pathlib.Path(root) / "net" / "tcp"
        header, server, client = table.read_text().splitlines()
        # A separate loopback connection with the same ports appears first.
        other = client.replace("0F00000A", "0100007F").replace("4242", "1234")
        table.write_text("\n".join([header, other, server, client]))
        self.assertEqual(bridge.peer_skill_session(
            ("10.0.0.15", 50123), ("10.0.0.15", 7070), {300}, proc_root=root
        ), 300)
        for peer, local in [("10.0.0.16", "10.0.0.15"), ("10.0.0.15", "127.0.0.1")]:
            self.assertIsNone(bridge.peer_skill_session(
                (peer, 50123), (local, 7070), {300}, proc_root=root
            ))

    def test_finds_ipv4_client_using_a_dual_stack_socket(self):
        root = self.proc(client_port=50123, server_port=7070, inode=4242, pid=321, session=300,
                         fd_target="socket:[4242]", addr_hex="0000000000000000FFFF00000100007F")
        net = pathlib.Path(root) / "net"
        (net / "tcp").replace(net / "tcp6")
        self.assertEqual(bridge.peer_skill_session(
            self.CLIENT, self.SERVER, {300}, proc_root=root
        ), 300)

    def test_finds_the_client_socket_when_it_is_not_on_loopback(self):
        root = self.proc(
            client_port=50123,
            server_port=7070,
            inode=4242,
            pid=321,
            session=300,
            fd_target="socket:[4242]",
            addr_hex="0F00000A",
        )
        self.assertEqual(bridge.peer_skill_session(
            ("10.0.0.15", 50123), ("10.0.0.15", 7070), {300}, proc_root=root
        ), 300)


class RunnerHandoffTests(unittest.TestCase):
    def test_the_token_rides_stdin_never_argv_or_env(self):
        captured = []

        def fake(cmd, **kwargs):
            captured.append((cmd, kwargs))
            pathlib.Path(cmd[2]).write_text(json.dumps({"ok": True, "result": None, "logs": []}))
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        status, _ = bridge.run_skill("script", {}, fake, seat=SEAT, token="tok-secret-123")
        self.assertEqual(status, 200)
        (cmd, kwargs), = captured
        self.assertEqual(json.loads(kwargs["input"])["bridgeToken"], "tok-secret-123")
        self.assertNotIn("tok-secret-123", " ".join(cmd))
        self.assertNotIn("tok-secret-123", json.dumps(kwargs.get("env") or {}))

    def test_the_http_route_mints_a_token_per_run_and_revokes_it_after(self):
        inputs = []

        def fake(cmd, **kwargs):
            inputs.append(json.loads(kwargs["input"]))
            self.assertTrue(bridge.SKILL_TOKENS.active())
            pathlib.Path(cmd[2]).write_text(json.dumps({"ok": True, "result": 1, "logs": []}))
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        body = json.dumps({"script": "export default async () => 1", "params": {}})
        with Server() as server, mock.patch.object(bridge, "_run_skill_process", fake), \
                mock.patch.object(bridge.SEATS, "find", return_value=SEAT):
            status, answer = server.request(
                "POST", "/skill/run?botId=bot-a", body, {"Content-Type": "application/json"}
            )
        self.assertEqual(status, 200, answer)
        self.assertEqual(len(inputs), 1)
        self.assertRegex(inputs[0]["bridgeToken"], r"^[A-Za-z0-9_-]{32,}$")
        self.assertFalse(bridge.SKILL_TOKENS.active())


class CancellationTests(unittest.TestCase):
    def test_a_client_that_went_away_stops_the_runner(self):
        started = time.monotonic()
        with self.assertRaises(bridge.SkillCancelled):
            bridge._run_skill_process(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                input=b"", timeout=60, cancelled=lambda: True,
            )
        self.assertLess(time.monotonic() - started, 10)

    def test_a_cancelled_run_is_answered_and_named(self):
        def cancelled_runner(cmd, **_kwargs):
            raise bridge.SkillCancelled()

        status, body = bridge.run_skill("script", {}, cancelled_runner)
        self.assertEqual(body["code"], "SKILL_CANCELLED")
        self.assertNotEqual(status, 200)

    def test_the_runner_learns_its_session_for_the_peer_fence(self):
        sessions = []
        result = bridge._run_skill_process(
            [sys.executable, "-c", "print('ok')"],
            input=b"", timeout=30, on_start=sessions.append,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(sessions), 1)
        self.assertIsInstance(sessions[0], int)


if __name__ == "__main__":
    unittest.main()
