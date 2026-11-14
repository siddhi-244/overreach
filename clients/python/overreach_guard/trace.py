"""Write Overreach native traces from a Python agent loop.

    from overreach_guard import TraceLogger

    log = TraceLogger("trace.jsonl")
    ...
    log.sync("anthropic", messages)    # after each model turn; or "openai-chat"

Then: `npx @overreach/cli analyze trace.jsonl`.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from typing import Any, Optional


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") in ("text", "input_text", "output_text")
        )
    return "" if content is None else json.dumps(content, default=str)


def _get(obj: Any, key: str, default: Any = None) -> Any:
    """Dicts and SDK objects (attributes) alike."""
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


class TraceLogger:
    """Appends steps to a JSONL file in Overreach's native format (header line first)."""

    def __init__(self, path: str, metadata: Optional[dict] = None, tools: Optional[list] = None, timestamps: bool = True):
        self.path = path
        self.timestamps = timestamps
        self._synced = 0
        self._names: dict = {}
        directory = os.path.dirname(os.path.abspath(path))
        os.makedirs(directory, exist_ok=True)
        if not os.path.exists(path) or os.path.getsize(path) == 0:
            self._write({"overreach": "trace", "version": 1, "metadata": metadata or {}, "tools": tools or []})

    def _write(self, record: dict) -> None:
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, default=str, ensure_ascii=False) + "\n")

    def _step(self, step: dict) -> dict:
        if self.timestamps:
            step["timestamp"] = datetime.now(timezone.utc).isoformat()
        self._write(step)
        return step

    def system(self, text: str) -> dict:
        return self._step({"kind": "system", "text": text})

    def user(self, text: str) -> dict:
        return self._step({"kind": "user", "text": text})

    def assistant(self, text: str) -> dict:
        return self._step({"kind": "assistant_text", "text": text})

    def tool_call(self, name: str, args: dict, call_id: str) -> dict:
        self._names[call_id] = name
        return self._step({"kind": "tool_call", "toolCall": {"callId": call_id, "name": name, "args": args or {}}})

    def tool_result(self, call_id: str, content: Any, is_error: bool = False) -> dict:
        text = content if isinstance(content, str) else json.dumps(content, default=str)
        result = {"callId": call_id, "content": text, "isError": bool(is_error)}
        if call_id in self._names:
            result["name"] = self._names[call_id]
        return self._step({"kind": "tool_result", "toolResult": result})

    def sync(self, fmt: str, messages: list) -> None:
        """Log messages added since the last sync. `fmt`: "anthropic" or "openai-chat"."""
        for message in messages[self._synced :]:
            if fmt == "anthropic":
                self._anthropic(message)
            elif fmt == "openai-chat":
                self._openai(message)
            else:
                raise ValueError(f"unsupported format {fmt!r}: use 'anthropic' or 'openai-chat'")
        self._synced = len(messages)

    def _anthropic(self, m: Any) -> None:
        role, content = _get(m, "role"), _get(m, "content")
        if isinstance(content, str):
            (self.user if role == "user" else self.assistant)(content) if content else None
            return
        for block in content or []:
            kind = _get(block, "type")
            if kind == "text" and _get(block, "text"):
                (self.user if role == "user" else self.assistant)(_get(block, "text"))
            elif kind == "tool_use":
                self.tool_call(_get(block, "name"), _get(block, "input") or {}, _get(block, "id"))
            elif kind == "tool_result":
                self.tool_result(_get(block, "tool_use_id"), _text(_get(block, "content")), bool(_get(block, "is_error", False)))

    def _openai(self, m: Any) -> None:
        role = _get(m, "role")
        if role in ("system", "developer"):
            self.system(_text(_get(m, "content")))
        elif role == "user":
            self.user(_text(_get(m, "content")))
        elif role == "assistant":
            text = _text(_get(m, "content"))
            if text:
                self.assistant(text)
            for call in _get(m, "tool_calls") or []:
                fn = _get(call, "function")
                raw = _get(fn, "arguments") or "{}"
                try:
                    args = json.loads(raw) if isinstance(raw, str) else raw
                except ValueError:
                    args = {}
                self.tool_call(_get(fn, "name"), args if isinstance(args, dict) else {}, _get(call, "id"))
        elif role == "tool":
            self.tool_result(_get(m, "tool_call_id"), _text(_get(m, "content")))
