import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops/portable"))

import store
from runtime import settings
from store import Store, digest, head


class TransportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "remote"
        self.folder.mkdir()
        self.payload = self.root / "payload"
        self.payload.mkdir()
        self.remote = Store("privat:bola")
        mock = patch.object(store, "_run", self.rclone)
        mock.start()
        self.addCleanup(mock.stop)
        self.events = []
        self.archive = self.payload / "snapshot.tar.gz"
        self.archive.write_bytes(b"archive")
        self.metadata()

    def metadata(self):
        entry = {"parent": None, "release": "v1", "generation": "s1", "host": "a",
                 "frozen_at": "2020-01-01T00:00:00Z", "unpacked_bytes": 10,
                 "archive_sha256": digest(self.archive)["sha256"]}
        (self.payload / "manifest.json").write_text(json.dumps(entry))

    def rclone(self, action, *args):
        def local(path):
            if path.startswith("privat:bola/"):
                return self.folder / path.removeprefix("privat:bola/")
            return Path(path)
        self.events.append((action, args[-1]))
        if action == "lsf":
            return "".join(str(p.relative_to(self.folder)) + "\n" for p in self.folder.glob(
                args[-1].lstrip("/"))).encode()
        if action == "cat":
            if "--include" in args:
                return b"".join(p.read_bytes() for p in self.folder.glob(args[-1].lstrip("/")))
            return local(args[-1]).read_bytes()
        self.assertEqual(action, "copyto")
        self.assertIn("--immutable", args)
        start, end = (local(p) for p in args[-2:])
        if end.exists():
            self.assertEqual(start.read_bytes(), end.read_bytes())
        end.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(start, end)

    def upload(self):
        return self.remote.upload("snapshots", "s1", self.payload)

    def test_readback_before_commit_and_retry(self):
        receipt = self.upload()
        writes = [path for action, path in self.events if action == "copyto"]
        self.assertEqual(len(writes), 5)
        self.assertTrue(writes[-1].endswith("READY.json"))
        self.assertEqual(self.remote.history(), {"s1": receipt})
        self.assertEqual(self.upload(), receipt)
        self.archive.write_bytes(b"changed")
        self.metadata()
        with self.assertRaisesRegex(ValueError, "ID sudah"):
            self.upload()

    def test_interrupted_or_corrupt_readback_not_committed(self):
        def damaged(action, *args):
            result = self.rclone(action, *args)
            if action == "copyto" and args[-2].endswith("s1/snapshot.tar.gz") and not args[-1].startswith("privat:"):
                Path(args[-1]).write_bytes(b"broken")
            return result

        with patch.object(store, "_run", damaged), self.assertRaisesRegex(ValueError, "Checksum"):
            self.upload()
        self.assertEqual(self.remote.history(), {})
        self.upload()
        self.assertEqual(head(self.remote.history()), "s1")

    def test_download_corruption_stops_before_restore(self):
        self.upload()
        (self.folder / "snapshots/s1/snapshot.tar.gz").write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "Checksum"):
            self.remote.download("snapshots", "s1", self.root / "download")

    def seed_source(self, *, parent=None):
        source = self.root / "distribution"
        source.mkdir()
        release = self.root / "release"
        release.mkdir()
        archives = {}
        for name in ("bootstrap.tar.gz", "image.tar.gz"):
            path = release / name
            path.write_bytes(name.encode())
            archives[name] = digest(path)
        (release / "release.json").write_text(json.dumps({
            "format": 1, "release": "v1", "architecture": "amd64", "image_id": "sha256:" + "a" * 64,
            "files": {name: entry["sha256"] for name, entry in archives.items()},
            "sizes": {name: entry["bytes"] for name, entry in archives.items()},
        }))
        manifest = self.payload / "manifest.json"
        metadata = json.loads(manifest.read_text())
        metadata.update(parent=parent, format=1, final=True, archive_bytes=self.archive.stat().st_size)
        manifest.write_text(json.dumps(metadata))
        with patch.object(self, "folder", source), patch.object(store, "now", return_value="2020-01-01T00:01:00Z"):
            self.remote.upload("releases", "v1", release)
            self.upload()
        self.events.clear()
        return source

    def assert_no_remote_writes(self):
        self.assertFalse(any(action == "copyto" and target.startswith("privat:bola/")
                             for action, target in self.events))

    def test_seed_publishes_first_pair_and_retry_is_idempotent(self):
        source = self.seed_source()
        self.assertIsInstance(self.remote.seed(source, "s1"), dict)
        self.assertEqual(self.remote.keys("releases"), ["v1"])
        self.assertEqual(head(self.remote.history()), "s1")
        for relative in ("releases/v1", "snapshots/s1"):
            ready = json.loads((source / relative / "READY.json").read_text())
            published = json.loads((self.folder / relative / "READY.json").read_text())
            self.assertEqual(
                {key: value for key, value in published.items() if key != "verified_at"},
                {key: value for key, value in ready.items() if key != "verified_at"},
            )
            for name in ready["files"]:
                self.assertEqual((self.folder / relative / name).read_bytes(), (source / relative / name).read_bytes())
        self.events.clear()
        self.assertIsInstance(self.remote.seed(source, "s1"), dict)
        self.assert_no_remote_writes()

    def test_seed_rejects_different_remote_history_without_upload(self):
        source = self.seed_source()
        manifest = self.payload / "manifest.json"
        metadata = json.loads(manifest.read_text())
        manifest.write_text(json.dumps({**metadata, "generation": "other"}))
        existing = self.remote.upload("snapshots", "other", self.payload)
        self.events.clear()
        with self.assertRaises(ValueError):
            self.remote.seed(source, "s1")
        self.assert_no_remote_writes()
        self.assertEqual(self.remote.history(), {"other": existing})
        self.assertEqual(self.remote.keys("releases"), [])

    def test_seed_rejects_non_root_snapshot_without_upload(self):
        source = self.seed_source(parent="s0")
        with self.assertRaises(ValueError):
            self.remote.seed(source, "s1")
        self.assert_no_remote_writes()

    def test_seed_rejects_inconsistent_manifest_even_with_matching_file_digest(self):
        source = self.seed_source()
        snapshot = source / "snapshots/s1"
        manifest = snapshot / "manifest.json"
        metadata = json.loads(manifest.read_text())
        manifest.write_text(json.dumps({**metadata, "host": "different-host"}))
        marker = snapshot / "READY.json"
        ready = json.loads(marker.read_text())
        ready["files"]["manifest.json"] = digest(manifest)
        marker.write_text(json.dumps(ready))
        with self.assertRaises(ValueError):
            self.remote.seed(source, "s1")
        self.assert_no_remote_writes()

    def test_seed_validates_all_source_files_before_first_upload(self):
        source = self.seed_source()
        for relative, replacement in (("releases/v1/image.tar.gz", b"short"),
                                      ("snapshots/s1/snapshot.tar.gz", b"changed")):
            with self.subTest(path=relative):
                path = source / relative
                original = path.read_bytes()
                try:
                    path.write_bytes(replacement)
                    self.events.clear()
                    with self.assertRaises(ValueError):
                        self.remote.seed(source, "s1")
                    self.assert_no_remote_writes()
                finally:
                    path.write_bytes(original)

    def test_seed_corrupt_readback_does_not_publish_snapshot(self):
        source = self.seed_source()
        readback = []

        def damaged(action, *args):
            result = self.rclone(action, *args)
            if action == "copyto" and args[-2] == "privat:bola/snapshots/s1/snapshot.tar.gz":
                readback.append(args[-1])
                Path(args[-1]).write_bytes(b"broken")
            return result

        with patch.object(store, "_run", damaged), self.assertRaises(ValueError):
            self.remote.seed(source, "s1")
        self.assertTrue(readback)
        self.assertEqual(self.remote.history(), {})

    def test_lineage_over_timestamp(self):
        records = {"c": {"parent": "b"}, "a": {"parent": None}, "b": {"parent": "a"}}
        self.assertEqual(head(records), "c")
        for extra in ({"d": {"parent": "b"}}, {"d": {"parent": "d"}}, {"a": {"parent": "c"}}):
            with self.assertRaises(ValueError):
                head({**records, **extra})

    def test_ids_and_remote_required(self):
        for remote in ("", "folder", "-option:value", "drive:", ":local:relative"):
            with self.assertRaises(ValueError):
                Store(remote)
        for key in ("../s1", "x/y", "s1\n", "..", ""):
            with self.assertRaises(ValueError):
                self.remote.record("snapshots", key)

    def test_free_feed_requires_an_explicit_private_profile(self):
        private = self.root / ".env.local"
        self.assertFalse(settings(self.root)["private_env"])
        private.write_text("BOLA_FEED_PROFILE=free\n")
        private.chmod(0o600)
        info = settings(self.root)
        self.assertEqual(info["profile"], "free")
        self.assertEqual(info["missing"], [])
        self.assertIn("FOOTBALL_DATA_API_TOKEN", info["unconfigured"])
        self.assertIn("NINE_ROUTER_API_KEY", info["unconfigured"])
        private.chmod(0o644)
        self.assertFalse(settings(self.root)["private_env"])
        private.chmod(0o600)
        for data in ("", "BOLA_FEED_PROFILE=other", "BOLA_FEED_PROFILE=free\nSTATS_API_KEY=value"):
            private.write_text(data)
            self.assertIn("NINE_ROUTER_API_KEY", settings(self.root)["missing"])
        private.unlink()
        other = self.root / "alternate"
        other.write_text("BOLA_FEED_PROFILE=free\n")
        other.chmod(0o600)
        private.symlink_to(other)
        self.assertFalse(settings(self.root)["private_env"])

    def test_env_names_only(self):
        private = self.root / ".env.local"
        private.write_text("NINE_ROUTER_API_KEY=PRIVATE_VALUE\nSTATS_API_KEY=\n")
        private.chmod(0o600)
        info = settings(self.root)
        self.assertNotIn("NINE_ROUTER_API_KEY", info["missing"])
        self.assertIn("STATS_API_KEY", info["missing"])
        self.assertNotIn("PRIVATE_VALUE", str(info))
        private.chmod(0o644)
        self.assertFalse(settings(self.root)["private_env"])
