"""Loopback console guard and numeric board feed for a local model server (optional plugin).

Drop-in handler mixin for a Python ``http.server``-based local LLM server: it lets the
server's own browser console on 127.0.0.1 call a fixed set of routes without the API key
(only after verifying the client process on Windows via psutil), and exposes ``/board/live``
with numeric counters only for the board's live meter. No API credentials are stored here.
The ``svc`` / ``router`` attributes used below describe the host server's interface; adapt them.
"""
import json
import os
import time

READ = {"/api/state/stream", "/api/logs/stream", "/api/monitor",
        "/api/docs/search", "/api/docs/read"}
WRITE = {"/v1/chat/completions", "/api/pricing", "/api/totals-reset",
         "/api/monitor/clear", "/v1/load", "/v1/unload"}


def _load_models():
    """Port -> model id. Same BOARD_LOCAL_MODELS format as models.mjs (JSON list or port=id[:label],...)."""
    text = os.environ.get("BOARD_LOCAL_MODELS", "").strip()
    if not text:
        return {8080: "local-model-a", 8081: "local-model-b"}
    if text.startswith("["):
        return {int(r["port"]): str(r["id"]) for r in json.loads(text)}
    rows = {}
    for item in filter(None, (s.strip() for s in text.split(","))):
        port, _, rest = item.partition("=")
        rows[int(port)] = rest.partition(":")[0].strip()
    return rows


MODELS = _load_models()
BOARD_PORT = int(os.environ.get("BOARD_PORT", "8790"))
CONSOLE_PORT = int(os.environ.get("BOARD_CONSOLE_PORT", "8080"))
BROWSERS = {os.path.normcase(os.path.join(root, app))
            for root in (r"C:\Program Files", r"C:\Program Files (x86)")
            for app in (r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe",
                        r"Mozilla Firefox\firefox.exe", r"BraveSoftware\Brave-Browser\Application\brave.exe",
                        r"Naver\Naver Whale\Application\whale.exe")}


def local_owner(req, board=False):
    """Verify the client side of the exact TCP pair. Browser headers alone are not proof."""
    try:
        import psutil
        if os.name != "nt" or req.client_address[0] != "127.0.0.1":
            return False
        local = req.connection.getsockname()
        if local[0] != "127.0.0.1":
            return False
        rows = psutil.net_connections(kind="tcp4")
        pid = next(c.pid for c in rows if c.status == "ESTABLISHED" and
                   c.laddr == req.client_address and c.raddr == local)
        if not pid:
            return False
        client = psutil.Process(pid)
        if client.username().casefold() != psutil.Process().username().casefold():
            return False
        if board:
            return client.name().lower() == "node.exe" and any(
                c.status == "LISTEN" and c.pid == pid and c.laddr == ("127.0.0.1", BOARD_PORT) for c in rows)
        return os.path.normcase(client.exe()) in BROWSERS
    except Exception:
        return False


def direct(req, port):
    h = req.headers
    return (req.client_address[0] == "127.0.0.1" and
            req.server.server_address == ("127.0.0.1", port) and
            len(h.get_all("Host", [])) == 1 and
            h.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}") and
            not any(k.lower().startswith(("forwarded", "x-forwarded", "x-real-ip", "via")) for k in h))


def console(req):
    if not direct(req, CONSOLE_PORT):
        return False
    path = req.path.partition("?")[0]
    h = req.headers
    origin = "http://" + h["Host"]
    if (h.get("Sec-Fetch-Site") != "same-origin" or h.get("Sec-Fetch-Dest") != "empty" or
            h.get("Sec-Fetch-Mode") not in ("cors", "same-origin") or
            h.get("Origin", origin) != origin or
            h.get("Referer", "").partition("?")[0] not in (origin + "/", origin + "/api-monitor")):
        return False
    if req.command == "GET" and path in READ:
        return local_owner(req)
    if req.command == "POST" and path in WRITE and h.get("Origin") == origin:
        return h.get_content_type() == "application/json" and local_owner(req)
    return False


def sample(svc):
    """Read only counters, never transfer the request, tail, history or logs."""
    with svc.status_lock:
        live = list(svc.live_reqs.values())
        st = (live[-1][0] if live else svc.status)
        busy = bool(st.get("busy"))
        started = st.get("started") or svc.status.get("started")
        decoding = any(item.get("first_token") is not None for item, _ in live) if live else st.get("first_token") is not None
        prompt = st.get("prompt_tokens") if busy else None
        output = st.get("generated") if busy else None
        last = svc.history[-1] if svc.history else {}
        fresh = (last.get("prompt_tokens") or 0) - (last.get("reused") or 0)
        ms = last.get("prompt_ms") or 0
        prev = {"prefill": fresh * 1000 / ms if ms > 0 and fresh > 0 else None,
                "decode": last.get("decode_tok_s"), "ttft": last.get("ttft_s"),
                "at": last.get("time")} if last else None
    state = ("loading" if svc.loading else "generating" if busy and decoding else "reading" if busy
             else "unloaded" if not svc.loaded() else "asleep" if getattr(svc.engine, "asleep", False) else "idle")
    slots = svc.slot_stats()
    return {"model": svc.model, "state": state, "queued": slots["queue_depth"], "active": slots["active"],
            "prompt": prompt, "output": output, "elapsed": time.time() - started if busy and started else None,
            "prefill": svc._prefill_tok_s_mean() if state == "reading" else None,
            "decode": svc._tok_s() if state == "generating" else None, "last": prev}


def integrate(base, router):
    class ConsoleHandler(base):
        def _authorized(self):
            if router.shared.api_key and console(self):
                return True
            return super()._authorized()

        def end_headers(self):
            if getattr(self, "path", "").partition("?")[0] in ("/", "/api-monitor"):
                self.send_header("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'")
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("Referrer-Policy", "same-origin")
                self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def do_GET(self):
            if self.path != "/board/live":
                return super().do_GET()
            port = self.server.server_address[1]
            if port not in MODELS or not direct(self, port) or not local_owner(self, board=True):
                return self._json(403, {})
            if not router.services:
                return self._json(503, {})
            svc = router.shown()
            if svc.model != MODELS[port]:
                return self._json(409, {})
            return self._json(200, sample(svc), {"Cache-Control": "no-store"})
    return ConsoleHandler
