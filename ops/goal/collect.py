"""Kolektor GOAL REST untuk SQLite pilot. Jalankan pada satu host POSIX."""
from contextlib import contextmanager
from datetime import date, datetime, timezone
from email.utils import parsedate_to_datetime
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sqlite3
import time

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY, path TEXT, started TEXT, status INT, left_today INT, reset_at INT, response_hash TEXT);
CREATE TABLE IF NOT EXISTS fixtures(id TEXT PRIMARY KEY, dt TEXT, observed TEXT, payload TEXT);
CREATE TABLE IF NOT EXISTS batches(dt TEXT PRIMARY KEY, n INT, pages INT, verified TEXT);
CREATE TABLE IF NOT EXISTS stats(id TEXT PRIMARY KEY, observed TEXT, payload TEXT);
"""
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]+")
DAY_SECONDS = 86400
PAGE_SIZE = 100
BODY_LIMIT = 5_000_000


class QuotaStop(Exception):
    """Jeda normal sampai kuota tersedia."""


def _iso(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat()


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _header_int(response, name, maximum):
    value = response.getheader(name)
    if value is None or re.fullmatch(r"[0-9]{1,12}", value.strip()) is None:
        return None
    number = int(value)
    return number if number <= maximum else None


def _retry_after(response, now):
    value = response.getheader("retry-after")
    if value is None:
        return 0
    value = value.strip()
    if re.fullmatch(r"[0-9]{1,12}", value):
        return int(value)
    try:
        return max(0, parsedate_to_datetime(value).timestamp() - now)
    except (ValueError, TypeError, OverflowError):
        return 0


@contextmanager
def _store(path):
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        # POSIX flock serializes collectors while SQLite manages its own locks.
        fcntl.flock(fd, fcntl.LOCK_EX)
        db = sqlite3.connect(path, timeout=10)
        try:
            db.executescript(SCHEMA)
            yield db
        finally:
            db.close()
    finally:
        os.close(fd)


class _Client:
    def __init__(self, db, key_file, budget, reserve):
        _require(type(budget) is int and 0 <= budget <= 1000, "budget tidak valid")
        _require(type(reserve) is int and 0 <= reserve <= 1000, "reserve tidak valid")
        self.db = db
        self.key_file = key_file
        self.limit = min(budget, 1000 - reserve)
        self.reserve = reserve
        self.attempts = 0
        self.key = None

    def _request_slot(self, endpoint):
        now = time.time()
        utc_start = int(now) // DAY_SECONDS * DAY_SECONDS
        previous_429 = self.db.execute(
            "SELECT started, reset_at FROM calls WHERE status = 429 ORDER BY id DESC LIMIT 1"
        ).fetchone()
        if previous_429:
            started, reset = previous_429
            stop_until = reset if reset is not None else (
                datetime.fromisoformat(started).timestamp() + DAY_SECONDS
            )
            if now < stop_until:
                raise QuotaStop

        active = self.db.execute(
            """SELECT reset_at FROM calls WHERE typeof(reset_at) = 'integer'
               ORDER BY id DESC LIMIT 1"""
        ).fetchone()
        # Until the provider advertises a boundary, count against UTC.
        start = utc_start
        if active:
            reset = active[0]
            windows = (int(now) - reset) // DAY_SECONDS
            start = reset + windows * DAY_SECONDS
        count = self.db.execute(
            "SELECT count(*) FROM calls WHERE julianday(started) >= julianday(?)",
            (_iso(start),),
        ).fetchone()[0]
        if self.attempts >= self.limit or count >= self.limit:
            raise QuotaStop
        remaining = self.db.execute(
            """SELECT left_today - (SELECT count(*) FROM calls AS later WHERE later.id > c.id)
               FROM calls AS c WHERE c.reset_at > ? AND c.left_today IS NOT NULL
               ORDER BY c.id DESC LIMIT 1""", (now,)
        ).fetchone()
        if remaining and remaining[0] <= self.reserve:
            raise QuotaStop
        if self.key is None:
            try:
                self.key = self.key_file.read_text(encoding="ascii").strip().removeprefix("Bearer ").strip()
            except (OSError, UnicodeError):
                raise ValueError("berkas kunci GOAL tidak terbaca") from None
            _require(
                self.key and all(33 <= ord(char) <= 126 for char in self.key),
                "format kunci GOAL tidak valid",
            )
        _require(self.key not in endpoint, "URL GOAL tidak aman")
        # Commit before I/O so crashes and failed attempts consume a slot.
        with self.db:
            call_id = self.db.execute(
                "INSERT INTO calls(path, started) VALUES (?, ?)", (endpoint, _iso(now))
            ).lastrowid
        self.attempts += 1
        return call_id

    def fetch(self, endpoint, allow_missing=False):
        retry_delay = 0
        for attempt in range(3):
            time.sleep(max(0.4, 3 * attempt, retry_delay))
            retry_delay = 0
            call_id = self._request_slot(endpoint)
            connection = http.client.HTTPSConnection("api.goal-api.com", timeout=22)
            try:
                connection.request(
                    "GET", "/v1" + endpoint,
                    headers={"Authorization": "Bearer " + self.key,
                             "User-Agent": "AppBola-Data/1.0", "Accept": "application/json"},
                )
                response = connection.getresponse()
                status = response.status
                remaining = _header_int(response, "x-ratelimit-remaining", 1_000_000)
                now = time.time()
                reset = _header_int(response, "x-ratelimit-reset", int(now) + DAY_SECONDS + 1)
                if reset is not None and reset <= now:
                    reset = None
                # Persist rate metadata even if reading the body fails.
                with self.db:
                    self.db.execute(
                        "UPDATE calls SET status=?, left_today=?, reset_at=? WHERE id=?",
                        (status, remaining, reset, call_id),
                    )
                if status == 429:
                    raise QuotaStop
                if status in (500, 502, 503, 504):
                    retry_delay = _retry_after(response, now)
                    if retry_delay > 15:
                        raise QuotaStop
                    continue
                if status == 404 and allow_missing:
                    return None, _iso(now)
                _require(status == 200, f"GOAL HTTP {status}")
                _require(remaining is not None and reset is not None, "header kuota GOAL tidak valid")
                raw = response.read(BODY_LIMIT + 1)
            except (OSError, http.client.HTTPException):
                continue
            finally:
                connection.close()

            _require(len(raw) <= BODY_LIMIT and self.key.encode() not in raw, "muatan GOAL tidak aman")
            try:
                payload = json.loads(raw)
            except (ValueError, UnicodeError, RecursionError):
                raise ValueError("JSON GOAL tidak valid") from None
            _require(isinstance(payload, dict) and payload.get("success") is True, "status JSON GOAL")
            # Detect a credential also when the provider used JSON escape sequences.
            encoded_key = json.dumps(self.key, ensure_ascii=False)[1:-1]
            _require(encoded_key not in json.dumps(payload, ensure_ascii=False), "muatan GOAL tidak aman")
            with self.db:
                self.db.execute(
                    "UPDATE calls SET response_hash=? WHERE id=?",
                    (hashlib.sha256(raw).hexdigest(), call_id),
                )
            return payload, _iso(now)
        raise RuntimeError("percobaan GOAL habis")


def _collect_day(db, client, day):
    rows = {}
    total = None
    pages = 0
    while True:
        offset = len(rows)
        payload, observed = client.fetch(f"/fixtures/date/{day}?limit={PAGE_SIZE}&offset={offset}")
        page = payload.get("pagination")
        items = payload.get("data")
        _require(isinstance(page, dict) and isinstance(items, list), "bentuk halaman GOAL")
        if total is None:
            total = page.get("total")
        end = offset + len(items)
        _require(
            type(total) is int and 0 <= total <= 5000
            and type(page.get("total")) is int and page["total"] == total
            and type(page.get("offset")) is int and page["offset"] == offset
            and len(items) <= PAGE_SIZE and end <= total
            and page.get("hasMore") is (end < total)
            and (bool(items) or total == 0),
            "pagination GOAL tidak lengkap",
        )
        for item in items:
            fixture_id = item.get("id") if isinstance(item, dict) else None
            _require(
                isinstance(fixture_id, str) and IDENTIFIER.fullmatch(fixture_id)
                and fixture_id not in rows and item.get("matchDate") == day,
                "identitas atau tanggal fixture GOAL tidak cocok",
            )
            rows[fixture_id] = (
                fixture_id, day, observed, json.dumps(item, ensure_ascii=False, separators=(",", ":")),
            )
        pages += 1
        if end == total:
            break

    with db:
        db.execute("DELETE FROM fixtures WHERE dt=?", (day,))
        try:
            db.executemany("INSERT INTO fixtures VALUES (?, ?, ?, ?)", rows.values())
        except sqlite3.IntegrityError:
            raise ValueError("ID GOAL juga tercatat pada tanggal lain") from None
        db.execute(
            """INSERT INTO batches VALUES (?, ?, ?, ?) ON CONFLICT(dt) DO UPDATE SET
               n=excluded.n, pages=excluded.pages, verified=excluded.verified""",
            (day, total, pages, _iso(time.time())),
        )


def collect(path: Path, key_file: Path, days: list[str], budget=950, reserve=50):
    """Verifikasi tanggal UTC secara atomik. Saat kuota habis, kembali normal."""
    _require(
        all(isinstance(day, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) for day in days),
        "format tanggal GOAL tidak valid",
    )
    if any(date.fromisoformat(day).isoformat() != day for day in days):
        raise ValueError("tanggal GOAL tidak valid")

    with _store(path) as db:
        client = _Client(db, key_file, budget, reserve)
        try:
            for day in dict.fromkeys(days):
                today = _iso(time.time())[:10]
                if db.execute(
                    "SELECT 1 FROM batches WHERE dt=? AND substr(verified, 1, 10)=?", (day, today)
                ).fetchone():
                    continue
                _collect_day(db, client, day)
        except QuotaStop:
            return


def statistics(path: Path, key_file: Path, ids: list[str], budget=950, reserve=50):
    """Ambil statistik untuk fixture yang dikenal dan belum tersimpan."""
    _require(
        all(isinstance(fixture_id, str) and IDENTIFIER.fullmatch(fixture_id) for fixture_id in ids),
        "ID statistik GOAL tidak valid",
    )
    with _store(path) as db:
        client = _Client(db, key_file, budget, reserve)
        try:
            for fixture_id in dict.fromkeys(ids):
                if db.execute("SELECT 1 FROM stats WHERE id=?", (fixture_id,)).fetchone():
                    continue
                _require(
                    db.execute("SELECT 1 FROM fixtures WHERE id=?", (fixture_id,)).fetchone(),
                    "fixture statistik GOAL belum dikenal",
                )
                item, observed = client.fetch(f"/fixtures/{fixture_id}/statistics", allow_missing=True)
                if item is None:
                    continue
                data = item.get("data")
                _require(
                    item.get("fixtureId") == fixture_id and isinstance(data, dict)
                    and isinstance(data.get("match"), dict),
                    "statistik GOAL tidak cocok",
                )
                with db:
                    db.execute(
                        "INSERT INTO stats VALUES (?, ?, ?)",
                        (fixture_id, observed, json.dumps(data["match"], ensure_ascii=False,
                                                         separators=(",", ":"))),
                    )
        except QuotaStop:
            return
