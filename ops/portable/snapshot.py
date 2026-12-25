"""SQLite and application data snapshots for the portable VPS workflow."""

from __future__ import annotations

import hashlib
import json
import math
import re
import shutil
import sqlite3
import tarfile
import zlib
from contextlib import closing
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory

ARCHIVE_NAME = "snapshot.tar.gz"
MANIFEST_NAME = "manifest.json"
DB_TABLES = {
    "analysis_snapshots.db": {"meta", "packages"},
    "football_master.db": {"matches"},
    "market_snapshots.db": {"market_snapshots"},
    "ml1_prospective.db": {"evaluations", "gradings", "predictions", "runs"},
    "picks.db": {"picks", "pick_outcomes", "fix4_tickets", "fix4_daily_decisions"},
    "predictions.db": {"sm_predictions", "sm_predictability", "sm_value_bets"},
    "thestats_dataset.db": {"matches", "teams", "team_match_logs"},
    "upcoming_fixtures.db": {"upcoming_fixtures"},
}
REGISTRIES = {
    "data/team-canonical.json": ("teams",),
    "data/league-canonical.json": ("leagues",),
    "data/fixture-links.json": ("links", "groups"),
    "data/link-team-aliases.json": ("groups",),
}
ACTIVE_MODEL = "data/model-manifest.json"
JOURNAL = "state/jobs.json"
REQUIRED_FILES = {f"storage/{name}" for name in DB_TABLES} | {
    "data/team-canonical.json",
    "data/league-canonical.json",
    "data/fixture-links.json",
    ACTIVE_MODEL,
}
OPTIONAL_FILES = {
    "data/1xbet_leagues.json",
    "data/apifootball-league-map.json",
    "data/calibrated_ratings.json",
    "data/link-team-aliases.json",
    "data/logo-assets.json",
    "data/model-manifest.candidate.json",
    JOURNAL,
}
ARTIFACT = re.compile(r"data/model-artifacts/ratings-([0-9a-f]{64})\.json")
SHA256 = re.compile(r"[0-9a-f]{64}")
RATINGS_HASH = re.compile(r"sha256:([0-9a-f]{16})")
BUFFER_SIZE = 1024 * 1024


class SnapshotError(ValueError):
    """The application state or snapshot does not meet the restore contract."""


def _regular_file(path: Path) -> bool:
    return not path.is_symlink() and path.is_file()


def _directory(path: Path) -> bool:
    return not path.is_symlink() and path.is_dir()


def _allowed_file(name: str) -> bool:
    return name in REQUIRED_FILES or name in OPTIONAL_FILES or ARTIFACT.fullmatch(name) is not None


def _state_files(source: Path) -> list[str]:
    for directory in (source, source / "storage", source / "data", source / "data/model-artifacts"):
        if not _directory(directory):
            raise SnapshotError(f"Direktori snapshot hilang atau bukan direktori reguler: {directory}")

    missing = sorted(name for name in REQUIRED_FILES if not _regular_file(source / name))
    extra = sorted(
        f"storage/{path.name}" for path in (source / "storage").glob("*.db")
        if f"storage/{path.name}" not in REQUIRED_FILES
    )
    if missing or extra:
        raise SnapshotError(f"Set snapshot tidak cocok (hilang: {missing}, DB tambahan: {extra})")

    paths = set(REQUIRED_FILES)
    for name in OPTIONAL_FILES:
        path = source / name
        if _directory(path.parent) and _regular_file(path):
            paths.add(name)
    for path in (source / "data/model-artifacts").iterdir():
        name = f"data/model-artifacts/{path.name}"
        if ARTIFACT.fullmatch(name) and _regular_file(path):
            paths.add(name)
    return sorted(paths)


def _read_json(path: Path):
    def invalid_constant(value: str):
        raise ValueError(value)

    try:
        return json.loads(path.read_text(encoding="utf-8"), parse_constant=invalid_constant)
    except (UnicodeError, ValueError) as error:
        raise SnapshotError(f"JSON tidak valid: {path.name}") from error


def _write_json(path: Path, value: dict) -> None:
    path.touch(mode=0o600, exist_ok=False)
    path.write_text(json.dumps(value, ensure_ascii=True, sort_keys=True, indent=2) + "\n", encoding="utf-8")


def _file_record(path: Path) -> dict:
    with path.open("rb") as file:
        return {"bytes": path.stat().st_size, "sha256": hashlib.file_digest(file, "sha256").hexdigest()}


def _sqlite_uri(path: Path) -> str:
    # immutable=1 is appropriate for frozen standalone files and avoids
    # creation of SQLite sidecars when inspecting a database in WAL mode.
    has_pending_journal = False
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = path.with_name(path.name + suffix)
        if sidecar.is_symlink() or (sidecar.exists() and not sidecar.is_file()):
            raise SnapshotError(f"Sidecar SQLite bukan berkas reguler: {sidecar.name}")
        if suffix != "-shm" and sidecar.exists() and sidecar.stat().st_size:
            has_pending_journal = True
    mode = "mode=ro" if has_pending_journal else "mode=ro&immutable=1"
    return f"{path.resolve().as_uri()}?{mode}"


def _copy_database(source: Path, destination: Path) -> None:
    destination.touch(mode=0o600, exist_ok=False)
    try:
        with closing(sqlite3.connect(_sqlite_uri(source), uri=True)) as live:
            with closing(sqlite3.connect(destination)) as copy:
                live.backup(copy)
                if copy.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                    raise SnapshotError(f"Snapshot SQLite perlu journal terpisah: {source.name}")
    except sqlite3.Error as error:
        raise SnapshotError(f"Gagal menyalin SQLite {source.name}: {error}") from error


def _check_destination(path: Path, *, allow_empty: bool = False) -> None:
    if path.is_symlink() or (path.exists() and not (
        allow_empty and path.is_dir() and not any(path.iterdir())
    )):
        raise SnapshotError(f"Tujuan sudah terisi atau bukan direktori: {path}")


def capture_state(source: Path, destination: Path) -> str:
    """Copy frozen application state. The caller holds the lock and stops all writers."""
    _check_destination(destination)
    files = _state_files(source)
    destination.parent.mkdir(parents=True, exist_ok=True)
    frozen_at = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    with TemporaryDirectory(prefix=".capture-", dir=destination.parent) as temporary:
        staged = Path(temporary)
        for name in files:
            target = staged / name
            target.parent.mkdir(parents=True, exist_ok=True)
            origin = source / name
            if name.startswith("storage/"):
                _copy_database(origin, target)
            else:
                target.touch(mode=0o600, exist_ok=False)
                shutil.copyfile(origin, target)
        _check_destination(destination)
        staged.rename(destination)
    return frozen_at


def _database_profile(source: Path) -> tuple[dict, dict]:
    schemas = {}
    for filename, required in DB_TABLES.items():
        try:
            with closing(sqlite3.connect(_sqlite_uri(source / "storage" / filename), uri=True)) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise SnapshotError(f"integrity_check gagal: {filename}")
                if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
                    raise SnapshotError(f"foreign_key_check gagal: {filename}")
                tables = [
                    row[0] for row in db.execute("""
                        SELECT name FROM sqlite_schema
                        WHERE type='table' AND substr(name, 1, 7) != 'sqlite_'
                        ORDER BY name
                    """)
                ]
                missing = sorted(required.difference(tables))
                if missing:
                    raise SnapshotError(f"Tabel wajib hilang di {filename}: {missing}")
                schemas[filename] = {
                    "user_version": db.execute("PRAGMA user_version").fetchone()[0],
                    "tables": tables,
                }
        except sqlite3.Error as error:
            raise SnapshotError(f"Validasi SQLite gagal di {filename}: {error}") from error

    try:
        with closing(sqlite3.connect(":memory:", uri=True)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("ATTACH DATABASE ? AS ledger", (_sqlite_uri(source / "storage/picks.db"),))
            db.execute("ATTACH DATABASE ? AS analysis", (_sqlite_uri(source / "storage/analysis_snapshots.db"),))
            db.execute("PRAGMA query_only=ON")
            db.row_factory = sqlite3.Row
            counts = dict(db.execute("""
                SELECT count(*) AS picks,
                       count(published_prob) AS with_probability,
                       max(published_at_utc) AS latest_publication,
                       (SELECT count(*) FROM ledger.pick_outcomes) AS outcomes,
                       (SELECT count(*) FROM ledger.fix4_tickets) AS tickets,
                       (SELECT count(*) FROM ledger.fix4_daily_decisions) AS decisions,
                       (SELECT max(date_wib) FROM ledger.fix4_daily_decisions) AS latest_decision,
                       (SELECT count(*) FROM analysis.packages) AS packages,
                       (SELECT value FROM analysis.meta
                        WHERE key = 'free_refresh_last_success_utc') AS last_refresh
                FROM ledger.picks
            """).fetchone())
            counts.update(dict(db.execute("""
                SELECT count(*) AS refs,
                       count(*) - count(a.id) AS missing
                FROM ledger.picks p
                LEFT JOIN analysis.packages a ON a.id = p.package_id AND a.match_id = p.match_id
                WHERE p.package_id IS NOT NULL
            """).fetchone()))
    except sqlite3.Error as error:
        raise SnapshotError(f"Skema relasi pilihan dan paket tidak cocok: {error}") from error
    if counts["missing"]:
        raise SnapshotError(f"{counts['missing']} pilihan tanpa pasangan package_id dan match_id")
    return counts, schemas


def _canonical_json(value) -> str:
    """Match canonicalStringify in lib/quant/model-manifest.ts."""
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", errors="surrogatepass"))
        return "{" + ",".join(_canonical_json(key) + ":" + _canonical_json(value[key]) for key in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(_canonical_json, value)) + "]"
    if isinstance(value, str):
        quoted = json.dumps(value, ensure_ascii=False)
        return re.sub(r"[\ud800-\udfff]", lambda match: f"\\u{ord(match[0]):04x}", quoted)
    if value is None or isinstance(value, bool):
        return json.dumps(value)

    # JSON.stringify emits the shortest decimal for the parsed double. It
    # uses decimal notation between 1e-6 inclusive and 1e21 exclusive.
    number = float(value)
    if not math.isfinite(number):
        raise SnapshotError("Angka di manifest model bukan angka terhingga")
    if not number:
        return "0"
    sign_bit, digit_tuple, exponent = Decimal(repr(number)).as_tuple()
    sign = "-" if sign_bit else ""
    digits = "".join(map(str, digit_tuple)).rstrip("0")
    position = len(digit_tuple) + exponent
    if 0 < position <= 21:
        if len(digits) <= position:
            return sign + digits.ljust(position, "0")
        return sign + digits[:position] + "." + digits[position:]
    if -5 <= position <= 0:
        return sign + "0." + "0" * -position + digits
    decimal = "." + digits[1:] if len(digits) > 1 else ""
    return f"{sign}{digits[0]}{decimal}e{position - 1:+d}"


def _model_profile(source: Path, files: dict[str, dict]) -> dict:
    manifest = _read_json(source / ACTIVE_MODEL)
    if not isinstance(manifest, dict) or manifest.get("manifestVersion") != 1:
        raise SnapshotError("Versi manifest model aktif tidak didukung")
    for section, fields in {
        "": ("modelVersion", "generatedAt", "generatedBy", "ratingsHash", "contentHash"),
        "engine": ("ratingsVersion", "implementation"),
        "config": ("kappa", "kfit", "halfLifeDays", "rhoMode", "blend"),
        "config.blend": ("kind", "kappaScale"),
        "training": ("totalMatches", "leagueCount", "teamCount", "window", "perLeague"),
        "training.window": ("start", "end", "basis"),
        "calibration": ("calibrated", "partial", "uncalibrated", "unknown"),
    }.items():
        item = manifest
        for key in section.split(".") if section else ():
            item = item.get(key) if isinstance(item, dict) else None
        if not isinstance(item, dict) or any(item.get(key) is None for key in fields):
            raise SnapshotError(f"Field wajib manifest model aktif hilang: {section or 'root'}")
    if not isinstance(manifest["modelVersion"], str) or not manifest["modelVersion"]:
        raise SnapshotError("Identitas model aktif tidak valid")
    fields = {key: value for key, value in manifest.items() if key not in {"contentHash", "generatedAt"}}
    try:
        content_hash = hashlib.sha256(_canonical_json(fields).encode("utf-8")).hexdigest()
    except OverflowError as error:
        raise SnapshotError("Angka di manifest model di luar rentang") from error
    if manifest["contentHash"] != f"sha256:{content_hash}":
        raise SnapshotError("contentHash manifest model aktif tidak cocok")
    ratings_hash = manifest["ratingsHash"]
    prefix = RATINGS_HASH.fullmatch(ratings_hash) if isinstance(ratings_hash, str) else None
    if prefix is None:
        raise SnapshotError("ratingsHash manifest model aktif tidak valid")

    active = []
    for name, record in files.items():
        artifact = ARTIFACT.fullmatch(name)
        if artifact is not None:
            if artifact[1] != record["sha256"]:
                raise SnapshotError(f"Hash penuh artefak model tidak cocok: {name}")
            if artifact[1].startswith(prefix[1]):
                active.append(name)
    if len(active) != 1:
        raise SnapshotError("Manifest model aktif harus merujuk tepat satu artefak rating")
    ratings = _read_json(source / active[0])
    if not isinstance(ratings, dict) or not isinstance(ratings.get("leagues"), dict):
        raise SnapshotError("Format artefak rating model aktif tidak valid")
    return {
        "version": manifest["modelVersion"],
        "content_hash": manifest["contentHash"],
        "ratings_hash": ratings_hash,
        "artifact": active[0],
        "full_hash": "sha256:" + files[active[0]]["sha256"],
    }


def _profile(source: Path, files: dict[str, dict]) -> dict:
    counts, schemas = _database_profile(source)
    registries = {}
    for name, keys in REGISTRIES.items():
        if name in files:
            registry = _read_json(source / name)
            if not isinstance(registry, dict) or not any(isinstance(registry.get(key), list) for key in keys):
                raise SnapshotError(f"Format registry tidak valid: {name}")
            registries[name] = files[name]["sha256"]
    jobs = None
    if JOURNAL in files:
        jobs = _read_json(source / JOURNAL)
        if not isinstance(jobs, dict):
            raise SnapshotError("Format state/jobs.json harus berupa objek JSON")
    return {
        "counts": counts,
        "schemas": schemas,
        "registries": registries,
        "model": _model_profile(source, files),
        "jobs": jobs,
        "files": files,
    }


def inspect_state(source: Path) -> dict:
    """Validate a frozen state and return the data recorded for comparison."""
    files = {name: _file_record(source / name) for name in _state_files(source)}
    return _profile(source, files)


def package_snapshot(
    captured: Path,
    output: Path,
    *,
    generation: str,
    parent: str | None,
    release: str,
    host: str,
    frozen_at: str,
) -> dict:
    """Package the private copy produced by capture_state, outside the writer pause."""
    _check_destination(output, allow_empty=True)
    manifest = {
        "format": 1,
        "generation": generation,
        "parent": parent,
        "release": release,
        "host": host,
        "frozen_at": frozen_at,
    }
    _validate_metadata(manifest)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".package-", dir=output.parent) as temporary:
        staged = Path(temporary)
        for filename in DB_TABLES:
            path = captured / "storage" / filename
            for suffix in ("-wal", "-journal", "-shm"):
                sidecar = path.with_name(path.name + suffix)
                if sidecar.exists() or sidecar.is_symlink():
                    raise SnapshotError(f"Salinan SQLite masih memiliki sidecar: {sidecar.name}")
        state = inspect_state(captured)
        manifest.update(
            state,
            unpacked_bytes=sum(record["bytes"] for record in state["files"].values()),
        )
        _validate_inventory(manifest)
        archive_path = staged / ARCHIVE_NAME
        archive_path.touch(mode=0o600, exist_ok=False)
        with tarfile.open(archive_path, "w:gz", format=tarfile.USTAR_FORMAT, compresslevel=3) as archive:
            for name in state["files"]:
                archive.add(captured / name, arcname=name, recursive=False)
        archive = _file_record(archive_path)
        manifest.update(archive_sha256=archive["sha256"], archive_bytes=archive["bytes"])
        _write_json(staged / MANIFEST_NAME, manifest)
        _check_destination(output, allow_empty=True)
        staged.rename(output)
    return manifest


def create_snapshot(
    source: Path, output: Path, *, generation: str, parent: str | None, release: str, host: str
) -> dict:
    """Capture and package while all writers remain paused."""
    _check_destination(output, allow_empty=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".snapshot-", dir=output.parent) as temporary:
        captured = Path(temporary) / "state"
        frozen_at = capture_state(source, captured)
        return package_snapshot(
            captured, output, generation=generation, parent=parent, release=release,
            host=host, frozen_at=frozen_at,
        )


def _validate_metadata(manifest: dict) -> None:
    if type(manifest.get("format")) is not int or manifest["format"] != 1:
        raise SnapshotError("Format snapshot tidak didukung")
    for key in ("generation", "release", "host"):
        if not isinstance(manifest.get(key), str) or not manifest[key].strip():
            raise SnapshotError(f"Metadata snapshot tidak valid: {key}")
    if "parent" not in manifest or (manifest["parent"] is not None and (
        not isinstance(manifest["parent"], str) or not manifest["parent"].strip()
    )):
        raise SnapshotError("Metadata snapshot tidak valid: parent")
    frozen_at = manifest.get("frozen_at")
    try:
        if not isinstance(frozen_at, str) or not frozen_at.endswith("Z") or "T" not in frozen_at:
            raise ValueError
        datetime.fromisoformat(frozen_at)
    except ValueError as error:
        raise SnapshotError("Waktu pembekuan snapshot perlu tanggal dan waktu UTC") from error


def _validate_inventory(manifest: dict) -> dict[str, dict]:
    records = manifest.get("files")
    if not isinstance(records, dict) or not REQUIRED_FILES.issubset(records):
        raise SnapshotError("Inventaris snapshot tidak memuat seluruh berkas wajib")
    for name, record in records.items():
        if not _allowed_file(name) or not isinstance(record, dict) or record.keys() != {"bytes", "sha256"}:
            raise SnapshotError(f"Entri inventaris snapshot tidak valid: {name!r}")
        if type(record["bytes"]) is not int or record["bytes"] <= 0 or (
            not isinstance(record["sha256"], str) or not SHA256.fullmatch(record["sha256"])
        ):
            raise SnapshotError(f"Ukuran atau checksum inventaris tidak valid: {name}")
    total = manifest.get("unpacked_bytes")
    if type(total) is not int or total != sum(record["bytes"] for record in records.values()):
        raise SnapshotError("Ukuran total inventaris snapshot tidak cocok")
    return records


def _extract_snapshot(archive: tarfile.TarFile, staged: Path, records: dict[str, dict]) -> None:
    seen = set()
    for member in archive:
        name = member.name
        record = records.get(name)
        if record is None or name in seen or member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.issparse():
            raise SnapshotError(f"Anggota arsip tidak valid atau duplikat: {name!r}")
        if member.size != record["bytes"]:
            raise SnapshotError(f"Ukuran anggota arsip tidak cocok: {name}")

        seen.add(name)
        target = staged / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.touch(mode=0o600, exist_ok=False)
        digest = hashlib.sha256()
        with archive.extractfile(member) as source, target.open("wb") as destination:
            while chunk := source.read(BUFFER_SIZE):
                digest.update(chunk)
                destination.write(chunk)
        if digest.hexdigest() != record["sha256"]:
            raise SnapshotError(f"Checksum anggota arsip tidak cocok: {name}")
    if seen != records.keys():
        raise SnapshotError(f"Berkas hilang dalam arsip: {sorted(records.keys() - seen)}")


def restore_snapshot(source: Path, destination: Path) -> dict:
    """Verify and restore to a new private directory while holding the caller's lock."""
    _check_destination(destination)
    manifest_path, archive_path = source / MANIFEST_NAME, source / ARCHIVE_NAME
    if not _directory(source) or not _regular_file(manifest_path) or not _regular_file(archive_path):
        raise SnapshotError("Snapshot harus memuat manifest.json dan snapshot.tar.gz reguler")
    manifest = _read_json(manifest_path)
    if not isinstance(manifest, dict):
        raise SnapshotError("Manifest snapshot harus berupa objek JSON")
    _validate_metadata(manifest)
    records = _validate_inventory(manifest)
    with archive_path.open("rb") as archive_file:
        if type(manifest.get("archive_bytes")) is not int or archive_path.stat().st_size != manifest["archive_bytes"]:
            raise SnapshotError("Ukuran arsip snapshot tidak cocok")
        if hashlib.file_digest(archive_file, "sha256").hexdigest() != manifest.get("archive_sha256"):
            raise SnapshotError("Checksum arsip snapshot tidak cocok")
        archive_file.seek(0)
        destination.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix=".restore-", dir=destination.parent) as temporary:
            staged = Path(temporary)
            try:
                with tarfile.open(fileobj=archive_file, mode="r|gz") as archive:
                    _extract_snapshot(archive, staged, records)
            except (tarfile.TarError, EOFError, zlib.error) as error:
                raise SnapshotError("Arsip snapshot rusak") from error
            state = _profile(staged, records)
            for key, expected in state.items():
                if key not in manifest or manifest[key] != expected:
                    raise SnapshotError(f"Verifikasi manifest snapshot gagal: {key}")
            _check_destination(destination)
            staged.rename(destination)
    return manifest
