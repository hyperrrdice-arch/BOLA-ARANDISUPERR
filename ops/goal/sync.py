"""Integrasi inkremental di bawah jobs.lock. Tidak mengganti file database Live."""
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
import json
import math
import sqlite3
import uuid

from identity import moment, regulation, resolve

SCHEMA = """
CREATE TABLE IF NOT EXISTS goal_settings(id INTEGER PRIMARY KEY CHECK(id=1), started_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_fixtures(
 goal_id TEXT PRIMARY KEY, league_id TEXT, country TEXT, league TEXT, season TEXT,
 kickoff_utc TEXT, home_id TEXT, away_id TEXT, home_name TEXT, away_name TEXT, state TEXT,
 ft_home INT, ft_away INT, observed_at TEXT NOT NULL, source_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS goal_date ON goal_fixtures(kickoff_utc,league_id);
CREATE TABLE IF NOT EXISTS goal_match_stats(
 goal_id TEXT PRIMARY KEY REFERENCES goal_fixtures(goal_id), observed_at TEXT NOT NULL,
 shots_home INT, shots_away INT, sot_home INT, sot_away INT, conflicts TEXT, stat_types INT, source_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_team_map(goal_team_id TEXT PRIMARY KEY,team_cid TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS goal_league_map(goal_league_id TEXT PRIMARY KEY,competition_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_links(
 match_id TEXT PRIMARY KEY, goal_id TEXT REFERENCES goal_fixtures(goal_id),
 method TEXT, verdict TEXT, fixture_uid TEXT REFERENCES canonical_fixtures(fixture_uid));
CREATE UNIQUE INDEX IF NOT EXISTS goal_accepted_once ON goal_links(goal_id) WHERE verdict='accept';
CREATE TABLE IF NOT EXISTS goal_discrepancies(
 goal_id TEXT, observed_at TEXT, reason TEXT, payload TEXT, PRIMARY KEY(goal_id,observed_at));
CREATE TABLE IF NOT EXISTS ml.goal_evidence(
 match_id TEXT PRIMARY KEY REFERENCES predictions(match_id),
 goal_id TEXT, method TEXT, verdict TEXT, fixture_uid TEXT, observed_at TEXT, merged_at TEXT NOT NULL);
"""


def require(ok, message):
    if not ok:
        raise ValueError(message)


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_only(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("PRAGMA query_only=ON")
    return closing(db)


@contextmanager
def transaction(db):
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")


def metrics(raw):
    by_type = defaultdict(set)
    for row in json.loads(raw).get("fullTime") or []:
        if isinstance(row, dict) and row.get("type"):
            by_type[row["type"]].add((row.get("home"), row.get("away")))
    conflicts = {k for k, v in by_type.items() if len(v) > 1}

    def pair(*keys):
        values = {v for k in keys for v in by_type.get(k, ())}
        if len(values) > 1:
            conflicts.update(keys)
        if len(values) != 1:
            return None, None
        items = next(iter(values))
        if not all(str(s).isascii() and str(s).isdigit() and 0 <= int(s) <= 120 for s in items):
            return None, None
        return tuple(int(s) for s in items)

    shots, sot = pair("Shots Total"), pair("Shots On Goal", "On Target")
    if any(a is not None and b is not None and a < b for a, b in zip(shots, sot)):
        shots = sot = (None, None)
        conflicts.add("shots_range")
    return *shots, *sot, json.dumps(sorted(conflicts)), len(by_type)


def observations(db, cache, days):
    # Bukti untuk pertandingan yang sudah diterima dibekukan. Perubahan perlu ditinjau.
    games = {}
    for day in days:
        batch = cache.execute("SELECT n FROM batches WHERE dt=?", (day,)).fetchone()
        if not batch:
            continue
        rows = cache.execute("SELECT id,observed,payload FROM fixtures WHERE dt=?", (day,)).fetchall()
        require(len(rows) == batch[0], "Batch GOAL parsial")
        for gid, stamp, raw in rows:
            g = json.loads(raw)
            require(g["id"] == gid and g["matchDate"] == day, "ID atau tanggal berbeda")
            score = regulation(g) or (None, None)
            seen = moment(stamp).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            values = (g["leagueId"], g["countryName"], g["leagueName"], str(g["leagueYear"]),
                      g["kickoffUtc"], g["homeTeamId"], g["awayTeamId"], g["homeTeamName"],
                      g["awayTeamName"], g["matchStatus"], *score)
            old = db.execute("SELECT * FROM goal_fixtures WHERE goal_id=?", (gid,)).fetchone()
            if old and old["observed_at"] > seen:
                continue
            if old and tuple(old)[1:13] != values:
                frozen = db.execute("SELECT 1 FROM goal_links WHERE goal_id=? AND verdict='accept'", (gid,)).fetchone()
                if frozen or old["ft_home"] is not None or old["league_id"] != g["leagueId"] or (
                    old["home_id"], old["away_id"]) != (g["homeTeamId"], g["awayTeamId"]):
                    db.execute("INSERT OR IGNORE INTO goal_discrepancies VALUES(?,?,?,?)",
                               (gid, seen, "perubahan identitas atau hasil", raw))
                    continue
            if not old or old["source_json"] != raw and old["ft_home"] is None:
                db.execute("""INSERT INTO goal_fixtures VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(goal_id) DO UPDATE SET country=excluded.country, league=excluded.league,
                    season=excluded.season, kickoff_utc=excluded.kickoff_utc, home_name=excluded.home_name,
                    away_name=excluded.away_name, state=excluded.state, ft_home=excluded.ft_home,
                    ft_away=excluded.ft_away, observed_at=excluded.observed_at, source_json=excluded.source_json""",
                           (gid, *values, seen, raw))
            games[gid] = g
            stat = cache.execute("SELECT observed,payload FROM stats WHERE id=?", (gid,)).fetchone()
            if stat:
                db.execute("INSERT OR IGNORE INTO goal_match_stats VALUES(?,?,?,?,?,?,?,?,?)",
                           (gid, stat[0], *metrics(stat[1]), stat[1]))
    return games


def insert_match(db, p, f, g, mapping, now):
    gid, method, home, away = mapping
    mid, league = p["match_id"], p["competition_id"]
    seen = db.execute("SELECT observed_at FROM goal_fixtures WHERE goal_id=?", (gid,)).fetchone()[0]
    require(moment(g["kickoffUtc"]) < moment(seen) <= moment(now), "Urutan waktu")
    uid = "fx_" + str(uuid.uuid5(uuid.NAMESPACE_URL, "https://api.goal-api.com/v1/fixtures/" + gid))
    h, a = regulation(g)
    for side, cid in (("home", home), ("away", away)):
        db.execute("INSERT INTO goal_team_map VALUES(?,?) ON CONFLICT(goal_team_id) DO NOTHING", (g[side + "TeamId"], cid))
        db.execute("INSERT INTO teams(team_id,name,updated_at) VALUES(?,?,?) ON CONFLICT(team_id) DO NOTHING",
                   (f[side + "_team_id"], f[side + "_team_name"], now))
    db.execute("INSERT OR IGNORE INTO goal_league_map VALUES(?,?)", (g["leagueId"], league))
    require(db.execute("SELECT competition_id FROM goal_league_map WHERE goal_league_id=?",
                       (g["leagueId"],)).fetchone()[0] == league, "Pemetaan liga berubah")
    db.execute("""INSERT INTO matches(match_id,competition_id,season,utc_date,status,home_team_id,away_team_id,
               home_score,away_score,updated_at,available_at) VALUES(?,?,?,?,'finished',?,?,?,?,?,?)""",
               (mid, league, g["leagueYear"], p["kickoff_utc"], f["home_team_id"], f["away_team_id"], h, a, now, seen))
    db.execute("""INSERT INTO canonical_fixtures(fixture_uid,competition_id,season,home_cid,away_cid,home_name,
               away_name,stage_or_leg,kickoff_utc,kickoff_precision,state,neutral,score_basis,current_revision,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,'exact','finished',?,'regulation',1,?,?)""",
               (uid, league, g["leagueYear"], home, away, f["home_team_name"], f["away_team_name"],
                f["stage_name"], p["kickoff_utc"], f["is_neutral"], now, now))
    for source, alias in (("sportmonks", mid), ("goal-api", "goal_" + gid)):
        db.execute("INSERT INTO fixture_aliases VALUES(?,?,?,?,?,?)", (source, alias, uid, "goal_" + method, seen, seen))
    payload = json.dumps([uid, "finished", h, a, None, None, None, None, "goal-api"], separators=(",", ":"))
    digest = hashlib.sha256(payload.encode()).hexdigest()[:32]
    db.execute("""INSERT INTO result_revisions(fixture_uid,match_id,revision,status,home_score,away_score,score_basis,
               source,observed_at,checksum,settlement_policy_version) VALUES(?,?,1,'finished',?,?,'regulation','goal-api',?,?,'k1-2026-11')""",
               (uid, mid, h, a, seen, digest))
    db.execute("INSERT INTO goal_links VALUES(?,?,?,'accept',?)", (mid, gid, method, uid))


def losses(p, h, a):
    label = "h" if h > a else "d" if h == a else "a"
    result = []
    for model in ("champ", "cand"):
        probs = [p[model + "_p_" + x] for x in "hda"]
        require(all(0 <= q <= 1 for q in probs) and abs(sum(probs) - 1) < 1e-5, "Probabilitas tidak valid")
        result.append(-math.log(min(1 - 1e-12, max(1e-12, p[model + "_p_" + label]))))
    return result


def grade(db, now):
    # WAL tidak menjamin commit atomik lintas file. goal_links adalah antrean tahan restart.
    added = 0
    with transaction(db):
        rows = db.execute("""SELECT p.*, l.goal_id,l.method,l.fixture_uid,f.observed_at,f.ft_home,f.ft_away,
                    m.home_score,m.away_score,r.home_score AS rh,r.away_score AS ra,r.source,r.score_basis,
                    m.utc_date,m.competition_id AS league
            FROM goal_links l JOIN ml.predictions p USING(match_id)
            JOIN goal_fixtures f USING(goal_id) JOIN matches m USING(match_id)
            JOIN canonical_fixtures c ON c.fixture_uid=l.fixture_uid
            JOIN result_revisions r ON r.fixture_uid=c.fixture_uid AND r.revision=c.current_revision
            WHERE l.verdict='accept' AND p.status='pending'""")
        for p in rows:
            mid, h, a = p["match_id"], p["ft_home"], p["ft_away"]
            require((h, a) == (p["home_score"], p["away_score"]) == (p["rh"], p["ra"])
                    and p["source"] == "goal-api" and p["score_basis"] == "regulation"
                    and p["utc_date"] == p["kickoff_utc"] and p["league"] == p["competition_id"]
                    and moment(p["predicted_at"]) < moment(p["utc_date"]) < moment(p["observed_at"]), "Bukti tidak konsisten")
            base, challenger = losses(p, h, a)
            db.execute("INSERT INTO ml.gradings VALUES(?,?,?,?,?,?,?,?)",
                       (mid, now, h, a, base, challenger, challenger - base, "goal-api"))
            db.execute("UPDATE ml.predictions SET status='graded' WHERE match_id=? AND status='pending'", (mid,))
            db.execute("INSERT INTO ml.goal_evidence VALUES(?,?,?,'accept',?,?,?)",
                       (mid, p["goal_id"], p["method"], p["fixture_uid"], p["observed_at"], now))
            added += 1
    return added


def anchors(predictions, fixtures, start):
    # Sebelum pemasangan hanya cocokkan kohor prospektif yang memang sudah
    # dikumpulkan. Sesudahnya jadwal pra-kickoff juga boleh menjadi jangkar.
    # Tidak membuat baris prediksi atau nilai ML untuk laga tanpa prediksi.
    result = dict(predictions)
    for mid, f in fixtures.items():
        if mid in result or not mid.startswith("sm_") or moment(f["utc_date"]) < start:
            continue
        if not f["fetched_utc"] or moment(f["fetched_utc"]) >= moment(f["utc_date"]):
            continue
        result[mid] = dict(match_id=mid, competition_id=f["competition_id"], kickoff_utc=f["utc_date"],
                           predicted_at=f["fetched_utc"], home_name=f["home_team_name"],
                           away_name=f["away_team_name"], status="pending")
    return result


def merge(live, cache_path, days, *, before_commit=None):
    storage = live / "storage"
    dataset = storage / "thestats_dataset.db"
    ml = storage / "ml1_prospective.db"
    require(dataset.is_file() and ml.is_file(), "Database belum dipulihkan")
    with read_only(storage / "upcoming_fixtures.db") as up:
        fixtures = {r["match_id"]: r for r in up.execute("SELECT * FROM upcoming_fixtures")}
    with closing(sqlite3.connect(dataset.as_uri() + "?mode=rw", uri=True, timeout=15, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("ATTACH DATABASE ? AS ml", (ml.as_uri() + "?mode=rw",))
        db.execute("PRAGMA main.synchronous=FULL")
        db.execute("PRAGMA ml.synchronous=FULL")
        db.executescript(SCHEMA)
        with transaction(db), read_only(cache_path) as cache:
            games = observations(db, cache, days)
            predictions = {r["match_id"]: r for r in db.execute("SELECT * FROM ml.predictions")}
            now = utc()
            db.execute("INSERT OR IGNORE INTO goal_settings VALUES(1,?)", (now,))
            start = moment(db.execute("SELECT started_at FROM goal_settings WHERE id=1").fetchone()[0])
            local = anchors(predictions, fixtures, start)
            selected = resolve(db, live / "data", fixtures, local, games)
            for mid, mapping in selected.items():
                game = games[mapping[0]]
                if mid in predictions:
                    losses(predictions[mid], *regulation(game))
                insert_match(db, local[mid], fixtures[mid], game, mapping, now)
            # jobs.lock tetap dipegang pemanggil. Jika proses terputus setelah commit,
            # scheduler sudah memiliki permintaan. Rollback paling jauh memicu satu
            # pemeriksaan tanpa hasil baru dan tidak mengubah data lama.
            if selected and before_commit is not None:
                before_commit(len(selected))
        graded = grade(db, utc())
        return {"observations": len(games), "matches_added": len(selected), "graded": graded,
                "held_changes": db.execute("SELECT count(*) FROM goal_discrepancies").fetchone()[0]}
