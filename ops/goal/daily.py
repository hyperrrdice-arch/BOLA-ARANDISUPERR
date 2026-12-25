"""GOAL harian untuk satu host aktif. Kunci API hanya dibaca oleh pengambil."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path

import collect
from identity import HERE, moment, regulation
from sync import merge, read_only, require, utc


@contextmanager
def job_lock(path, *, wait=False):
    with path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        yield


def active(home):
    return json.loads((home / "instance.json").read_bytes())["phase"] == "active"


def dates(today, cache):
    # Hasil terbaru dahulu. Periksa kembali pertandingan terlambat tanpa
    # meminta semua tanggal lama pada setiap eksekusi.
    days = [(today - timedelta(days=n)).isoformat() for n in (1, 2, 3)]
    if cache.exists():
        with read_only(cache) as db:
            delayed = db.execute("""SELECT DISTINCT dt FROM fixtures
                WHERE dt BETWEEN ? AND ? AND json_extract(payload,'$.matchStatus')
                IN ('LIVE','SCHEDULED','POSTPONED') ORDER BY dt DESC""",
                                 ((today - timedelta(days=10)).isoformat(), days[-1]))
            days.extend(r[0] for r in delayed if r[0] not in days)
    return days


def targets(cache, live, today):
    leagues = {row["goal_id"] for row in json.loads((HERE / "leagues.json").read_bytes())}
    with read_only(live / "storage/ml1_prospective.db") as ml:
        pending = {moment(r[0]) for r in ml.execute("SELECT kickoff_utc FROM predictions WHERE status='pending'")}
    with read_only(cache) as db:
        rows = db.execute("""SELECT f.id,f.dt,f.payload FROM fixtures f LEFT JOIN stats s USING(id)
                      WHERE s.id IS NULL AND f.dt BETWEEN ? AND ?""",
                          ((today - timedelta(days=31)).isoformat(), today.isoformat()))
        queue = []
        for gid, day, raw in rows:
            g = json.loads(raw)
            if g["leagueId"] in leagues and g.get("kickoffUtc") and regulation(g):
                queue.append((moment(g["kickoffUtc"]) in pending, day, gid))
    return [gid for _, _, gid in sorted(queue, reverse=True)]


def run(home, work, key=None, *, seed=False):
    live, cache = home / "live", work / "goal.db"
    today = datetime.now(timezone.utc).date()
    with job_lock(work / "collector.lock"):
        if not active(home):
            return {"skipped": "inactive"}
        if not seed:
            require(key and key.is_file(), "Kunci GOAL belum dipasang")
            # Jangan menahan jobs.lock selama menunggu jaringan.
            collect.collect(cache, key, dates(today, cache))
            collect.statistics(cache, key, targets(cache, live, today))
        with read_only(cache) as db:
            days = [r[0] for r in db.execute("SELECT dt FROM batches WHERE dt >= ? ORDER BY dt",
                                           ("" if seed else (today - timedelta(days=31)).isoformat(),))]
            quota = db.execute("SELECT left_today,reset_at FROM calls ORDER BY id DESC LIMIT 1").fetchone()
            calls = db.execute("SELECT COUNT(*) FROM calls WHERE started>=?", (today.isoformat(),)).fetchone()[0]
        require(days, "Belum ada batch lengkap")
        with job_lock(live / "state/jobs.lock", wait=True):
            if not active(home):
                return {"skipped": "inactive"}
            result = merge(live, cache, days)
            if result["matches_added"] or result["graded"]:
                marker = live / "state/backup.request"
                if not marker.exists():
                    tmp = marker.with_suffix(".goal")
                    tmp.write_text(json.dumps({"requested_utc": utc(), "job": "goal", "status": "success"}))
                    tmp.replace(marker)
        return dict(result, completed_at=utc(), cache_calls_utc=calls,
                    remaining=quota[0] if quota else None, reset=quota[1] if quota else None)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--key-file", type=Path)
    parser.add_argument("--seed", action="store_true", help="Impor cache lengkap tanpa jaringan")
    args = parser.parse_args()
    print(json.dumps(run(args.home.resolve(), args.work.resolve(), args.key_file, seed=args.seed)))
