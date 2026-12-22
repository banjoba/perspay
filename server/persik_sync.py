"""Shared server for the Persik feeding diary PWA and Scriptable widget.

Serves static PWA assets and a single shared SQLite-backed diary API:
  GET    /api/state            -> {ok, rev, serverNow, feedings, settings}
  POST   /api/feed             -> atomic "feed now" with minGapMin check
  POST   /api/feedings         -> add manual feeding {id?, at, note}
  PUT    /api/feedings/<id>    -> edit feeding {at?, note?}
  DELETE /api/feedings/<id>    -> delete feeding (tombstoned so merges don't resurrect it)
  PUT    /api/settings         -> update thresholds / quiet hours
  POST   /api/merge            -> merge (or replace) historical feedings list
  POST   /api/reset            -> clear diary
  GET    /api/events           -> Server-Sent Events stream for instant multi-phone sync

Legacy routes (/persik/<token> and /persik/<token>/feed) remain supported and
operate on the same shared database (merging instead of overwriting).
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import mimetypes
import os
import queue
import re
import secrets
import sqlite3
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote
from zoneinfo import ZoneInfo

ROOT_DIR = Path(__file__).resolve().parent.parent
PUBLIC_DIR = Path(os.environ.get("PERSIK_PUBLIC", str(ROOT_DIR))).resolve()
DATA_DIR = Path(os.environ.get("PERSIK_DATA", "/var/lib/persik"))
DB_PATH = Path(os.environ.get("PERSIK_DB", str(DATA_DIR / "persik.db")))
PORT = int(os.environ.get("PERSIK_PORT", "8890"))
HOST = os.environ.get("PERSIK_HOST", "127.0.0.1")
ALLOWED_ORIGIN = os.environ.get("PERSIK_ORIGIN", "https://banjoba.github.io")
TZ = ZoneInfo(os.environ.get("PERSIK_TZ", "Europe/Moscow"))
MAX_BODY = 1024 * 1024

DEFAULT_SETTINGS = {
    "minGapMin": 120,
    "dueGapMin": 180,
    "urgentGapMin": 240,
    "quietEnabled": True,
    "quietStartHour": 0,
    "quietEndHour": 7,
}

STATIC_TOP_FILES = {"index.html", "sw.js", "manifest.webmanifest"}
STATIC_DIRS = {"css", "js", "stickers", "stickerpack", "icons", "widget"}
IMMUTABLE_DIRS = {"stickers", "stickerpack", "icons"}

LEGACY_RE = re.compile(r"^/persik/([a-f0-9]{24,64})(/feed)?$")
FEEDING_ITEM_RE = re.compile(r"^/api/feedings/([A-Za-z0-9._-]+)$")

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")


def now_ms() -> int:
    return int(time.time() * 1000)


def make_id(prefix: str = "f", ts: int | None = None) -> str:
    stamp = ts if ts is not None else now_ms()
    return f"{prefix}-{stamp:x}-{secrets.token_hex(3)}"


def format_minutes(minutes: int) -> str:
    total = max(0, int(round(minutes)))
    hours, rest = divmod(total, 60)
    if not total:
        return "меньше минуты"
    if hours and rest:
        return f"{hours} ч {rest} мин"
    return f"{hours} ч" if hours else f"{rest} мин"


def clamp_int(val, lo: int, hi: int, fallback: int) -> int:
    try:
        n = int(round(float(val)))
    except (TypeError, ValueError):
        return fallback
    return max(lo, min(hi, n))


def sanitize_settings(raw: dict, current: dict) -> dict:
    merged = {**DEFAULT_SETTINGS, **current}
    if not isinstance(raw, dict):
        return merged
    if "minGapMin" in raw:
        merged["minGapMin"] = clamp_int(raw["minGapMin"], 30, 600, merged["minGapMin"])
    if "dueGapMin" in raw:
        merged["dueGapMin"] = clamp_int(raw["dueGapMin"], 60, 660, merged["dueGapMin"])
    if "urgentGapMin" in raw:
        merged["urgentGapMin"] = clamp_int(raw["urgentGapMin"], 90, 720, merged["urgentGapMin"])
    merged["dueGapMin"] = max(merged["dueGapMin"], merged["minGapMin"] + 30)
    merged["urgentGapMin"] = max(merged["urgentGapMin"], merged["dueGapMin"] + 30)
    if "quietEnabled" in raw:
        merged["quietEnabled"] = bool(raw["quietEnabled"])
    if "quietStartHour" in raw:
        merged["quietStartHour"] = clamp_int(raw["quietStartHour"], 0, 23, merged["quietStartHour"])
    if "quietEndHour" in raw:
        merged["quietEndHour"] = clamp_int(raw["quietEndHour"], 0, 23, merged["quietEndHour"])
    return merged


class Broadcaster:
    def __init__(self):
        self._lock = threading.Lock()
        self._clients: set[queue.Queue] = set()

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=16)
        with self._lock:
            self._clients.add(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._lock:
            self._clients.discard(q)

    def publish(self, payload: dict) -> None:
        encoded = json.dumps(payload, ensure_ascii=False)
        with self._lock:
            clients = list(self._clients)
        for q in clients:
            try:
                q.put_nowait(encoded)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(encoded)
                except queue.Empty:
                    pass


class DiaryStore:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.events = Broadcaster()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS feedings (
                    id TEXT PRIMARY KEY,
                    at INTEGER NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    updated_at INTEGER NOT NULL,
                    deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_feedings_active_at ON feedings(deleted, at);
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )
            row = conn.execute("SELECT value FROM meta WHERE key = 'rev'").fetchone()
            if not row:
                conn.execute("INSERT INTO meta(key, value) VALUES ('rev', '1')")
            srow = conn.execute("SELECT value FROM meta WHERE key = 'settings'").fetchone()
            if not srow:
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('settings', ?)",
                    (json.dumps(DEFAULT_SETTINGS, ensure_ascii=False),),
                )

    def _read_state_unlocked(self, conn: sqlite3.Connection) -> dict:
        rev_row = conn.execute("SELECT value FROM meta WHERE key = 'rev'").fetchone()
        rev = int(rev_row["value"]) if rev_row else 1
        s_row = conn.execute("SELECT value FROM meta WHERE key = 'settings'").fetchone()
        try:
            raw_settings = json.loads(s_row["value"]) if s_row else {}
        except ValueError:
            raw_settings = {}
        settings = {**DEFAULT_SETTINGS, **(raw_settings if isinstance(raw_settings, dict) else {})}
        rows = conn.execute(
            "SELECT id, at, note FROM feedings WHERE deleted = 0 ORDER BY at ASC, id ASC"
        ).fetchall()
        feedings = [{"id": r["id"], "at": int(r["at"]), "note": r["note"] or ""} for r in rows]
        return {
            "ok": True,
            "rev": rev,
            "serverNow": now_ms(),
            "feedings": feedings,
            "settings": settings,
        }

    def _bump_rev_unlocked(self, conn: sqlite3.Connection) -> int:
        conn.execute("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rev'")
        row = conn.execute("SELECT value FROM meta WHERE key = 'rev'").fetchone()
        return int(row["value"]) if row else 1

    def get_state(self) -> dict:
        with self._lock, self._connect() as conn:
            return self._read_state_unlocked(conn)

    def feed_now(self, note: str = "") -> dict:
        clean_note = str(note or "").strip()[:160]
        with self._lock, self._connect() as conn:
            state = self._read_state_unlocked(conn)
            settings = state["settings"]
            ts = now_ms()
            past = [f["at"] for f in state["feedings"] if f["at"] <= ts]
            last_at = max(past) if past else None
            minutes = None if last_at is None else (ts - last_at) // 60000
            if minutes is not None and minutes < settings["minGapMin"]:
                remain = int(settings["minGapMin"] - minutes)
                allow_at = int(last_at + settings["minGapMin"] * 60000)
                allow_clock = datetime.fromtimestamp(allow_at / 1000, TZ).strftime("%H:%M")
                msg = f"Рано: прошло {format_minutes(minutes)}, можно с {allow_clock}"
                return {
                    "ok": False,
                    "early": True,
                    "minutes": int(minutes),
                    "remainMin": remain,
                    "allowAt": allow_at,
                    "message": msg,
                    "state": state,
                }
            fid = make_id("w" if clean_note == "с виджета" else "f", ts)
            conn.execute(
                "INSERT INTO feedings(id, at, note, updated_at, deleted) VALUES (?, ?, ?, ?, 0)",
                (fid, ts, clean_note, ts),
            )
            self._bump_rev_unlocked(conn)
            next_state = self._read_state_unlocked(conn)
        self.events.publish(next_state)
        clock = datetime.fromtimestamp(ts / 1000, TZ).strftime("%H:%M")
        return {
            "ok": True,
            "at": ts,
            "feeding": {"id": fid, "at": ts, "note": clean_note},
            "message": f"Ням! Персик покормлен в {clock}",
            "state": next_state,
        }

    def add_feeding(self, payload: dict) -> tuple[int, dict]:
        raw_at = payload.get("at")
        if not isinstance(raw_at, (int, float)) or isinstance(raw_at, bool):
            return 400, {"ok": False, "error": "bad timestamp"}
        at_ms = int(round(raw_at))
        if at_ms <= 0 or at_ms > now_ms() + 120_000:
            return 400, {"ok": False, "error": "timestamp out of range"}
        note = str(payload.get("note") or "").strip()[:160]
        raw_id = str(payload.get("id") or "").strip()
        fid = raw_id if re.match(r"^[A-Za-z0-9._-]{3,64}$", raw_id) else make_id("f", at_ms)
        ts = now_ms()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO feedings(id, at, note, updated_at, deleted)
                VALUES (?, ?, ?, ?, 0)
                ON CONFLICT(id) DO UPDATE SET
                    at = excluded.at,
                    note = excluded.note,
                    updated_at = excluded.updated_at,
                    deleted = 0
                """,
                (fid, at_ms, note, ts),
            )
            self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        self.events.publish(state)
        return 200, {"ok": True, "feeding": {"id": fid, "at": at_ms, "note": note}, "state": state}

    def update_feeding(self, fid: str, payload: dict) -> tuple[int, dict]:
        ts = now_ms()
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT id, at, note FROM feedings WHERE id = ? AND deleted = 0", (fid,)).fetchone()
            if not row:
                return 404, {"ok": False, "error": "not found", "state": self._read_state_unlocked(conn)}
            at_ms = int(row["at"])
            if "at" in payload:
                raw_at = payload["at"]
                if not isinstance(raw_at, (int, float)) or isinstance(raw_at, bool):
                    return 400, {"ok": False, "error": "bad timestamp"}
                candidate = int(round(raw_at))
                if candidate <= 0 or candidate > ts + 120_000:
                    return 400, {"ok": False, "error": "timestamp out of range"}
                at_ms = candidate
            note = str(payload["note"]).strip()[:160] if "note" in payload else (row["note"] or "")
            conn.execute(
                "UPDATE feedings SET at = ?, note = ?, updated_at = ? WHERE id = ?",
                (at_ms, note, ts, fid),
            )
            self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        self.events.publish(state)
        return 200, {"ok": True, "feeding": {"id": fid, "at": at_ms, "note": note}, "state": state}

    def delete_feeding(self, fid: str) -> tuple[int, dict]:
        ts = now_ms()
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                "UPDATE feedings SET deleted = 1, updated_at = ? WHERE id = ? AND deleted = 0",
                (ts, fid),
            )
            if cur.rowcount:
                self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        if cur.rowcount:
            self.events.publish(state)
        return 200, {"ok": True, "deleted": bool(cur.rowcount), "state": state}

    def update_settings(self, payload: dict) -> tuple[int, dict]:
        with self._lock, self._connect() as conn:
            current = self._read_state_unlocked(conn)["settings"]
            updated = sanitize_settings(payload, current)
            conn.execute(
                "INSERT INTO meta(key, value) VALUES ('settings', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(updated, ensure_ascii=False),),
            )
            self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        self.events.publish(state)
        return 200, {"ok": True, "settings": updated, "state": state}

    def merge_feedings(self, incoming: list, settings_patch: dict | None = None, replace: bool = False) -> tuple[int, dict]:
        if not isinstance(incoming, list):
            return 400, {"ok": False, "error": "feedings must be a list"}
        ts = now_ms()
        added = 0
        changed = False
        with self._lock, self._connect() as conn:
            if replace:
                conn.execute("UPDATE feedings SET deleted = 1, updated_at = ? WHERE deleted = 0", (ts,))
                changed = True
                known_ids: set[str] = set()
                active_minutes: set[int] = set()
            else:
                all_rows = conn.execute("SELECT id, at, deleted FROM feedings").fetchall()
                known_ids = {r["id"] for r in all_rows}
                active_minutes = {round(int(r["at"]) / 60000) for r in all_rows if r["deleted"] == 0}

            for item in incoming:
                if not isinstance(item, dict):
                    continue
                raw_at = item.get("at")
                if not isinstance(raw_at, (int, float)) or isinstance(raw_at, bool):
                    continue
                at_ms = int(round(raw_at))
                if at_ms <= 0 or at_ms > ts + 86_400_000:
                    continue
                minute_bucket = round(at_ms / 60000)
                raw_id = str(item.get("id") or "").strip()
                fid = raw_id if re.match(r"^[A-Za-z0-9._-]{2,64}$", raw_id) else make_id("m", at_ms)
                if not replace and (fid in known_ids or minute_bucket in active_minutes):
                    continue
                if replace and minute_bucket in active_minutes:
                    continue
                note = str(item.get("note") or "").strip()[:160]
                conn.execute(
                    """
                    INSERT INTO feedings(id, at, note, updated_at, deleted)
                    VALUES (?, ?, ?, ?, 0)
                    ON CONFLICT(id) DO UPDATE SET
                        at = excluded.at,
                        note = excluded.note,
                        updated_at = excluded.updated_at,
                        deleted = 0
                    """,
                    (fid, at_ms, note, ts),
                )
                known_ids.add(fid)
                active_minutes.add(minute_bucket)
                added += 1
                changed = True

            if isinstance(settings_patch, dict) and replace:
                current = self._read_state_unlocked(conn)["settings"]
                updated = sanitize_settings(settings_patch, current)
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('settings', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (json.dumps(updated, ensure_ascii=False),),
                )
                changed = True

            if changed:
                self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        if changed:
            self.events.publish(state)
        return 200, {"ok": True, "added": added, "state": state}

    def reset(self) -> tuple[int, dict]:
        ts = now_ms()
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE feedings SET deleted = 1, updated_at = ? WHERE deleted = 0", (ts,))
            conn.execute(
                "INSERT INTO meta(key, value) VALUES ('settings', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (json.dumps(DEFAULT_SETTINGS, ensure_ascii=False),),
            )
            self._bump_rev_unlocked(conn)
            state = self._read_state_unlocked(conn)
        self.events.publish(state)
        return 200, {"ok": True, "state": state}


STORE: DiaryStore | None = None


class Handler(BaseHTTPRequestHandler):
    server_version = "persik/2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Strip long hex tokens from access logs
        msg = fmt % args
        msg = re.sub(r"/persik/[a-f0-9]{12,64}", "/persik/<redacted>", msg)
        sys.stderr.write(f"{self.address_string()} {msg}\n")

    def _cors_headers(self):
        origin = self.headers.get("Origin", "")
        if origin and (origin == ALLOWED_ORIGIN or origin.endswith("://nomanual.ai")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        else:
            self.send_header("Access-Control-Allow-Origin", ALLOWED_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")

    def _common_headers(self):
        self.send_header("X-Robots-Tag", "noindex, nofollow")

    def _reply_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self._common_headers()
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> tuple[dict | None, tuple[int, str] | None]:
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0 or length > MAX_BODY:
            return None, (413, "payload too large")
        if length == 0:
            return {}, None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            return None, (400, "bad json")
        if not isinstance(data, dict):
            return None, (400, "object expected")
        return data, None

    def _clean_path(self) -> str:
        raw = unquote(self.path.split("?", 1)[0])
        return raw if raw.startswith("/") else f"/{raw}"

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self._common_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self._handle_get(head_only=True)

    def do_GET(self):
        self._handle_get(head_only=False)

    def _handle_get(self, head_only: bool = False):
        assert STORE is not None
        path = self._clean_path()

        if path == "/api/state":
            return self._reply_json(200, STORE.get_state())

        if path == "/api/events":
            return self._serve_sse()

        legacy = LEGACY_RE.match(path)
        if legacy and not legacy.group(2):
            return self._reply_json(200, STORE.get_state())

        if path.startswith("/api/") or path.startswith("/persik/"):
            return self._reply_json(404, {"ok": False, "error": "not found"})

        return self._serve_static(path, head_only=head_only)

    def _serve_sse(self):
        assert STORE is not None
        q = STORE.events.subscribe()
        try:
            self.send_response(200)
            self._cors_headers()
            self._common_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            initial = json.dumps(STORE.get_state(), ensure_ascii=False)
            self.wfile.write(f"event: state\ndata: {initial}\n\n".encode("utf-8"))
            self.wfile.flush()

            while True:
                try:
                    msg = q.get(timeout=20.0)
                    chunk = f"event: state\ndata: {msg}\n\n".encode("utf-8")
                except queue.Empty:
                    chunk = b": ping\n\n"
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            STORE.events.unsubscribe(q)

    def _serve_static(self, path: str, head_only: bool = False):
        rel = path.lstrip("/") or "index.html"
        parts = Path(rel).parts
        if not parts:
            rel = "index.html"
            parts = ("index.html",)

        top = parts[0]
        allowed = (len(parts) == 1 and top in STATIC_TOP_FILES) or (len(parts) >= 2 and top in STATIC_DIRS)
        if not allowed:
            return self._reply_json(404, {"ok": False, "error": "not found"})

        target = (PUBLIC_DIR / rel).resolve()
        if not target.is_relative_to(PUBLIC_DIR) or not target.is_file():
            return self._reply_json(404, {"ok": False, "error": "not found"})

        data = target.read_bytes()
        etag = f'"{hashlib.sha1(data).hexdigest()[:16]}"'
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self._common_headers()
            self.send_header("ETag", etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json", "application/manifest+json"):
            ctype = f"{ctype}; charset=utf-8"

        cache = "public, max-age=604800" if top in IMMUTABLE_DIRS else "no-store"
        self.send_response(200)
        self._common_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", cache)
        self.send_header("ETag", etag)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_POST(self):
        assert STORE is not None
        path = self._clean_path()
        body, err = self._read_json()
        if err:
            return self._reply_json(err[0], {"ok": False, "error": err[1]})
        assert body is not None

        if path == "/api/feed":
            note = str(body.get("note") or "")
            return self._reply_json(200, STORE.feed_now(note=note))

        if path == "/api/feedings":
            status, res = STORE.add_feeding(body)
            return self._reply_json(status, res)

        if path == "/api/merge":
            status, res = STORE.merge_feedings(
                body.get("feedings") or [],
                settings_patch=body.get("settings") if isinstance(body.get("settings"), dict) else None,
                replace=bool(body.get("replace")),
            )
            return self._reply_json(status, res)

        if path == "/api/reset":
            status, res = STORE.reset()
            return self._reply_json(status, res)

        legacy = LEGACY_RE.match(path)
        if legacy:
            if legacy.group(2) == "/feed":
                return self._reply_json(200, STORE.feed_now(note="с виджета"))
            status, res = STORE.merge_feedings(body.get("feedings") or [])
            return self._reply_json(status, res)

        return self._reply_json(404, {"ok": False, "error": "not found"})

    def do_PUT(self):
        assert STORE is not None
        path = self._clean_path()
        body, err = self._read_json()
        if err:
            return self._reply_json(err[0], {"ok": False, "error": err[1]})
        assert body is not None

        if path == "/api/settings":
            status, res = STORE.update_settings(body)
            return self._reply_json(status, res)

        item = FEEDING_ITEM_RE.match(path)
        if item:
            status, res = STORE.update_feeding(item.group(1), body)
            return self._reply_json(status, res)

        legacy = LEGACY_RE.match(path)
        if legacy and not legacy.group(2):
            status, res = STORE.merge_feedings(body.get("feedings") or [])
            return self._reply_json(status, res)

        return self._reply_json(404, {"ok": False, "error": "not found"})

    do_PATCH = do_PUT

    def do_DELETE(self):
        assert STORE is not None
        path = self._clean_path()
        item = FEEDING_ITEM_RE.match(path)
        if item:
            status, res = STORE.delete_feeding(item.group(1))
            return self._reply_json(status, res)
        return self._reply_json(404, {"ok": False, "error": "not found"})


def import_legacy_dir(store: DiaryStore, folder: Path) -> None:
    files = sorted(glob.glob(str(folder / "*.json")))
    collected: list[dict] = []
    latest_settings: dict | None = None
    best_count = -1
    for fpath in files:
        try:
            data = json.loads(Path(fpath).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        feedings = data.get("feedings")
        if isinstance(feedings, list):
            collected.extend(feedings)
            if len(feedings) > best_count and isinstance(data.get("settings"), dict):
                best_count = len(feedings)
                latest_settings = data["settings"]
    collected.sort(key=lambda x: x.get("at", 0) if isinstance(x, dict) else 0)
    _, result = store.merge_feedings(collected)
    if latest_settings:
        store.update_settings(latest_settings)
    total = len(store.get_state()["feedings"])
    print(f"Imported legacy JSONs from {len(files)} files: +{result.get('added', 0)} new, {total} total feedings in DB.")


def main():
    global STORE
    parser = argparse.ArgumentParser(description="Persik diary server")
    parser.add_argument("--import-dir", type=Path, help="Import legacy JSON files into SQLite and exit")
    parser.add_argument("--port", type=int, default=PORT, help="Port to listen on")
    parser.add_argument("--host", default=HOST, help="Bind address")
    args = parser.parse_args()

    STORE = DiaryStore(DB_PATH)
    if args.import_dir:
        import_legacy_dir(STORE, args.import_dir)
        return

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    sys.stderr.write(f"persik server listening on http://{args.host}:{args.port} (db={DB_PATH}, public={PUBLIC_DIR})\n")
    server.serve_forever()


if __name__ == "__main__":
    main()
