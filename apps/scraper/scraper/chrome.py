"""Talks to an already-open Chrome through its local control port (Chrome DevTools Protocol).

The Chrome is a normal visible browser that a person started and, where needed, logged in to.
This module only opens a tab in it and runs JavaScript there, the same as typing in the console.
Nothing here hides automation, changes the browser's fingerprint or answers a site's human check.
"""
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from websockets.sync.client import connect

PORT = 9222
BASE = f"http://127.0.0.1:{PORT}"
JS_DIR = Path(__file__).parent / "js"


class ChromeNotRunning(Exception):
    """Nothing is listening on the control port."""


class Blocked(Exception):
    """The site is refusing requests or showing its human check. A person has to look."""


class JsError(Exception):
    pass


def _http(path: str, method: str = "GET"):
    req = urllib.request.Request(BASE + path, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        body = resp.read().decode("utf-8")
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return body


def check_running() -> str:
    try:
        return _http("/json/version")["Browser"]
    except (urllib.error.URLError, OSError, KeyError) as err:
        raise ChromeNotRunning(
            f"No Chrome on port {PORT}. Start it with apps/scraper/bin/start-chrome.sh"
        ) from err


class Tab:
    """One browser tab. Use as a context manager; the tab is closed on exit."""

    def __init__(self, url: str):
        info = _http("/json/new?" + urllib.parse.quote(url, safe=":/?&=%"), method="PUT")
        self.id = info["id"]
        self._ws = connect(info["webSocketDebuggerUrl"], max_size=None, open_timeout=15)
        self._next = 0

    def __enter__(self) -> "Tab":
        return self

    def __exit__(self, *exc) -> None:
        try:
            self._ws.close()
        finally:
            try:
                _http(f"/json/close/{self.id}")
            except (urllib.error.URLError, OSError):
                pass

    def _call(self, method: str, params: dict, timeout: float) -> dict:
        self._next += 1
        msg_id = self._next
        self._ws.send(json.dumps({"id": msg_id, "method": method, "params": params}))
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"{method} did not answer in {timeout}s")
            msg = json.loads(self._ws.recv(timeout=left))
            if msg.get("id") == msg_id:
                if "error" in msg:
                    raise JsError(str(msg["error"]))
                return msg["result"]

    def evaluate(self, expression: str, timeout: float = 90):
        """Runs JavaScript in the page and returns its (awaited) value."""
        result = self._call(
            "Runtime.evaluate",
            {"expression": expression, "awaitPromise": True, "returnByValue": True},
            timeout,
        )
        if "exceptionDetails" in result:
            details = result["exceptionDetails"]
            raise JsError(details.get("exception", {}).get("description") or details.get("text", "error"))
        return result["result"].get("value")

    def call_file(self, filename: str, *args, timeout: float = 90):
        """Runs the function stored in js/<filename> with the given arguments."""
        source = (JS_DIR / filename).read_text(encoding="utf-8")
        arg_list = ", ".join(json.dumps(a, ensure_ascii=False) for a in args)
        return self.evaluate(f"(\n{source}\n)({arg_list})", timeout)

    def wait_ready(self, seconds: float = 45) -> None:
        """Waits for the page to load. Raises Blocked if the site's human check does not clear."""
        deadline = time.monotonic() + seconds
        state = {}
        while time.monotonic() < deadline:
            time.sleep(2)
            try:
                state = self.evaluate("({title: document.title, ready: document.readyState})", 15)
            except (JsError, TimeoutError):
                continue
            if state.get("ready") == "complete" and "just a moment" not in state.get("title", "").lower():
                return
        raise Blocked(
            f"page did not get past loading or the site's human check (title: {state.get('title', '?')!r}). "
            "Open the collector Chrome window, pass the check by hand, then run again."
        )
