"""Regresi offline memakai database sintetis dan satu variasi ejaan terkurasi."""
from contextlib import closing
from datetime import date
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import collect
import daily
from identity import regulation
import sync

DAY = "2026-12-01"
KICK = DAY + "T12:00:00.000Z"
STAMP = DAY + "T15:00:00.000Z"


class MergeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.live = self.home / "live"
        self.storage = self.live / "storage"
        self.storage.mkdir(parents=True)
        (self.live / "state").mkdir()
        self.data = self.live / "data"
        self.data.mkdir()
        self.cache = self.home / "goal.db"
        self.dataset = self.storage / "thestats_dataset.db"
        self.ml = self.storage / "ml1_prospective.db"
        self.up = self.storage / "upcoming_fixtures.db"
        teams = [{"members": [{"system": "sportmonks", "team_id": tid}],
                  "canonical_id": "sm:" + tid, "aliases": []} for tid in ["3431", "guest"]]
        (self.data / "team-canonical.json").write_text(json.dumps({"teams": teams}))
        (self.data / "fixture-links.json").write_text('{"links":[]}')
        self.game = dict(id="ABC", leagueId="cmr77dvgm0001rx060h6ivt4p",
                         countryName="Germany", leagueName="2. Bundesliga", leagueYear="2026",
                         matchDate=DAY, kickoffUtc=KICK, matchStatus="FINISHED", stageName=None,
                         homeTeamId="cmr79j1th00ysrx06h6l8e731", homeTeamName="Greuther Furth",
                         awayTeamId="guestRemote", awayTeamName="Guest",
                         homeTeamFtScore=1, awayTeamFtScore=0, homeTeamScore=1, awayTeamScore=0)
        with collect._store(self.cache) as db, db:
            db.execute("INSERT INTO batches VALUES (?,1,1,?)", (DAY, STAMP))
            db.execute("INSERT INTO fixtures VALUES ('ABC',?,?,?)", (DAY, STAMP, json.dumps(self.game)))
        with closing(sqlite3.connect(self.up)) as up:
            up.executescript(f"""
            CREATE TABLE upcoming_fixtures AS SELECT 'sm_1' match_id,'sm:85' competition_id,
              '2. Bundesliga' competition_name,'Germany' competition_country,'{KICK}' utc_date,
              '2026-11-30T16:00:00Z' fetched_utc, 'scheduled' status,NULL stage_name,'3431' home_team_id,'SpVgg Greuther Fürth' home_team_name,
              'guest' away_team_id,'Guest' away_team_name,0 is_neutral;
            """)
        with closing(sqlite3.connect(self.dataset)) as db:
            db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE teams(team_id PRIMARY KEY,name,updated_at);
            CREATE TABLE matches(match_id PRIMARY KEY,competition_id,season,utc_date,status,
                home_team_id,away_team_id,home_score,away_score,updated_at,available_at);
            INSERT INTO matches(match_id,competition_id,season,utc_date) VALUES('historic','sm:85','2026','2026-10-11');
            CREATE TABLE canonical_fixtures(fixture_uid TEXT PRIMARY KEY,competition_id,season,home_cid,away_cid,
                home_name,away_name,stage_or_leg,kickoff_utc,kickoff_precision,state,neutral,score_basis,
                current_revision,created_at,updated_at);
            CREATE TABLE fixture_aliases(source,source_match_id PRIMARY KEY,fixture_uid,method,a,b);
            CREATE TABLE fixture_identity_queue(source_match_id,resolved_at);
            CREATE TABLE result_revisions(fixture_uid,match_id,revision,status,home_score,away_score,
                score_basis,source,observed_at,checksum,settlement_policy_version);
            """)
        with closing(sqlite3.connect(self.ml)) as ml:
            ml.executescript(f"""
            CREATE TABLE predictions(match_id TEXT PRIMARY KEY,competition_id,home_name,away_name,kickoff_utc,
                predicted_at,status,champ_p_h,champ_p_d,champ_p_a,cand_p_h,cand_p_d,cand_p_a);
            INSERT INTO predictions VALUES('sm_1','sm:85','SpVgg Greuther Fürth','Guest','{KICK}',
                '2026-11-30T16:00:00Z','pending',0.5,0.3,0.2,0.6,0.2,0.2);
            CREATE TABLE gradings(match_id PRIMARY KEY,graded_at,home_score,away_score,ll_champ,ll_cand,delta,score_source);
            """)

    def merge(self):
        return sync.merge(self.live, self.cache, [DAY])

    def test_alias_recovery_and_idempotence(self):
        with patch.object(sync, "grade", side_effect=RuntimeError("simulasi restart")):
            with self.assertRaises(RuntimeError):
                self.merge()
        result = self.merge()
        self.assertEqual((result["matches_added"], result["graded"]), (0, 1))
        self.assertEqual(self.merge()["graded"], 0)
        with sync.read_only(self.dataset) as db:
            self.assertEqual(db.execute("SELECT method FROM goal_links").fetchone()[0], "alias")
            self.assertEqual(db.execute("SELECT count(*) FROM fixture_aliases").fetchone()[0], 2)
        with sync.read_only(self.ml) as ml:
            self.assertAlmostEqual(ml.execute("SELECT ll_champ FROM gradings").fetchone()[0], 0.69314718056)
            self.assertEqual(ml.execute("SELECT cand_p_h FROM predictions").fetchone()[0], 0.6)

    def test_daily_schedule_without_ml_never_creates_prediction(self):
        with closing(sqlite3.connect(self.ml)) as db, db:
            db.execute("DELETE FROM predictions")
        self.assertEqual(self.merge()["matches_added"], 0)
        with closing(sqlite3.connect(self.dataset)) as db, db:
            db.execute("UPDATE goal_settings SET started_at='2026-11-29T00:00:00Z'")
        result = self.merge()
        self.assertEqual((result["matches_added"], result["graded"]), (1, 0))
        with sync.read_only(self.ml) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM predictions").fetchone()[0], 0)

    def test_rollback_bad_probability(self):
        with closing(sqlite3.connect(self.ml)) as ml, ml:
            ml.execute("UPDATE predictions SET cand_p_h=1.7")
        with self.assertRaises(ValueError):
            self.merge()
        with sync.read_only(self.dataset) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM goal_fixtures").fetchone()[0], 0)

    def test_foreign_uid_and_moved_time_are_held(self):
        with closing(sqlite3.connect(self.dataset)) as db, db:
            db.execute("INSERT INTO fixture_aliases(source_match_id,fixture_uid) VALUES('sm_1','existing')")
        self.assertEqual(self.merge()["graded"], 0)
        with closing(sqlite3.connect(self.dataset)) as db, db:
            db.execute("DELETE FROM fixture_aliases")
        with closing(sqlite3.connect(self.up)) as db, db:
            db.execute("UPDATE upcoming_fixtures SET utc_date='2026-12-01T13:00:00Z'")
        self.assertEqual(self.merge()["matches_added"], 0)

    def test_changed_result_is_quarantined(self):
        self.merge()
        with collect._store(self.cache) as db, db:
            self.game.update(homeTeamScore=0, homeTeamFtScore=0)
            db.execute("UPDATE fixtures SET payload=?,observed=?", (json.dumps(self.game), DAY + "T16:00:00Z"))
        self.assertEqual(self.merge()["held_changes"], 1)
        with sync.read_only(self.dataset) as db:
            self.assertEqual(db.execute("SELECT home_score FROM matches WHERE match_id='sm_1'").fetchone()[0], 1)

    def test_special_scores_and_metrics(self):
        for change in (dict(matchStatus="AFTER_ET"), dict(homeTeamPenaltyScore=4),
                       dict(awayTeamFtScore=None), dict(awayTeamScore=2)):
            self.assertIsNone(regulation(dict(self.game, **change)))
        raw = json.dumps({"fullTime": [{"type": k, "home": h, "away": 3}
                         for k, h in [("Shots Total", 10), ("On Target", 3), ("Shots On Goal", 4)]]})
        self.assertEqual(sync.metrics(raw)[:4], (10, 3, None, None))

    def test_job_lock_phase_and_stat_priority(self):
        (self.home / "instance.json").write_text('{"phase":"retired"}')
        self.assertEqual(daily.run(self.home, self.home), {"skipped": "inactive"})
        with daily.job_lock(self.home / "collector.lock"):
            with self.assertRaises(BlockingIOError):
                daily.run(self.home, self.home)
        self.assertEqual(daily.targets(self.cache, self.live, date.fromisoformat(DAY)), ["ABC"])
        (self.home / "instance.json").write_text('{"phase":"active"}')
        res = daily.run(self.home, self.home, seed=True)
        self.assertEqual(res["graded"], 1)
        self.assertTrue((self.live / "state/backup.request").exists())
        marker = self.live / "state/goal-settlement.request"
        self.assertTrue(marker.exists())
        payload = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual((payload["version"], payload["source"], payload["matches_added"], payload["attempts"]),
                         (1, "goal", 1, 0))
        # Idempoten: larian kedua tanpa matches_added baru tidak mengganti penanda yang belum dikonsumsi.
        marker.unlink()
        res2 = daily.run(self.home, self.home, seed=True)
        self.assertEqual(res2["matches_added"], 0)
        self.assertFalse(marker.exists())

    def test_settlement_survives_after_commit_interruption(self):
        (self.home / "instance.json").write_text('{"phase":"active"}')
        marker = self.live / "state/goal-settlement.request"
        with patch.object(sync, "grade", side_effect=RuntimeError("terputus")):
            with self.assertRaisesRegex(RuntimeError, "terputus"):
                daily.run(self.home, self.home, seed=True)
        request = marker.read_bytes()
        self.assertEqual(daily.run(self.home, self.home, seed=True)["matches_added"], 0)
        self.assertEqual(marker.read_bytes(), request)

    def test_settlement_marker_failure_rolls_back(self):
        (self.home / "instance.json").write_text('{"phase":"active"}')
        with patch.object(daily, "_record_settlement_request", side_effect=OSError("gagal")):
            with self.assertRaisesRegex(OSError, "gagal"):
                daily.run(self.home, self.home, seed=True)
        self.assertEqual(daily.run(self.home, self.home, seed=True)["matches_added"], 1)

    def test_settlement_marker_accumulates_when_pending(self):
        marker = self.live / "state/goal-settlement.request"
        marker.write_text(json.dumps({
            "version": 1, "request_id": "old", "source": "goal", "matches_added": 3, "graded": 2, "attempts": 2,
        }))
        daily._record_settlement_request(self.live / "state", 4)
        updated = json.loads(marker.read_text(encoding="utf-8"))
        self.assertEqual((updated["matches_added"], updated["attempts"]), (7, 0))
        self.assertNotEqual(updated["request_id"], "old")
