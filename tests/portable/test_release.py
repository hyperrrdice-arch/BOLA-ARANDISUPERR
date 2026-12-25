import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from ops.portable import release


def _add(archive, name, contents):
    member = tarfile.TarInfo(name)
    member.size = len(contents)
    archive.addfile(member, io.BytesIO(contents))


def _save_process(stream):
    class Save:
        stdout = stream

        def __enter__(self):
            return self

        def __exit__(self, *exception):
            stream.close()

        def wait(self):
            return 0

        def kill(self):
            pass

    return Save()


class FakeEngine:
    config = b'{"architecture":"amd64","os":"linux"}'
    digest = hashlib.sha256(config).hexdigest()
    image_id = f"sha256:{digest}"
    container = "a" * 64

    def __init__(self):
        self.tags = {"ball:tested": self.image_id, "localhost/unrelated:keep": "b" * 64}
        self.calls = []
        artifact = b'{"weights":[1]}'
        digest = hashlib.sha256(artifact).hexdigest()
        self.seed_files = {
            "team-canonical.json": '{"teams": []}',
            "league-canonical.json": '{"leagues": []}',
            "fixture-links.json": '{"links": []}',
            "model-manifest.json": json.dumps({
                "modelVersion": "fixture", "ratingsHash": f"sha256:{digest[:16]}",
            }),
            f"model-artifacts/ratings-{digest}.json": artifact.decode(),
        }
        self.available = {self.image_id}
        self.process = None

    def archive(self, *, tags=None):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w") as archive:
            _add(archive, f"{self.digest}.json", self.config)
            _add(archive, "layer.tar", b"layer payload")
            entry = {"Config": f"{self.digest}.json", "RepoTags": tags, "Layers": ["layer.tar"]}
            _add(archive, "manifest.json", json.dumps([entry]).encode())
            if tags:
                _add(archive, "repositories", b'{"localhost/unrelated":{"keep":"other"}}')
                _add(archive, "index.json", b'{"annotations":{"tag":"localhost/unrelated:keep"}}')
                _add(archive, "oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
        stream.seek(0)
        return stream

    def popen(self, command, *, stdout):
        self.calls.append(command)
        assert command[-1] == self.image_id

        return _save_process(self.archive(tags=["localhost/unrelated:keep"]))

    def run(self, command, **options):
        self.calls.append(command)
        returncode = 0
        stdout = stderr = ""
        operation = command[1:3]
        if command[0] == "git":
            stdout = "c" * 40 + "\n"
        elif operation == ["image", "inspect"]:
            reference = command[-1]
            image_id = reference if reference in self.available else self.tags.get(reference)
            if image_id is None:
                returncode, stderr = 1, f"Error: {reference}: image not known"
            else:
                stdout = json.dumps([{
                    "Id": image_id.removeprefix("sha256:"), "Architecture": "amd64", "Os": "linux",
                }])
        elif operation == ["image", "load"]:
            with tarfile.open(command[-1]) as archive:
                assert json.load(archive.extractfile("manifest.json"))[0]["RepoTags"] is None
                assert not release.IMAGE_TAG_METADATA.intersection(archive.getnames())
            self.available.add(self.image_id)
        elif operation == ["image", "tag"]:
            self.tags[command[-1]] = command[-2]
        elif command[1] == "create":
            assert command[2:] == ["--pull=never", self.image_id]
            stdout = self.container
        elif command[1] == "cp":
            assert command[2] == f"{self.container}:/app/data"
            target = Path(command[-1])
            target.mkdir()
            for name, contents in self.seed_files.items():
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(contents)
        elif operation == ["container", "rm"]:
            assert command[-2:] == ["--volumes", self.container]
        else:
            raise AssertionError(command)
        result = subprocess.CompletedProcess(command, returncode, stdout, stderr)
        if options.get("check"):
            result.check_returncode()
        return result


class FakeDocker29:
    media_type = "application/vnd.docker.distribution.manifest.v2+json"
    layer_type = "application/vnd.docker.image.rootfs.diff.tar"
    layer = b"layer payload"
    layer_digest = hashlib.sha256(layer).hexdigest()

    def __init__(self):
        self.calls = []
        self.images = {}
        self.expected_id = self.add_image(FakeEngine.config)
        self.other_id = self.add_image(b'{"architecture":"amd64","os":"linux","config":{"Env":["FIXTURE=other"]}}')
        self.loaded_id = self.expected_id
        self.tags = {"ball:tested": self.expected_id}

    def add_image(self, config):
        config_digest = hashlib.sha256(config).hexdigest()
        manifest = json.dumps({
            "schemaVersion": 2,
            "mediaType": self.media_type,
            "config": {
                "mediaType": "application/vnd.docker.container.image.v1+json",
                "digest": f"sha256:{config_digest}",
                "size": len(config),
            },
            "layers": [{
                "mediaType": self.layer_type,
                "digest": f"sha256:{self.layer_digest}",
                "size": len(self.layer),
            }],
        }).encode()
        manifest_digest = hashlib.sha256(manifest).hexdigest()
        image_id = f"sha256:{manifest_digest}"
        self.images[image_id] = {
            f"blobs/sha256/{config_digest}": config,
            f"blobs/sha256/{manifest_digest}": manifest,
            f"blobs/sha256/{self.layer_digest}": self.layer,
            "manifest.json": json.dumps([{
                "Config": f"blobs/sha256/{config_digest}",
                "RepoTags": None,
                "Layers": [f"blobs/sha256/{self.layer_digest}"],
            }]).encode(),
        }
        return image_id

    def popen(self, command, *, stdout):
        self.calls.append(command)
        assert command[:3] == ["docker", "image", "save"]
        assert stdout == subprocess.PIPE
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w") as archive:
            for name, contents in self.images[command[-1]].items():
                _add(archive, name, contents)
        stream.seek(0)
        return _save_process(stream)

    def run(self, command, *, capture_output=False, text=False, check=False):
        self.calls.append(command)
        returncode = 0
        stdout = stderr = ""
        operation = command[1:3]
        if command[0] == "git":
            stdout = "c" * 40 + "\n"
        elif operation == ["image", "inspect"]:
            reference = command[-1]
            image_id = self.tags.get(reference, reference)
            if image_id not in self.images:
                returncode, stderr = 1, f"Error: No such image: {reference}"
            else:
                stdout = json.dumps([{
                    "Id": image_id,
                    "Architecture": "amd64",
                    "Os": "linux",
                    "Descriptor": {"digest": image_id, "mediaType": self.media_type},
                }])
        elif operation == ["image", "load"]:
            stdout = f"Loaded image ID: {self.loaded_id}\n"
        elif operation == ["image", "tag"]:
            assert command[-2] in self.images
            self.tags[command[-1]] = command[-2]
        else:
            raise AssertionError(command)
        result = subprocess.CompletedProcess(
            command, returncode, stdout if capture_output and text else None,
            stderr if capture_output and text else None,
        )
        if check:
            result.check_returncode()
        return result


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        workspace = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.repo = workspace / "checkout"
        self.repo.mkdir()
        (self.repo / "ops/portable").mkdir(parents=True)
        (self.repo / "ops/systemd").mkdir()
        for name in release.BOOTSTRAP_REQUIRED | release.BACKUP_UNITS | {
            "ops/systemd/backup.env",
            "ops/portable/another.py", "ops/portable/entrypoint.sh", "ops/portable/jobs.cron",
            "ops/portable/.env", "ops/portable/.secret.yml", "secret.py",
        }:
            (self.repo / name).write_text(name)
        self.output = workspace / "bundle"
        self.loaded = workspace / "loaded"
        self.seeded = workspace / "seeded"
        self.engine = FakeEngine()
        self.enterContext(patch.object(release.subprocess, "run", self.engine.run))
        self.enterContext(patch.object(release.subprocess, "Popen", self.engine.popen))
        self.enterContext(patch.object(release.tempfile, "gettempdir", return_value=str(workspace)))

    def pack(self, *, engine="podman"):
        return release.create_release(
            self.repo, self.output, release="r1", image="ball:tested", engine=engine,
        )

    def use_docker29(self):
        docker = FakeDocker29()
        self.enterContext(patch.object(release.subprocess, "run", docker.run))
        self.enterContext(patch.object(release.subprocess, "Popen", docker.popen))
        return docker

    def test_docker29_create_keeps_configuration_id_in_release(self):
        docker = self.use_docker29()
        info = self.pack(engine="docker")
        self.assertEqual(info["image_id"], FakeEngine.image_id)
        persisted = json.loads((self.output / "release.json").read_bytes())
        self.assertEqual(persisted["image_id"], FakeEngine.image_id)
        self.assertIn(["docker", "image", "save", docker.expected_id], docker.calls)

    def test_docker29_loads_podman_release_and_reuses_verified_tag(self):
        self.pack()
        docker = self.use_docker29()
        tag = release.tag_for("r1")

        result = release.load_release(self.output, self.loaded, engine="docker")

        self.assertEqual(result["image_id"], FakeEngine.image_id)
        self.assertEqual(result["engine_image_id"], docker.expected_id)
        self.assertEqual(docker.tags[tag], docker.expected_id)
        load = ["docker", "image", "load"]
        save = ["docker", "image", "save", docker.expected_id]
        apply_tag = ["docker", "image", "tag", docker.expected_id, tag]
        commands = [command[:3] if command[:3] == load else command for command in docker.calls]
        self.assertLess(commands.index(load), commands.index(save))
        self.assertLess(commands.index(save), commands.index(apply_tag))
        self.assertTrue((self.loaded / "deploy.sh").is_file())

        retry = self.loaded.with_name("retry")
        docker.calls.clear()
        result = release.load_release(self.output, retry, engine="docker")
        self.assertEqual(result["image_id"], FakeEngine.image_id)
        self.assertEqual(result["engine_image_id"], docker.expected_id)
        self.assertTrue((retry / "deploy.sh").is_file())
        self.assertFalse(any(call[1:3] in (["image", "load"], ["image", "tag"]) for call in docker.calls))

    def test_docker29_rejects_loaded_image_with_different_configuration(self):
        self.pack()
        docker = self.use_docker29()
        docker.loaded_id = docker.other_id
        tag = release.tag_for("r1")

        with self.assertRaises(ValueError):
            release.load_release(self.output, self.loaded, engine="docker")
        self.assertTrue(any(call[1:3] == ["image", "load"] for call in docker.calls))
        self.assertFalse(any(call[1:3] == ["image", "tag"] for call in docker.calls))
        self.assertNotIn(tag, docker.tags)
        self.assertFalse(self.loaded.exists())

    def test_docker29_does_not_overwrite_tag_with_different_configuration(self):
        self.pack()
        docker = self.use_docker29()
        tag = release.tag_for("r1")
        docker.tags[tag] = docker.other_id

        with self.assertRaises(ValueError):
            release.load_release(self.output, self.loaded, engine="docker")
        self.assertEqual(docker.tags[tag], docker.other_id)
        self.assertFalse(any(call[1:3] in (["image", "load"], ["image", "tag"]) for call in docker.calls))
        self.assertFalse(self.loaded.exists())

    def _refresh_hash(self, filename):
        manifest = self.output / release.MANIFEST
        info = json.loads(manifest.read_bytes())
        changed = self.output / filename
        info["files"][filename] = hashlib.sha256(changed.read_bytes()).hexdigest()
        info["sizes"][filename] = changed.stat().st_size
        manifest.write_text(json.dumps(info))

    def test_podman_v1_alias_is_discarded_without_following(self):
        stream, output = io.BytesIO(), io.BytesIO()
        layer = "b" * 64 + ".tar"
        with tarfile.open(fileobj=stream, mode="w") as archive:
            _add(archive, layer, b"data")
            link = tarfile.TarInfo("a" * 64 + "/layer.tar")
            link.type = tarfile.SYMTYPE
            link.linkname = "../" + layer
            archive.addfile(link)
        stream.seek(0)
        release._clean_archive(stream, output)
        output.seek(0)
        with tarfile.open(fileobj=output) as archive:
            self.assertEqual(archive.getnames(), [layer])

    def test_round_trip_with_clean_archive_and_exact_tag(self):
        self.output.mkdir()
        info = self.pack()
        self.assertEqual(info["format"], 1)
        self.assertEqual(info["image_id"], self.engine.image_id)
        self.assertEqual(info["architecture"], "amd64")
        self.assertEqual(info["git_sha"], "c" * 40)
        self.assertIn(
            ["podman", "image", "save", "--format", "docker-archive", self.engine.image_id],
            self.engine.calls,
        )
        self.engine.available.clear()
        result = release.load_release(self.output, self.loaded, engine="podman")
        self.assertEqual(result, info)
        self.assertEqual(
            {str(path.relative_to(self.loaded)) for path in self.loaded.rglob("*") if path.is_file()},
            release.BOOTSTRAP_REQUIRED | release.BACKUP_UNITS | {
                "ops/portable/another.py", "ops/portable/entrypoint.sh", "ops/portable/jobs.cron",
            },
        )
        self.assertEqual((self.loaded / "deploy.sh").stat().st_mode & 0o777, 0o755)
        self.assertEqual(self.engine.tags, {
            "ball:tested": self.engine.image_id,
            "localhost/unrelated:keep": "b" * 64,
            "localhost/bola-portable:r1": self.engine.image_id,
        })
        second = self.loaded.with_name("retry")
        self.engine.calls.clear()
        release.load_release(self.output, second, engine="podman")
        self.assertTrue(second.is_dir())
        self.assertEqual([command[1:3] for command in self.engine.calls], [["image", "inspect"]])

    def test_corruption_is_rejected_before_engine(self):
        self.pack(engine="docker")
        self.assertIn(["docker", "image", "save", self.engine.image_id], self.engine.calls)
        with (self.output / release.IMAGE).open("ab") as image:
            image.write(b"corruption")
        self.engine.calls.clear()
        with self.assertRaisesRegex(ValueError, "checksum"):
            release.load_release(self.output, self.loaded)
        self.assertFalse(self.loaded.exists())
        self.assertEqual(self.engine.calls, [])

    def test_bootstrap_traversal_is_rejected_with_updated_checksum(self):
        self.pack()
        with tarfile.open(self.output / release.BOOTSTRAP, "w:gz") as archive:
            _add(archive, "../overwrite.sh", b"file from outside bootstrap")
        self._refresh_hash(release.BOOTSTRAP)
        self.engine.calls.clear()
        with self.assertRaisesRegex(ValueError, "anggota arsip"):
            release.load_release(self.output, self.loaded)
        self.assertFalse(self.loaded.exists())
        self.assertEqual(self.engine.calls, [])

    def test_tags_in_image_are_rejected_with_updated_checksum(self):
        self.pack()
        image = self.output / release.IMAGE
        with gzip.open(image, "wb") as target:
            with self.engine.archive(tags=["localhost/unrelated:keep"]) as content:
                target.write(content.read())
        self._refresh_hash(release.IMAGE)
        self.engine.calls.clear()
        with self.assertRaisesRegex(ValueError, "metadata tag"):
            release.load_release(self.output, self.loaded)
        self.assertEqual(self.engine.calls, [])

    def test_refuses_mismatched_tag_and_existing_destination(self):
        self.pack()
        tag = release.tag_for("r1")
        self.engine.tags[tag] = "b" * 64
        self.engine.calls.clear()
        with self.assertRaisesRegex(ValueError, "image berbeda"):
            release.load_release(self.output, self.loaded)
        self.assertEqual(self.engine.tags[tag], "b" * 64)
        self.assertFalse(self.loaded.exists())
        self.assertEqual([command[1:3] for command in self.engine.calls], [["image", "inspect"]])
        self.loaded.mkdir()
        with self.assertRaises(FileExistsError):
            release.load_release(self.output, self.loaded)

    def test_release_id_and_output_guards(self):
        for invalid in ("", "../r1", "ABC", "-r1", "a" * 64):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                release.tag_for(invalid)
        self.output.mkdir()
        note = self.output / "keep"
        note.write_text("keep me")
        with self.assertRaises(FileExistsError):
            self.pack()
        self.assertEqual(note.read_text(), "keep me")
        self.assertEqual(self.engine.calls, [])

    def test_seed_uses_stopped_container_and_approved_json(self):
        self.engine.tags[release.tag_for("r1")] = self.engine.image_id
        self.engine.seed_files["historical/README.md"] = "historical input description"
        artifact = b'{"weights":[1]}'
        digest = hashlib.sha256(artifact).hexdigest()
        release.seed_data(self.seeded, release="r1", engine="podman")
        self.assertEqual(
            [command[1] for command in self.engine.calls], ["image", "create", "cp", "container"],
        )
        self.assertFalse((self.seeded / "historical").exists())
        self.assertEqual((self.seeded / f"model-artifacts/ratings-{digest}.json").read_bytes(), artifact)
        with self.assertRaises(FileExistsError):
            release.seed_data(self.seeded, release="r1", engine="podman")

    def test_seed_rejects_databases_and_secrets_and_cleans_up_container(self):
        self.engine.tags[release.tag_for("r1")] = self.engine.image_id
        for unexpected in ("old.sqlite", ".env.local", "historical/private.txt"):
            with self.subTest(unexpected=unexpected):
                self.engine.seed_files[unexpected] = "private"
                with self.assertRaisesRegex(ValueError, "tidak diizinkan|file lain"):
                    release.seed_data(self.seeded, release="r1")
                self.assertFalse(self.seeded.exists())
                self.assertEqual(self.engine.calls[-1][1:3], ["container", "rm"])
                self.engine.seed_files.pop(unexpected)


    def test_seed_rejects_missing_or_corrupt_active_artifact(self):
        self.engine.tags[release.tag_for("r1")] = self.engine.image_id
        artifact = next(name for name in self.engine.seed_files if name.startswith("model-artifacts/"))
        self.engine.seed_files.pop(artifact)
        with self.assertRaisesRegex(ValueError, "Artefak rating untuk model aktif"):
            release.seed_data(self.seeded, release="r1")
        self.engine.seed_files[artifact] = '{"weights":[2]}'
        with self.assertRaisesRegex(ValueError, "Checksum artefak"):
            release.seed_data(self.seeded, release="r1")
        self.assertFalse(self.seeded.exists())


if __name__ == "__main__":
    unittest.main()
