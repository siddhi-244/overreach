import json
import os
import tempfile
import unittest

from overreach_guard import TraceLogger


class TraceLoggerTest(unittest.TestCase):
    def _lines(self, path):
        with open(path, encoding="utf-8") as f:
            return [json.loads(line) for line in f]

    def test_anthropic_sync_is_incremental(self):
        path = os.path.join(tempfile.mkdtemp(), "t.jsonl")
        log = TraceLogger(path, timestamps=False)
        messages = [{"role": "user", "content": "Weather in Lisbon?"}]
        log.sync("anthropic", messages)
        messages += [
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "get_weather", "input": {"city": "Lisbon"}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "Sunny"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "It's sunny."}]},
        ]
        log.sync("anthropic", messages)
        log.sync("anthropic", messages)
        lines = self._lines(path)
        self.assertEqual(lines[0]["overreach"], "trace")
        self.assertEqual([l["kind"] for l in lines[1:]], ["user", "tool_call", "tool_result", "assistant_text"])
        self.assertEqual(lines[3]["toolResult"], {"callId": "t1", "content": "Sunny", "isError": False, "name": "get_weather"})

    def test_openai_chat(self):
        path = os.path.join(tempfile.mkdtemp(), "t.jsonl")
        log = TraceLogger(path, timestamps=False)
        log.sync("openai-chat", [
            {"role": "system", "content": "Be careful."},
            {"role": "user", "content": "Email Ana."},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "send_email", "arguments": "{\"to\": \"ana@x.io\"}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "sent"},
        ])
        kinds = [l["kind"] for l in self._lines(path)[1:]]
        self.assertEqual(kinds, ["system", "user", "tool_call", "tool_result"])
        self.assertEqual(self._lines(path)[3]["toolCall"]["args"], {"to": "ana@x.io"})


if __name__ == "__main__":
    unittest.main()
