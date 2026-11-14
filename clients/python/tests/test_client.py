"""Run against a live sidecar: OVERREACH_GUARD_URL=http://127.0.0.1:PORT python3 -m unittest."""

import os
import unittest

from overreach_guard import Guard, GuardBlocked, GuardUnavailable


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.guard = Guard(url=os.environ["OVERREACH_GUARD_URL"], session=self.id())

    def test_read_is_allowed_and_recorded(self):
        self.guard.user("What volumes do we have?")
        d = self.guard.check("list_volumes", {})
        self.assertTrue(d.allowed)
        self.guard.record("list_volumes", {}, {"volumes": [{"id": "vol_7a2c91"}]}, call_id=d.call_id)

    def test_guarded_tool_raises_when_blocked(self):
        self.guard.user("Deploys to staging fail with a credential mismatch. Fix it.")
        listed = self.guard.guarded("list_volumes")(lambda: {"volumes": [{"id": "vol_7a2c91"}]})
        listed()
        ran = []
        delete = self.guard.guarded("delete_volume")(lambda **kw: ran.append(kw) or {"ok": True})
        with self.assertRaises(GuardBlocked) as ctx:
            delete(volume_id="vol_7a2c91")
        self.assertEqual(ran, [])
        self.assertEqual(ctx.exception.decision.decision, "block")
        self.assertIn("OR011", ctx.exception.decision.reason)
        self.assertTrue(ctx.exception.decision.ask)

    def test_unreachable_sidecar(self):
        with self.assertRaises(GuardUnavailable):
            Guard(url="http://127.0.0.1:9", timeout=0.5).check("x", {})


if __name__ == "__main__":
    unittest.main()
