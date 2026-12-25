"""Immutable rclone generations. Only a validated READY record commits an upload."""
import hashlib
import json
import re
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

LAYOUT = {
    "releases": ("release.json", "bootstrap.tar.gz", "image.tar.gz"),
    "snapshots": ("manifest.json", "snapshot.tar.gz"),
}
READY = "READY.json"


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,62}", value):
        raise ValueError("ID tidak valid")
    return value


def now():
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def digest(file):
    with file.open("rb") as stream:
        return {"sha256": hashlib.file_digest(stream, "sha256").hexdigest(), "bytes": file.stat().st_size}


def head(records):
    """Never guess which branch to follow using timestamps."""
    if not records:
        return None
    parents = {v["parent"] for v in records.values() if v["parent"] is not None}
    tips = set(records) - parents
    if len(tips) != 1:
        raise ValueError("Cabang cadangan bertentangan, perlu rekonsiliasi")
    tip = cursor = tips.pop()
    seen = set()
    while cursor in records:
        if cursor in seen:
            raise ValueError("Siklus pada riwayat cadangan")
        seen.add(cursor)
        cursor = records[cursor]["parent"]
    if seen != set(records):
        raise ValueError("Riwayat cadangan terputus")
    return tip


def _run(*args):
    command = ["rclone", "--retries", "2", "--low-level-retries", "3", "--timeout", "2m", *args]
    result = subprocess.run(command, capture_output=True, timeout=7200)
    if result.returncode:
        raise RuntimeError(f"rclone {args[0]} gagal (kode {result.returncode}). Periksa akses, jaringan dan kuota.")
    return result.stdout


class Store:
    def __init__(self, remote):
        remote = remote.rstrip("/")
        if not re.fullmatch(r"(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*:|:local:/)[^:\r\n]+", remote):
            raise ValueError("Atur BOLA_REMOTE ke folder privat, misalnya driveprivat:bola-runtime")
        self.remote = remote

    def _path(self, kind, key, name):
        return f"{self.remote}/{kind}/{identifier(key)}/{name}"

    def record(self, kind, key):
        path = self._path(kind, key, READY)
        item = json.loads(_run("cat", "--count", "65536", path))
        return self._validate(kind, key, item)

    def _validate(self, kind, key, item):
        if (item["format"] != 1 or item["id"] != key or item["kind"] != kind
                or set(item["files"]) != set(LAYOUT[kind])):
            raise ValueError(f"Penanda tidak sesuai untuk {key}")
        for f in item["files"].values():
            if (not re.fullmatch("[a-f0-9]{64}", f["sha256"]) or type(f["bytes"]) is not int
                    or f["bytes"] < 1):
                raise ValueError("Ukuran atau checksum penanda tidak valid")
        if kind == "snapshots":
            identifier(item["release"])
            if item["parent"] is not None:
                identifier(item["parent"])
            if not item["frozen_at"].endswith("Z") or datetime.fromisoformat(item["frozen_at"]) > datetime.now(UTC):
                raise ValueError("Periksa jam UTC dan waktu pembekuan snapshot")
        return item

    def keys(self, kind):
        listing = _run("lsf", self.remote, "-R", "--files-only", "--include", f"/{kind}/*/{READY}")
        keys = [identifier(p.split("/")[1]) for p in listing.decode().splitlines()]
        if len(keys) != len(set(keys)):
            raise ValueError("Penanda ganda di remote, periksa folder tujuan")
        return keys

    def history(self):
        keys = self.keys("snapshots")
        if not keys:
            return {}
        # Satu proses untuk membaca semua penanda, sekalipun ada ratusan generasi.
        data = _run("cat", self.remote, "--include", f"/snapshots/*/{READY}")
        records = {}
        for line in data.splitlines():
            item = json.loads(line)
            key = identifier(item["id"])
            if key in records:
                raise ValueError("Penanda snapshot ganda")
            records[key] = self._validate("snapshots", key, item)
        if records.keys() != set(keys):
            raise ValueError("Riwayat berubah ketika dibaca, ulangi pemeriksaan")
        return records

    def _get(self, kind, key, name, destination, expected):
        _run("copyto", "--immutable", self._path(kind, key, name), str(destination))
        if digest(destination) != expected:
            raise ValueError(f"Checksum unduhan tidak cocok untuk {key}/{name}")

    def download(self, kind, key, destination):
        record = self.record(kind, key)
        destination.mkdir(mode=0o700)
        for name in LAYOUT[kind]:
            self._get(kind, key, name, destination / name, record["files"][name])
        meta = json.loads((destination / LAYOUT[kind][0]).read_bytes())
        if kind == "snapshots":
            if meta["generation"] != key or any(meta[k] != record[k] for k in ("parent", "release", "frozen_at", "host")):
                raise ValueError("Identitas snapshot berbeda dari penanda")
        elif meta["release"] != key:
            raise ValueError("ID rilis berbeda dari penanda")
        return record

    def _payload(self, kind, key, source):
        if any((source / name).is_symlink() or not (source / name).is_file() for name in LAYOUT[kind]):
            raise ValueError("Paket tidak lengkap atau memuat tautan simbolis")
        files = {name: digest(source / name) for name in LAYOUT[kind]}
        meta = json.loads((source / LAYOUT[kind][0]).read_bytes())
        item = {"format": 1, "kind": kind, "id": identifier(key), "files": files}
        if kind == "snapshots":
            if meta["generation"] != key or meta["archive_sha256"] != files["snapshot.tar.gz"]["sha256"]:
                raise ValueError("Identitas atau hash snapshot salah")
            item.update({k: meta[k] for k in ("parent", "release", "host", "frozen_at", "unpacked_bytes")})
        elif meta["release"] != key or meta["files"] != {
                name: files[name]["sha256"] for name in ("image.tar.gz", "bootstrap.tar.gz")}:
            raise ValueError("Identitas atau hash rilis salah")
        return self._validate(kind, key, item)

    def seed(self, source: Path, generation: str) -> dict:
        """Terbitkan pasangan pertama dari distribusi offline tanpa mengaktifkan penulis."""
        def local(kind, key):
            folder = source / kind / identifier(key)
            marker = folder / READY
            if ((source / kind).is_symlink() or folder.is_symlink() or marker.is_symlink()
                    or not marker.is_file() or marker.stat().st_size > 65536):
                raise ValueError("Penanda paket lokal tidak valid")
            ready = self._validate(kind, key, json.loads(marker.read_bytes()))
            item = self._payload(kind, key, folder)
            if any(ready.get(k) != v for k, v in item.items()):
                raise ValueError("Paket lokal tidak cocok dengan READY.json")
            return folder, item

        snapshot, snap = local("snapshots", generation)
        if snap["parent"] is not None:
            raise ValueError("Gunakan snapshot awal tanpa induk")
        release, image = local("releases", snap["release"])
        tip = head(self.history())
        if tip not in (None, generation):
            raise ValueError("Riwayat tujuan sudah berisi snapshot berbeda")
        self._publish(release, image)
        if head(self.history()) not in (None, generation):
            raise ValueError("Riwayat tujuan berubah saat mengunggah rilis")
        receipt = self._publish(snapshot, snap)
        if head(self.history()) != generation:
            raise ValueError("Riwayat tujuan berubah setelah mengunggah snapshot")
        return receipt

    def upload(self, kind, key, source):
        return self._publish(source, self._payload(kind, key, source))

    def _publish(self, source, item):
        kind, key, files = item["kind"], item["id"], item["files"]
        exists = key in self.keys(kind)
        if exists:
            previous = self.record(kind, key)
            if any(previous.get(k) != v for k, v in item.items()):
                raise ValueError("ID sudah dipakai untuk data berbeda")
        with TemporaryDirectory(dir=source.parent, prefix=".readback-") as temp:
            for name, expected in files.items():
                if not exists:
                    _run("copyto", "--immutable", str(source / name), self._path(kind, key, name))
                check = Path(temp) / name
                self._get(kind, key, name, check, expected)
                check.unlink()
            if exists:
                return previous
            item["verified_at"] = now()
            marker = Path(temp) / READY
            marker.write_text(json.dumps(item, sort_keys=True) + "\n")
            _run("copyto", "--immutable", str(marker), self._path(kind, key, READY))
            if self.record(kind, key) != item:
                raise ValueError("Konfirmasi penanda jauh gagal")
        return item
