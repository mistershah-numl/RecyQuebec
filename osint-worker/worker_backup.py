"""
RECYC OSINT worker + local backup.

Runs your worker (main.py, unchanged) and writes a copy of EVERY result it
returns to a local file, so nothing found is lost even if the database stops
answering:

    backups/osint-results-<day>.jsonl     one line per /osint (and /verify) call:
                                          the company asked for + everything found
                                          (domain, emails, phones, people, socials, log)

Started by start.py:   uvicorn worker_backup:app   (instead of main:app)
Export to CSV:         python start.py export

Settings (environment):
    WORKER_MODULE   the worker file without .py (default: main)
    BACKUP_DIR      where the files go (default: backups/ next to this file)
    BACKUP_HTML=1   also keep the raw HTML previews (big files; off by default)
"""

import importlib
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

_worker = importlib.import_module(os.environ.get("WORKER_MODULE", "main"))
_inner_app = _worker.app

BACKUP_DIR = Path(os.environ.get("BACKUP_DIR") or (Path(__file__).resolve().parent / "backups"))
KEEP_HTML = os.environ.get("BACKUP_HTML", "0") == "1"
BACKED_UP_PATHS = {"/osint", "/verify"}
_lock = threading.Lock()


def _strip_html(result):
    if KEEP_HTML or not isinstance(result, dict):
        return result
    sources = result.get("raw_execution_sources")
    if isinstance(sources, list):
        result = dict(result)
        result["raw_execution_sources"] = [
            {k: v for k, v in s.items() if k != "html_preview"} if isinstance(s, dict) else s for s in sources
        ]
    return result


def _parse(raw: bytes):
    try:
        return json.loads(raw.decode("utf-8")) if raw else None
    except Exception:
        return raw.decode("utf-8", "replace")[:2000]


def _write(record: dict) -> None:
    try:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        line = json.dumps(record, ensure_ascii=False, default=str)
        with _lock:
            with open(BACKUP_DIR / f"osint-results-{day}.jsonl", "a", encoding="utf-8") as f:
                f.write(line + "\n")
    except Exception as e:  # a backup problem must never break the worker
        print(f"[backup] could not write backup: {e}", flush=True)


class BackupApp:
    """ASGI wrapper: passes everything through unchanged, copies /osint and /verify results."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") != "POST" or scope.get("path") not in BACKED_UP_PATHS:
            await self.app(scope, receive, send)
            return

        request_body = []
        response = {"status": None, "body": []}

        async def receive_and_keep():
            message = await receive()
            if message.get("type") == "http.request":
                request_body.append(message.get("body", b""))
            return message

        async def send_and_keep(message):
            if message.get("type") == "http.response.start":
                response["status"] = message.get("status")
            elif message.get("type") == "http.response.body":
                response["body"].append(message.get("body", b""))
            await send(message)

        started = time.time()
        try:
            await self.app(scope, receive_and_keep, send_and_keep)
        finally:
            if response["status"] is not None:
                request = _parse(b"".join(request_body))
                if isinstance(request, dict):
                    request.pop("secret", None)
                _write({
                    "called_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "endpoint": scope.get("path"),
                    "http_status": response["status"],
                    "seconds": round(time.time() - started, 1),
                    "request": request,
                    "result": _strip_html(_parse(b"".join(response["body"]))),
                })


app = BackupApp(_inner_app)


def _exit_with_launcher() -> None:
    """Started by start.py: stop when start.py is gone (killed, window closed), never orphaned."""
    try:
        ppid = int(os.environ.get("RECYC_LAUNCHER_PID") or 0)
    except ValueError:
        ppid = 0
    if not ppid:
        return

    def watch():
        if os.name == "nt":
            import ctypes

            handle = ctypes.windll.kernel32.OpenProcess(0x00100000, False, ppid)  # SYNCHRONIZE
            if handle:
                ctypes.windll.kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)
        else:
            while os.getppid() == ppid:
                time.sleep(5)
        print("[backup] start.py is gone - stopping this worker", flush=True)
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


_exit_with_launcher()
