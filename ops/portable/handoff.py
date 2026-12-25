"""Pergantian VPS dengan satu penulis yang dikonfirmasi oleh pemilik."""
import fcntl
import json
import os
import platform
import shutil
import time
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

import release
import snapshot
from runtime import Runtime, settings
from store import digest, head, identifier, now

WIB = timezone(timedelta(hours=7))


def write_json(path, value):
    with NamedTemporaryFile("w", dir=path.parent, delete=False) as temp:
        json.dump(value, temp, indent=2, sort_keys=True)
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def locked(path, *, timeout=0):
    with path.open("a") as handle:
        until = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= until:
                    raise RuntimeError(f"Proses lain masih memegang {path.name}") from None
                time.sleep(1)
        yield


def generation():
    return datetime.now(UTC).strftime("%Y%m%dt%H%M%Sz-") + uuid.uuid4().hex[:12]


def summary(record):
    start = datetime.fromisoformat(record["frozen_at"])
    hours = (datetime.now(UTC) - start).total_seconds() / 3600
    return {"generation": record["id"], "release": record["release"], "host": record["host"],
            "frozen_wib": start.astimezone(WIB).isoformat(), "verified_at": record["verified_at"],
            "age_hours": round(hours, 2), "protection": "expired" if hours > 24 else "verified",
            "transfer_bytes": sum(v["bytes"] for v in record["files"].values())}


def due(live, frozen_at, current):
    frozen = datetime.fromisoformat(frozen_at)
    morning = current.astimezone(WIB).replace(hour=3, minute=30, second=0, microsecond=0)
    if current - frozen >= timedelta(hours=12) or frozen < morning <= current:
        return True
    marker = live / "state/backup.request"
    if not marker.exists():
        return False
    return (current - frozen >= timedelta(minutes=20)
            or json.loads(marker.read_bytes()).get("job") == "fix4")


def check_tip(store, state):
    tip = head(store.history())
    if tip != state["generation"]:
        raise ValueError(f"Generasi lokal bukan ujung riwayat ({tip}). Rekonsiliasi dahulu.")
    return tip


def check_platform(info):
    if platform.machine() not in ("x86_64", "amd64") or info["architecture"] != "amd64":
        raise ValueError("Rilis Supercronic ini memerlukan Linux amd64")


class Handoff:
    def __init__(self, home, store, engine):
        self.home = home
        self.live = home / "live"
        self.file = home / "instance.json"
        self.store = store
        self.engine = engine
        self.state = json.loads(self.file.read_bytes()) if self.file.exists() else {}
        self.queue = home / "pending.json"

    def save(self, **updates):
        self.state.update(updates)
        write_json(self.file, self.state)

    def runtime(self):
        if not self.state:
            raise ValueError("Belum ada data lokal")
        return Runtime(self.home, self.state, self.engine)

    def require_empty(self):
        if self.state or self.queue.exists() or self.live.exists() or (self.home / "bundle").exists():
            raise ValueError("Direktori sudah berisi data. Gunakan BOLA_HOME baru untuk restore.")

    def restore(self, key):
        self.require_empty()
        host = "host-" + uuid.uuid4().hex[:12]
        with TemporaryDirectory(dir=self.home, prefix=".restore-") as tmp:
            work = Path(tmp)
            record = self.store.download("snapshots", key, work / "snapshot")
            self.store.download("releases", record["release"], work / "release")
            info = json.loads((work / "release/release.json").read_bytes())
            check_platform(info)
            info = release.load_release(work / "release", work / "bundle", engine=self.engine)
            m = snapshot.restore_snapshot(work / "snapshot", work / "live")
            for folder in ("state", "tasks"):
                (work / "live" / folder).mkdir(exist_ok=True)
            write_json(self.home / "restored.json", m)
            (work / "bundle").rename(self.home / "bundle")
            (work / "live").rename(self.live)
            self.save(host=host, phase="restored", generation=key, release=m["release"],
                      image_id=info.get("engine_image_id", info["image_id"]), config_id=info["image_id"],
                      git_sha=info["git_sha"], receipt=record,
                      frozen_at=m["frozen_at"], stopped_at=m["frozen_at"] if m.get("final") else None)
        return {**summary(record), "phase": "restored", "counts": m["counts"],
                "model": m["model"], "source_off_confirmed": False}

    def freeze(self, source, intent, release_id, host, parent):
        if self.queue.exists():
            raise ValueError("Masih ada transfer tertunda. Jalankan migrate.sh retry.")
        identifier(release_id)
        key = generation()
        base = self.home / "outbox" / key
        frozen_at = snapshot.capture_state(source, base / "copy")
        pending = dict(generation=key, release=release_id, host=host, parent=parent,
                       frozen_at=frozen_at, intent=intent)
        write_json(self.queue, pending)
        if intent != "import":
            (source / "state/backup.request").unlink(missing_ok=True)

    def first(self, source, release_id):
        self.require_empty()
        if self.store.history():
            raise ValueError("Riwayat remote sudah ada, pilih restore")
        self.store.record("releases", release_id)
        self.freeze(source, "import", release_id, "import-" + uuid.uuid4().hex[:12], None)
        return self.flush()

    def flush(self):
        if not self.queue.exists():
            raise ValueError("Tidak ada transfer tertunda")
        pending = json.loads(self.queue.read_bytes())
        intent = pending.pop("intent")
        key = identifier(pending["generation"])
        base = self.home / "outbox" / key
        payload = base / "payload"
        if not payload.exists():
            snapshot.package_snapshot(base / "copy", payload, **pending)
        m = json.loads((payload / "manifest.json").read_bytes())
        if any(m[k] != v for k, v in pending.items()):
            raise ValueError("Antrean lokal tidak cocok dengan manifest")
        m["final"] = intent in ("prepare", "import")
        write_json(payload / "manifest.json", m)
        if head(self.store.history()) not in (pending["parent"], key):
            raise ValueError("Ada penulis lain di remote, antrean dipertahankan")
        self.store.record("releases", m["release"])
        record = self.store.upload("snapshots", key, payload)
        if head(self.store.history()) != key:
            raise ValueError("Cabang baru terdeteksi, mesin lama belum aman dihapus")
        if intent != "import":
            phase = "retired" if intent == "prepare" else self.state["phase"]
            self.save(generation=key, frozen_at=m["frozen_at"], receipt=record, phase=phase)
        write_json(self.home / "last-transfer.json", record)
        self.queue.unlink()
        # Hanya hapus salinan sementara yang sudah dibaca ulang dan diverifikasi.
        shutil.rmtree(base)
        return {**summary(record), "counts": m["counts"], "final": m["final"],
                "roundtrip_bytes": 2 * sum(i["bytes"] for i in record["files"].values())}

    def backup(self, *, final=False, if_due=False):
        if if_due and self.state.get("phase") != "active":
            return {"skipped": "host_inactive"}
        if self.queue.exists():
            if if_due:
                return self.flush()
            raise ValueError("Selesaikan migrate.sh retry dahulu")
        s = self.state
        if s.get("phase") not in (("active", "paused") if final else ("active",)):
            raise ValueError("Hanya penulis aktif dapat memulai backup rutin")
        if if_due and not due(self.live, s["frozen_at"], datetime.now(UTC)):
            return {"skipped": "not_due"}
        runtime = self.runtime()
        if not final and not {"scheduler", "web"}.issubset(runtime.services()):
            raise ValueError("Layanan berhenti. Gunakan activate untuk melanjutkan.")
        # Jangan tunggu koneksi Drive sebelum menyelamatkan salinan lokal.
        with locked(self.live / "state/jobs.lock", timeout=900):
            self.save(phase="paused")
            started = time.monotonic()
            runtime.stop()
            try:
                self.freeze(self.live, "prepare" if final else "backup",
                            s["release"], s["host"], s["generation"])
            finally:
                if not final:
                    runtime.start(check_https=False)
                    self.save(phase="active")
            pause = time.monotonic() - started
        return {**self.flush(), "pause_seconds": round(pause, 2)}

    def rehearse(self):
        if self.state.get("phase") != "restored":
            raise ValueError("Latihan memerlukan hasil restore yang belum diaktifkan")
        result = self.runtime().rehearse()
        self.save(rehearsed_at=now())
        return {"internal_pages": "ok", "network": "none", "recovery": result}

    def activate(self, domain, stopped_at):
        s = self.state
        if s.get("phase") not in ("restored", "active", "paused") or self.queue.exists():
            raise ValueError("Status lokal tidak siap atau transfer masih tertunda")
        config = settings(self.home)
        if os.getuid() == 0 or not config["private_env"] or config["missing"]:
            raise ValueError("Gunakan operator non-root dan lengkapi .env.local privat, lihat plan")
        check_tip(self.store, s)
        runtime = self.runtime()
        if runtime.services():
            raise ValueError("Masih ada container aktif di host ini")
        runtime.verify_image()
        runtime.compose("config", "--quiet")
        with locked(self.live / "state/jobs.lock", timeout=10):
            if s["phase"] == "restored":
                expected = json.loads((self.home / "restored.json").read_bytes())
                for name, record in expected["files"].items():
                    if digest(self.live / name) != record:
                        raise ValueError(f"Isi lokal {name} berbeda sejak restore")
                if any(p.stat().st_size for suffix in ("-wal", "-journal")
                       for p in (self.live / "storage").glob("*.db" + suffix)):
                    raise ValueError("Ada transaksi lokal sejak restore")
            # Salinan pra-startup tidak pernah dipulihkan otomatis ke data hidup.
            before = self.home / "pre-start" / generation()
            snapshot.capture_state(self.live, before)
            profile = snapshot.inspect_state(before)
            if s["phase"] == "restored":
                if any(profile[k] != expected[k] for k in ("counts", "schemas", "model", "registries", "jobs")):
                    raise ValueError("Hasil restore sudah berubah, perlu rekonsiliasi")
            check_tip(self.store, s)
            # Saat boot ulang di mesin yang sama, jurnal dan DB hidup tetap otoritatif.
            stop = stopped_at or s.get("stopped_at")
            if s.get("activated_at"):
                stop = s["frozen_at"]
            self.save(phase="paused", domain=domain or s.get("domain"))
            try:
                result = runtime.recover(stop)
                after = snapshot.inspect_state(self.live)
                for name in ("picks", "packages", "decisions", "tickets"):
                    if after["counts"][name] < profile["counts"][name]:
                        raise ValueError(f"Jumlah {name} berkurang saat pemulihan")
                check_tip(self.store, s)
                runtime.start()
                self.save(phase="active", activated_at=now(), recovery=result, stopped_at=None)
            except BaseException:
                runtime.stop()
                raise
        return {"phase": "active", "recovery": result, "counts": after["counts"], "domain": s["domain"]}

    def rollback(self):
        phase = self.state.get("phase")
        if phase == "restored":
            self.save(phase="cancelled")
            return {"phase": "cancelled", "local_files_preserved": True}
        if phase not in ("active", "paused"):
            raise ValueError("Host ini tidak memegang hak tulis")
        # Setelah startup, anggap sudah ada transaksi. Selamatkan versi terakhir.
        return self.backup(final=True)
