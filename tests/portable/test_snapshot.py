import hashlib
import io
import json
import sqlite3
import sys
import tarfile
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops/portable"))

from snapshot import (  # noqa: E402
    ARCHIVE_NAME,
    DB_TABLES,
    MANIFEST_NAME,
    SnapshotError,
    capture_state,
    create_snapshot,
    inspect_state,
    package_snapshot,
    restore_snapshot,
)


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


def make_state(root):
    for directory in ("storage", "data/model-artifacts", "state"):
        (root / directory).mkdir(parents=True)
    for filename, tables in DB_TABLES.items():
        with closing(sqlite3.connect(root / "storage" / filename)) as db:
            db.execute("PRAGMA user_version=7")
            for table in tables:
                columns = {
                    "meta": "key TEXT PRIMARY KEY, value TEXT",
                    "packages": "id INTEGER PRIMARY KEY, match_id TEXT",
                    "picks": "id INTEGER PRIMARY KEY, package_id INTEGER, match_id TEXT, published_prob REAL, published_at_utc TEXT",
                    "pick_outcomes": "pick_id INTEGER PRIMARY KEY REFERENCES picks(id)",
                    "fix4_daily_decisions": "date_wib TEXT",
                }.get(table, "id INTEGER PRIMARY KEY")
                db.execute(f"CREATE TABLE {table} ({columns})")
            if filename == "analysis_snapshots.db":
                db.execute("INSERT INTO packages VALUES (1, 'a')")
                db.execute("INSERT INTO meta VALUES ('free_refresh_last_success_utc', '2026-12-25T05:00:00Z')")
            elif filename == "picks.db":
                db.execute("INSERT INTO picks VALUES (1, 1, 'a', 0.3, '2026-12-25T04:00:00Z')")
                db.execute("INSERT INTO pick_outcomes VALUES (1)")
                db.execute("INSERT INTO fix4_tickets VALUES (1)")
                db.execute("INSERT INTO fix4_daily_decisions VALUES ('2026-12-25')")
            db.commit()

    ratings = b'{"leagues":{"T":{"label":"Test"}}}'
    digest = hashlib.sha256(ratings).hexdigest()
    (root / f"data/model-artifacts/ratings-{digest}.json").write_bytes(ratings)
    former = b'{"leagues":{}}'
    former_digest = hashlib.sha256(former).hexdigest()
    (root / f"data/model-artifacts/ratings-{former_digest}.json").write_bytes(former)
    model = {
        "manifestVersion": 1,
        "modelVersion": "test",
        "generatedBy": "fixture",
        "engine": {"implementation": "fixture", "ratingsVersion": "test"},
        "config": {
            "kappa": 1, "kfit": 1, "halfLifeDays": 1, "rhoMode": "zero",
            "blend": {"kind": "james-stein", "kappaScale": 2},
        },
        "training": {
            "leagueCount": 1, "teamCount": 0, "totalMatches": 0, "perLeague": [],
            "window": {"start": "", "end": "", "basis": "artifact-derived"},
        },
        "calibration": {"calibrated": 0, "partial": 0, "uncalibrated": 0, "unknown": 0},
        "ratingsHash": f"sha256:{digest[:16]}",
    }
    content = json.dumps(model, sort_keys=True, separators=(",", ":")).encode()
    model["contentHash"] = "sha256:" + hashlib.sha256(content).hexdigest()
    model["generatedAt"] = "2026-12-25T04:00:00Z"
    write_json(root / "data/model-manifest.json", model)
    write_json(root / "data/model-manifest.candidate.json", model | {"modelVersion": "candidate"})
    write_json(root / "data/team-canonical.json", {"teams": []})
    write_json(root / "data/fixture-links.json", {"links": []})
    write_json(root / "data/league-canonical.json", {"leagues": []})
    (root / "state/jobs.json").write_bytes(b'{\n "version":1,"slots":{"test":{"status":"failed"}}\n}\n')
    return digest


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / "source"
        self.output = self.root / "snapshot"
        self.destination = self.root / "restored"
        self.digest = make_state(self.source)
        self.metadata = dict(generation="gen01", parent=None, release="test-release", host="vps-a")

    def create(self):
        return create_snapshot(self.source, self.output, **self.metadata)

    def change_archive(self, member, content=None):
        original = self.output / ARCHIVE_NAME
        replacement = self.root / "replacement.tar.gz"
        with tarfile.open(original, "r:gz") as archive, tarfile.open(replacement, "w:gz") as rewritten:
            for entry in archive:
                rewritten.addfile(entry, archive.extractfile(entry))
            rewritten.addfile(member, io.BytesIO(content) if content is not None else None)
        replacement.replace(original)
        manifest_path = self.output / MANIFEST_NAME
        manifest = json.loads(manifest_path.read_bytes())
        manifest["archive_bytes"] = original.stat().st_size
        manifest["archive_sha256"] = hashlib.sha256(original.read_bytes()).hexdigest()
        write_json(manifest_path, manifest)

    def assert_no_restore(self):
        self.assertFalse(self.destination.exists())
        self.assertEqual(list(self.root.glob(".restore-*")), [])

    def test_round_trip_and_exclusions(self):
        self.output.mkdir()
        for artifact in (
            ".env.local", "data/picks.db", "data/ignored.json", "data/ignored.log", "state/backup.request",
        ):
            (self.source / artifact).write_text("skip", encoding="utf-8")
        (self.source / "data/logo-assets.json").symlink_to(self.source / ".env.local")
        manifest = self.create()

        self.assertEqual(set(path.name for path in self.output.iterdir()), {ARCHIVE_NAME, MANIFEST_NAME})
        self.assertEqual(manifest["archive_bytes"], (self.output / ARCHIVE_NAME).stat().st_size)
        self.assertEqual(manifest["unpacked_bytes"], sum(record["bytes"] for record in manifest["files"].values()))
        self.assertEqual(manifest["counts"]["picks"], 1)
        self.assertEqual(manifest["counts"]["outcomes"], 1)
        self.assertEqual(manifest["counts"]["tickets"], 1)
        self.assertEqual(manifest["counts"]["packages"], 1)
        self.assertEqual(manifest["counts"]["latest_decision"], "2026-12-25")
        self.assertEqual(manifest["counts"]["latest_publication"], "2026-12-25T04:00:00Z")
        self.assertEqual(manifest["counts"]["last_refresh"], "2026-12-25T05:00:00Z")
        self.assertEqual(manifest["counts"]["missing"], 0)
        self.assertEqual(manifest["counts"]["refs"], 1)
        self.assertEqual(manifest["schemas"]["picks.db"]["user_version"], 7)
        self.assertEqual(manifest["model"]["full_hash"], f"sha256:{self.digest}")
        self.assertEqual(len([name for name in manifest["files"] if name.startswith("data/model-artifacts/")]), 2)

        restored = restore_snapshot(self.output, self.destination)
        self.assertEqual(restored, manifest)
        self.assertEqual(inspect_state(self.destination), {key: manifest[key] for key in (
            "counts", "schemas", "registries", "model", "jobs", "files",
        )})
        expected_files = set(manifest["files"])
        actual_files = {str(path.relative_to(self.destination)) for path in self.destination.rglob("*") if path.is_file()}
        self.assertEqual(actual_files, expected_files)
        for name in ("state/jobs.json", "data/model-manifest.candidate.json"):
            self.assertEqual((self.destination / name).read_bytes(), (self.source / name).read_bytes())
        self.assertEqual(self.destination.stat().st_mode & 0o777, 0o700)

    def test_split_capture_copies_committed_wal_and_allows_absent_journal(self):
        (self.source / "state/jobs.json").unlink()
        captured = self.root / "captured"
        with closing(sqlite3.connect(self.source / "storage/picks.db")) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA wal_autocheckpoint=0")
            db.execute("INSERT INTO picks VALUES (2, 1, 'a', 0.5, '2026-12-25T04:10:00Z')")
            db.commit()
            self.assertGreater((self.source / "storage/picks.db-wal").stat().st_size, 0)
            frozen_at = capture_state(self.source, captured)
            db.execute("DELETE FROM picks WHERE id=2")
            db.commit()
        self.assertFalse((captured / "storage/picks.db-wal").exists())
        manifest = package_snapshot(captured, self.output, **self.metadata, frozen_at=frozen_at)
        self.assertEqual(manifest["counts"]["picks"], 2)
        self.assertEqual(manifest["counts"]["latest_publication"], "2026-12-25T04:10:00Z")
        self.assertIsNone(manifest["jobs"])
        restore_snapshot(self.output, self.destination)
        self.assertFalse((self.destination / "state/jobs.json").exists())

    def test_missing_database_and_symlink_rejected(self):
        path = self.source / "storage/predictions.db"
        path.rename(self.root / "missing.db")
        with self.assertRaisesRegex(SnapshotError, "predictions.db"):
            self.create()
        path.symlink_to(self.root / "missing.db")
        with self.assertRaisesRegex(SnapshotError, "predictions.db"):
            self.create()
        self.assertFalse(self.output.exists())

    def test_mixed_ledger_reports_wrong_match_even_with_same_package_id(self):
        with closing(sqlite3.connect(self.source / "storage/picks.db")) as db:
            db.execute("UPDATE picks SET match_id = 'older-match'")
            db.commit()
        with self.assertRaisesRegex(SnapshotError, "1 pilihan.*package_id dan match_id"):
            self.create()
        self.assertFalse(self.output.exists())

    def test_invalid_foreign_key_rejected(self):
        with closing(sqlite3.connect(self.source / "storage/picks.db")) as db:
            db.execute("INSERT INTO pick_outcomes VALUES (42)")
            db.commit()
        with self.assertRaisesRegex(SnapshotError, "foreign_key_check gagal: picks.db"):
            self.create()
        self.assertFalse(self.output.exists())

    def test_wrong_database_table_rejected(self):
        with closing(sqlite3.connect(self.source / "storage/football_master.db")) as db:
            db.execute("ALTER TABLE matches RENAME TO other")
        with self.assertRaisesRegex(SnapshotError, "Tabel wajib hilang di football_master.db"):
            self.create()

    def test_wrong_model_artifact_bytes_rejected(self):
        path = self.source / f"data/model-artifacts/ratings-{self.digest}.json"
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaisesRegex(SnapshotError, "Hash penuh artefak model"):
            self.create()
        self.assertFalse(self.output.exists())

    def test_wrong_model_manifest_content_rejected(self):
        path = self.source / "data/model-manifest.json"
        model = json.loads(path.read_bytes())
        model["modelVersion"] = "wrong-version"
        write_json(path, model)
        with self.assertRaisesRegex(SnapshotError, "contentHash manifest model"):
            self.create()

    def test_bad_archive_checksum_rejected_before_extraction(self):
        self.create()
        archive = self.output / ARCHIVE_NAME
        archive.write_bytes(b"X" + archive.read_bytes()[1:])
        with self.assertRaisesRegex(SnapshotError, "Checksum arsip"):
            restore_snapshot(self.output, self.destination)
        self.assert_no_restore()

    def test_bad_manifest_counts_rejected_after_extraction(self):
        manifest = self.create()
        manifest["counts"]["picks"] += 1
        write_json(self.output / MANIFEST_NAME, manifest)
        with self.assertRaisesRegex(SnapshotError, "gagal: counts"):
            restore_snapshot(self.output, self.destination)
        self.assert_no_restore()

    def test_bad_registry_checksum_rejected(self):
        manifest = self.create()
        manifest["files"]["data/team-canonical.json"]["sha256"] = "a" * 64
        write_json(self.output / MANIFEST_NAME, manifest)
        with self.assertRaisesRegex(SnapshotError, "Checksum anggota arsip.*team-canonical.json"):
            restore_snapshot(self.output, self.destination)
        self.assert_no_restore()

    def test_archive_path_traversal_rejected(self):
        self.create()
        entry = tarfile.TarInfo("../escape")
        entry.size = 4
        self.change_archive(entry, b"skip")
        with self.assertRaisesRegex(SnapshotError, "Anggota arsip tidak valid"):
            restore_snapshot(self.output, self.destination)
        self.assertFalse((self.root / "escape").exists())
        self.assert_no_restore()

    def test_tar_link_rejected_even_when_its_name_is_allowed(self):
        (self.source / "state/jobs.json").unlink()
        self.create()
        entry = tarfile.TarInfo("state/jobs.json")
        entry.type = tarfile.SYMTYPE
        entry.linkname = "../arbitrary"
        self.change_archive(entry)
        path = self.output / MANIFEST_NAME
        manifest = json.loads(path.read_bytes())
        manifest["files"]["state/jobs.json"] = {"sha256": "a" * 64, "bytes": 1}
        manifest["unpacked_bytes"] += 1
        write_json(path, manifest)
        with self.assertRaisesRegex(SnapshotError, "Anggota arsip tidak valid"):
            restore_snapshot(self.output, self.destination)
        self.assert_no_restore()

    def test_restore_refuses_existing_empty_destination(self):
        self.create()
        self.destination.mkdir()
        with self.assertRaisesRegex(SnapshotError, "Tujuan"):
            restore_snapshot(self.output, self.destination)
        self.assertEqual(list(self.destination.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
