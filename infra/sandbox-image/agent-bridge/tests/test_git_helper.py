#!/usr/bin/env python3

import pathlib
import sys
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest import mock

BRIDGE_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))

import git_helper


class RelayBodyTests(unittest.TestCase):
    """The relay is a local port, so more than Git can write to it."""

    def setUp(self) -> None:
        self.frames: list[tuple[int, object]] = []
        self.stopped = threading.Event()

        def record(kind: int, payload: object) -> None:
            self.frames.append((kind, payload))
            # A relay that never ends its body would fill this instead.
            if len(self.frames) > 100:
                raise ValueError("too many frames")

        answers = [(17, b'{"status": 200, "contentType": "text/plain"}'), (19, b"")]
        for name, stand_in in (
            ("frame", record),
            ("response", lambda: answers.pop(0)),
            ("stop", lambda *_: self.stopped.set()),
        ):
            patch = mock.patch.object(git_helper, name, stand_in)
            patch.start()
            self.addCleanup(patch.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), git_helper.Relay)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post_chunked(self, body: bytes) -> None:
        connection = HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=5)
        self.addCleanup(connection.close)
        connection.putrequest("POST", "/owner/repo.git/git-receive-pack")
        connection.putheader("Transfer-Encoding", "chunked")
        connection.endheaders()
        connection.send(body)
        try:
            connection.getresponse().read()
        except OSError:
            pass

    def body_frames(self) -> list[object]:
        return [payload for kind, payload in self.frames if kind == 2]

    def test_refuses_a_chunk_size_that_is_not_plain_hex(self) -> None:
        for size in (b"-1", b"+5", b"0x5", b"1_0", b" 5", b"", b"fffffffff"):
            with self.subTest(size=size):
                self.frames.clear()
                self.stopped.clear()
                self.post_chunked(size + b"\r\nhello\r\n0\r\n\r\n")
                self.assertTrue(self.stopped.wait(2))
                self.assertEqual(self.body_frames(), [])

    def test_relays_an_ordinary_chunked_body(self) -> None:
        self.post_chunked(b"5\r\nhello\r\nA;name=value\r\n0123456789\r\n0\r\n\r\n")
        self.assertEqual(self.body_frames(), [b"hello", b"0123456789"])
        self.assertEqual(self.frames[-1], (3, b""))
        self.assertFalse(self.stopped.is_set())


if __name__ == "__main__":
    unittest.main()
