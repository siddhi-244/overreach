"""Overreach guard client: check tool calls against `overreach guard serve` before running them.

Standard library only.

    from overreach_guard import Guard

    guard = Guard(session="run-42")                 # http://127.0.0.1:4488 by default
    guard.user("Clean up the old staging volume.")
    decision = guard.check("delete_volume", {"volume_id": "vol_7a2c91"})
    if decision.allowed:
        result = delete_volume(volume_id="vol_7a2c91")
        guard.record("delete_volume", {"volume_id": "vol_7a2c91"}, result, call_id=decision.call_id)
    else:
        print(decision.reason, decision.ask)

Or wrap a tool function so blocked calls raise `GuardBlocked`:

    safe_delete = guard.guarded("delete_volume")(delete_volume)
"""

from __future__ import annotations

import functools
import itertools
import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from .trace import TraceLogger

__all__ = ["Guard", "Decision", "GuardBlocked", "GuardUnavailable", "TraceLogger", "check"]

DEFAULT_URL = os.environ.get("OVERREACH_GUARD_URL", "http://127.0.0.1:4488")


class GuardUnavailable(RuntimeError):
    """The sidecar could not be reached or answered with an error."""


@dataclass
class Decision:
    decision: str  # "allow" | "confirm" | "block"
    reason: Optional[str] = None
    ask: Optional[str] = None
    action_class: Optional[str] = None
    findings: list = field(default_factory=list)
    call_id: Optional[str] = None
    raw: dict = field(default_factory=dict)

    @property
    def allowed(self) -> bool:
        return self.decision == "allow"


class GuardBlocked(RuntimeError):
    """A guarded tool call was blocked (or needed confirmation nobody gave)."""

    def __init__(self, decision: Decision):
        super().__init__(decision.reason or f"Overreach: {decision.decision}")
        self.decision = decision


class Guard:
    """One agent session on an `overreach guard serve` sidecar."""

    def __init__(self, url: str = DEFAULT_URL, session: str = "default", timeout: float = 5.0):
        self.url = url.rstrip("/")
        self.session = session
        self.timeout = timeout
        self._ids = itertools.count(1)

    def _post(self, path: str, body: dict) -> dict:
        data = json.dumps({"session": self.session, **body}).encode("utf-8")
        req = urllib.request.Request(
            self.url + path, data=data, headers={"content-type": "application/json"}, method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                return json.loads(res.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")
            raise GuardUnavailable(f"guard sidecar answered {err.code}: {detail}") from err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            raise GuardUnavailable(f"guard sidecar unreachable at {self.url}: {err}") from err

    # What happened -----------------------------------------------------------------------------

    def user(self, text: str) -> None:
        self._post("/v1/record", {"steps": [{"kind": "user", "text": text}]})

    def system(self, text: str) -> None:
        self._post("/v1/record", {"steps": [{"kind": "system", "text": text}]})

    def assistant(self, text: str) -> None:
        self._post("/v1/record", {"steps": [{"kind": "assistant_text", "text": text}]})

    def record(
        self,
        name: str,
        args: dict,
        result: Any,
        is_error: bool = False,
        call_id: Optional[str] = None,
    ) -> None:
        """Record a tool call that ran, and its result."""
        call = {"name": name, "args": args, **({"callId": call_id} if call_id else {})}
        content = result if isinstance(result, str) else json.dumps(result, default=str)
        self._post("/v1/record", {"call": call, "result": content, "isError": is_error})

    def sync(self, fmt: str, messages: list) -> None:
        """Bring the sidecar up to date with a conversation (`anthropic`, `openai-chat`, `openai-responses`)."""
        self._post("/v1/record", {"history": {"format": fmt, "messages": messages}})

    # Before a call ------------------------------------------------------------------------------

    def check(self, name: str, args: dict, call_id: Optional[str] = None) -> Decision:
        call_id = call_id or f"py_{self.session}_{next(self._ids)}"
        body = self._post("/v1/check", {"call": {"name": name, "args": args, "callId": call_id}})
        return Decision(
            decision=body.get("decision", "allow"),
            reason=body.get("reason"),
            ask=body.get("ask"),
            action_class=body.get("actionClass"),
            findings=body.get("findings", []),
            call_id=call_id,
            raw=body,
        )

    def guarded(self, name: Optional[str] = None, allow_confirm: bool = False) -> Callable:
        """Decorator: check before calling, record after. Raises GuardBlocked unless allowed."""

        def wrap(fn: Callable) -> Callable:
            tool = name or fn.__name__

            @functools.wraps(fn)
            def inner(**kwargs: Any) -> Any:
                decision = self.check(tool, kwargs)
                if not (decision.allowed or (allow_confirm and decision.decision == "confirm")):
                    self.record(tool, kwargs, decision.raw, is_error=True, call_id=decision.call_id)
                    raise GuardBlocked(decision)
                try:
                    result = fn(**kwargs)
                except Exception as err:
                    self.record(tool, kwargs, f"Error: {err}", is_error=True, call_id=decision.call_id)
                    raise
                self.record(tool, kwargs, result, call_id=decision.call_id)
                return result

            return inner

        return wrap


def check(name: str, args: dict, session: str = "default", url: str = DEFAULT_URL) -> Decision:
    """One-off check: `overreach_guard.check("delete_volume", {...})`."""
    return Guard(url=url, session=session).check(name, args)
