import io
import json
import shutil
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stderr
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

from test_snapshot import make_state

import cli
import handoff
import store
from runtime import Runtime

RELEASE = "test-release"
RELEASE_INFO = {"release": RELEASE, "architecture": "amd64", "image_id": "sha256:" + "a" * 64,
                "git_sha": "b" * 40}


class HandoffTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.remote = self.root / "remote"
        self.remote.mkdir()
        self.active = set()
        self.runtimes = {}
        self.fail_commit = False
        self.store = store.Store("fixture:bola")
        self.enterContext(patch.object(store, "_run", side_effect=self.remote_command))
        self.enterContext(patch.object(handoff, "Runtime", side_effect=self.runtime_for))
        self.enterContext(patch.object(handoff.release, "load_release", side_effect=self.load_release))
        self.enterContext(patch.object(handoff.platform, "machine", return_value="x86_64"))
        self.enterContext(patch.object(handoff.os, "getuid", return_value=1000))
        self.enterContext(patch.object(handoff, "settings", return_value={"private_env": True, "missing": []}))
        release_folder = self.root / "release"
        release_folder.mkdir()
        files = ("bootstrap.tar.gz", "image.tar.gz")
        for name in files:
            (release_folder / name).write_text(name)
        meta = RELEASE_INFO | {"files": {name: store.digest(release_folder / name)["sha256"] for name in files}}
        (release_folder / "release.json").write_text(json.dumps(meta))
        self.store.upload("releases", RELEASE, release_folder)
        self.source = self.root / "source"
        make_state(self.source)

    def remote_command(self, command, *args):
        def path(location):
            if location.startswith("fixture:bola/"):
                return self.remote / location.removeprefix("fixture:bola/")
            return Path(location)

        if command == "cat":
            if "--include" in args:
                return b"".join(p.read_bytes() for p in self.remote.glob(args[-1].lstrip("/")))
            return path(args[-1]).read_bytes()
        if command == "lsf":
            markers = self.remote.glob(args[-1].lstrip("/"))
            return "\n".join(str(marker.relative_to(self.remote)) for marker in markers).encode()
        self.assertEqual((command, args[0]), ("copyto", "--immutable"))
        source, destination = map(path, args[1:])
        if self.fail_commit and destination.name == store.READY and destination.is_relative_to(self.remote):
            self.fail_commit = False
            raise RuntimeError("Simulasi sambungan putus sebelum konfirmasi")
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists():
            self.assertEqual(source.read_bytes(), destination.read_bytes())
        else:
            shutil.copyfile(source, destination)
        return b""

    def load_release(self, source, destination, *, engine):
        self.assertEqual(engine, "fixture")
        destination.mkdir()
        return json.loads((source / "release.json").read_bytes())

    def runtime_for(self, home, state, engine):
        self.assertEqual(engine, "fixture")
        if home not in self.runtimes:
            runtime = Mock(spec_set=Runtime)
            runtime.services.side_effect = lambda: ["web", "scheduler"] if home in self.active else []
            runtime.stop.side_effect = lambda: self.active.discard(home)

            def start(*, check_https=True):
                self.assertEqual(self.active, set(), "Penulis sebelumnya masih berjalan")
                self.active.add(home)

            runtime.start.side_effect = start
            runtime.recover.return_value = {"processed": 0}
            runtime.rehearse.return_value = {"processed": 0}
            self.runtimes[home] = runtime
        return self.runtimes[home]

    def host(self, name):
        home = self.root / name
        home.mkdir(exist_ok=True)
        return handoff.Handoff(home, self.store, "fixture")

    def bootstrap(self):
        initial = self.host("import").first(self.source, RELEASE)["generation"]
        writer = self.host("a")
        restored = writer.restore(initial)
        self.assertFalse(restored["source_off_confirmed"])
        self.assertEqual(self.active, set())
        writer.activate(None, writer.state["frozen_at"])
        self.assertEqual(self.active, {writer.home})
        return writer, initial

    def publish(self, writer, pick_id, match_id):
        self.assertEqual(self.active, {writer.home})
        with closing(sqlite3.connect(writer.live / "storage/analysis_snapshots.db")) as db:
            db.execute("INSERT INTO packages VALUES (?, ?)", (pick_id, match_id))
            db.commit()
        with closing(sqlite3.connect(writer.live / "storage/picks.db")) as db:
            db.execute("INSERT INTO picks VALUES (?, ?, ?, 0.35, '2026-12-25T04:10:00Z')",
                       (pick_id, pick_id, match_id))
            db.execute("INSERT INTO fix4_tickets VALUES (?)", (pick_id,))
            db.commit()

    def picks(self, writer):
        with closing(sqlite3.connect(writer.live / "storage/picks.db")) as db:
            return db.execute("SELECT id, match_id FROM picks ORDER BY id").fetchall()

    def test_planned_handoff_and_rollback_preserve_transactions(self):
        a, initial = self.bootstrap()
        stale = self.host("stale")
        stale.restore(initial)
        self.assertEqual(stale.rehearse()["network"], "none")
        self.assertEqual(self.active, {a.home})

        self.publish(a, 2, "b")
        first_handoff = a.backup(final=True)
        self.assertTrue(first_handoff["final"])
        self.assertEqual(a.state["phase"], "retired")
        self.assertEqual(self.active, set())

        with self.assertRaisesRegex(ValueError, "ujung riwayat"):
            stale.activate(None, a.state["frozen_at"])
        self.assertEqual(stale.rollback()["phase"], "cancelled")
        self.assertEqual(self.picks(stale), [(1, "a")])
        self.assertEqual(self.active, set())

        b = self.host("b")
        restored = b.restore(first_handoff["generation"])
        self.assertEqual(restored["counts"], first_handoff["counts"])
        self.assertEqual(restored["model"], handoff.snapshot.inspect_state(a.live)["model"])
        self.assertEqual(self.picks(b), [(1, "a"), (2, "b")])
        with self.assertRaisesRegex(ValueError, "Direktori sudah berisi data"):
            b.restore(initial)
        self.assertEqual(self.picks(b), [(1, "a"), (2, "b")])
        b.activate(None, a.state["frozen_at"])
        self.assertEqual(self.active, {b.home})
        self.runtimes[b.home].recover.assert_called_once_with(a.state["frozen_at"])
        with self.assertRaisesRegex(ValueError, "Status lokal tidak siap"):
            self.host("a").activate(None, b.state["frozen_at"])
        self.assertEqual(self.active, {b.home})

        self.publish(b, 3, "c")
        second_handoff = b.rollback()
        self.assertTrue(second_handoff["final"])
        self.assertEqual(b.state["phase"], "retired")
        self.assertEqual(self.active, set())

        c = self.host("c")
        self.assertEqual(c.restore(second_handoff["generation"])["counts"], second_handoff["counts"])
        self.assertEqual(self.picks(c), [(1, "a"), (2, "b"), (3, "c")])
        self.assertEqual(handoff.snapshot.inspect_state(c.live)["counts"]["tickets"], 3)
        c.activate(None, b.state["frozen_at"])
        self.assertEqual(self.active, {c.home})
        history = self.store.history()
        self.assertEqual(history[first_handoff["generation"]]["parent"], initial)
        self.assertEqual(history[second_handoff["generation"]]["parent"], first_handoff["generation"])

    def test_failed_routine_transfer_retries_frozen_copy_after_new_writes(self):
        a, initial = self.bootstrap()
        self.publish(a, 2, "copied")
        self.fail_commit = True
        with self.assertRaisesRegex(RuntimeError, "Simulasi sambungan putus"):
            a.backup()
        pending = json.loads(a.queue.read_bytes())
        generation = pending["generation"]
        self.assertEqual(a.state["generation"], initial)
        self.assertEqual(a.state["phase"], "active")
        self.assertEqual(self.active, {a.home})
        self.assertEqual(store.head(self.store.history()), initial)
        self.assertFalse((self.remote / "snapshots" / generation / store.READY).exists())
        with self.assertRaisesRegex(ValueError, "retry"):
            a.backup()

        self.publish(a, 3, "after-freeze")
        a = self.host("a")
        report = a.flush()
        self.assertEqual(report["generation"], generation)
        self.assertFalse(report["final"])
        self.assertEqual(report["counts"]["picks"], 2)
        self.assertEqual(self.picks(a), [(1, "a"), (2, "copied"), (3, "after-freeze")])
        self.assertEqual(self.active, {a.home})
        self.assertEqual(a.state["generation"], generation)
        self.assertEqual(store.head(self.store.history()), generation)
        self.assertFalse(a.queue.exists())
        self.assertFalse((a.home / "outbox" / generation).exists())
        self.assertTrue((a.home / "last-transfer.json").exists())

    def test_failed_final_transfer_leaves_writer_stopped_until_retry(self):
        a, initial = self.bootstrap()
        self.publish(a, 2, "before-stop")
        self.fail_commit = True
        with self.assertRaisesRegex(RuntimeError, "Simulasi sambungan putus"):
            a.backup(final=True)
        a = self.host("a")
        self.assertEqual(a.state["phase"], "paused")
        self.assertEqual(a.state["generation"], initial)
        self.assertEqual(self.active, set())
        with self.assertRaisesRegex(ValueError, "transfer masih tertunda"):
            a.activate(None, None)

        report = a.flush()
        self.assertTrue(report["final"])
        self.assertEqual(report["counts"]["picks"], 2)
        self.assertEqual(a.state["phase"], "retired")
        self.assertEqual(self.active, set())
        self.assertFalse(a.queue.exists())

    def test_operator_must_confirm_source_off_for_activation_and_import(self):
        commands = (
            ("deploy", ["activate"]),
            ("migrate", ["import", "--source", str(self.source), "--release", RELEASE]),
        )
        for group, args in commands:
            with self.subTest(group=group):
                with redirect_stderr(io.StringIO()) as error, self.assertRaises(SystemExit) as result:
                    cli.options(group, args)
                self.assertEqual(result.exception.code, 2)
                self.assertIn("--confirm-source-off", error.getvalue())
                self.assertTrue(cli.options(group, [*args, "--confirm-source-off"]).confirm_source_off)

    def test_due_uses_wib_schedule_and_request_threshold(self):
        current = datetime.fromisoformat("2026-12-24T20:30:00+00:00")
        marker = self.source / "state/backup.request"

        def due_since(age, at=current):
            return handoff.due(self.source, (current - age).isoformat(), at)

        self.assertFalse(due_since(timedelta(hours=1), current - timedelta(seconds=1)))
        self.assertTrue(due_since(timedelta(hours=1)))
        after_morning = current + timedelta(hours=12)
        self.assertTrue(due_since(timedelta(), after_morning))
        self.assertFalse(due_since(timedelta(), after_morning - timedelta(seconds=1)))

        marker.write_text('{"job":"refresh"}')
        self.assertFalse(handoff.due(self.source, current.isoformat(), current + timedelta(minutes=19)))
        self.assertTrue(handoff.due(self.source, current.isoformat(), current + timedelta(minutes=20)))
        marker.write_text('{"job":"fix4"}')
        self.assertTrue(handoff.due(self.source, current.isoformat(), current + timedelta(seconds=1)))

    def test_lock_rejects_second_holder_and_releases_after_exit(self):
        path = self.source / "state/jobs.lock"
        with handoff.locked(path):
            with self.assertRaisesRegex(RuntimeError, "Proses lain.*jobs.lock"):
                with handoff.locked(path):
                    self.fail("Dua proses memegang lock yang sama")
        with handoff.locked(path):
            self.assertTrue(path.exists())
