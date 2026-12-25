"""What the client does when the guard sidecar can't give a decision (rows Y1-Y3 of docs/limits.md).

Uses a fake sidecar, so no real one is needed: python3 -m unittest tests.test_failure_modes
"""

import json
import threading
import unittest
import warnings
from http.server import BaseHTTPRequestHandler, HTTPServer

from overreach_guard import Guard, GuardBlocked, GuardUnavailable

DOWN = "http://127.0.0.1:9"  # nothing listens on the discard port


class FakeSidecar:
    """Answers /v1/check and /v1/record with fixed (status, body) pairs."""

    def __init__(self, check=(200, {"decision": "allow"}), record=(200, {"ok": True})):
        routes = {"/v1/check": check, "/v1/record": record}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 (http.server's name)
                self.rfile.read(int(self.headers.get("content-length", 0)))
                status, body = routes[self.path]
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FailureModesTest(unittest.TestCase):
    def fake(self, **routes):
        sidecar = FakeSidecar(**routes)
        self.addCleanup(sidecar.close)
        return sidecar.url

    def test_y1_unreachable_raises_and_a_guarded_tool_does_not_run(self):
        guard = Guard(url=DOWN, timeout=0.5)
        with self.assertRaises(GuardUnavailable):
            guard.check("delete_volume", {"volume_id": "vol_1"})
        ran = []
        delete = guard.guarded("delete_volume")(lambda **kw: ran.append(kw))
        with self.assertRaises(GuardUnavailable):
            delete(volume_id="vol_1")
        self.assertEqual(ran, [])

    def test_y1_server_error_raises(self):
        guard = Guard(url=self.fake(check=(500, {"error": "boom"})))
        with self.assertRaises(GuardUnavailable):
            guard.check("delete_volume", {})

    def test_y2_a_reply_without_a_decision_is_never_allow(self):
        for body in ({}, {"decision": "maybe"}, [], b"not json"):
            with self.subTest(body=body):
                guard = Guard(url=self.fake(check=(200, body)))
                with self.assertRaises(GuardUnavailable):
                    guard.check("delete_volume", {})

    def test_on_unavailable_block_returns_a_block_and_the_tool_does_not_run(self):
        guard = Guard(url=DOWN, timeout=0.5, on_unavailable="block")
        d = guard.check("delete_volume", {})
        self.assertEqual(d.decision, "block")
        self.assertIn("unavailable", d.reason)
        ran = []
        delete = guard.guarded("delete_volume")(lambda **kw: ran.append(kw))
        with warnings.catch_warnings(record=True), self.assertRaises(GuardBlocked):
            delete(volume_id="vol_1")
        self.assertEqual(ran, [])

    def test_on_unavailable_allow_runs_the_tool_with_a_warning(self):
        guard = Guard(url=DOWN, timeout=0.5, on_unavailable="allow")
        delete = guard.guarded("delete_volume")(lambda **kw: "deleted")
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.assertEqual(delete(volume_id="vol_1"), "deleted")
        self.assertTrue(any("not recorded" in str(w.message) for w in caught))

    def test_on_unavailable_rejects_unknown_values(self):
        with self.assertRaises(ValueError):
            Guard(on_unavailable="ignore")

    def test_y3_recording_failure_after_the_tool_ran_does_not_look_like_a_tool_failure(self):
        # The check allows, the tool runs, then recording fails: the agent must still get the
        # result, or it may retry something that already happened (a payment).
        guard = Guard(url=self.fake(record=(500, {"error": "disk full"})))
        charge = guard.guarded("charge_card")(lambda **kw: {"charged": kw["amount"]})
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.assertEqual(charge(amount=40), {"charged": 40})
        self.assertTrue(any("not recorded" in str(w.message) for w in caught))


if __name__ == "__main__":
    unittest.main()
