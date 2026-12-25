"""Pembuatan dan pemuatan paket rilis tanpa checkout Git di VPS tujuan."""

from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile


RELEASE_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,62}")
DIGEST = re.compile(r"[0-9a-f]{64}")
IMAGE = "image.tar.gz"
BOOTSTRAP = "bootstrap.tar.gz"
MANIFEST = "release.json"
ARCHIVE_FILES = {IMAGE, BOOTSTRAP}
BOOTSTRAP_ROOT = {"deploy.sh", "migrate.sh", "Caddyfile"}
BACKUP_UNITS = {"ops/systemd/bola-backup.service", "ops/systemd/bola-backup.timer"}
BOOTSTRAP_SUFFIXES = {".py", ".yml", ".sh", ".cron"}
BOOTSTRAP_REQUIRED = BOOTSTRAP_ROOT | {
    "ops/portable/" + file for file in (
        "compose.yml", "jobs.cron", "cli.py", "handoff.py", "runtime.py", "store.py", "snapshot.py", "release.py"
    )
}
MAX_METADATA = 4 * 1024 * 1024
MAX_BOOTSTRAP = 16 * 1024 * 1024
IMAGE_TAG_METADATA = {"repositories", "index.json", "oci-layout"}
SEED_JSON = {
    "team-canonical.json", "league-canonical.json", "fixture-links.json",
    "calibrated_ratings.json", "model-manifest.json", "model-manifest.candidate.json",
    "1xbet_leagues.json", "apifootball-league-map.json", "link-team-aliases.json",
    "logo-assets.json",
}
SEED_REQUIRED = {
    "team-canonical.json": "teams",
    "league-canonical.json": "leagues",
    "fixture-links.json": "links",
    "model-manifest.json": "modelVersion",
}
RATINGS_ARTIFACT = re.compile(r"ratings-([0-9a-f]{64})\.json")


def tag_for(release: str) -> str:
    if not isinstance(release, str) or RELEASE_ID.fullmatch(release) is None:
        raise ValueError("ID rilis harus memakai 1–63 karakter a-z, 0-9, titik, _ atau -.")
    return f"localhost/bola-portable:{release}"


def _image_id(value: str) -> str:
    if isinstance(value, str) and DIGEST.fullmatch(value.removeprefix("sha256:")):
        return f"sha256:{value.removeprefix('sha256:')}"
    raise ValueError("ID image SHA-256 tidak valid.")


def _engine(engine: str) -> str:
    if engine not in {"docker", "podman"}:
        raise ValueError("Engine yang didukung adalah docker dan podman.")
    return engine


def _hash(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _require_absent(path: Path) -> None:
    if path.exists() or path.is_symlink():
        raise FileExistsError(f"Tujuan sudah ada: {path}")


def _require_empty(path: Path) -> None:
    if path.is_symlink() or (path.exists() and (not path.is_dir() or any(path.iterdir()))):
        raise FileExistsError(f"Folder keluaran harus kosong: {path}")


@contextmanager
def _locked_directory(path: Path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


@contextmanager
def _staged_directory(destination: Path, *, allow_empty: bool = False):
    check = _require_empty if allow_empty else _require_absent
    check(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".bola-portable-", dir=destination.parent) as work:
        stage = Path(work) / "stage"
        stage.mkdir()
        yield stage
        with _locked_directory(destination.parent):
            check(destination)
            stage.rename(destination)


def inspect_image(engine: str, reference: str, *, missing_ok: bool = False) -> dict | None:
    result = subprocess.run(
        [engine, "image", "inspect", reference], capture_output=True, text=True,
    )
    if result.returncode:
        error = result.stderr.casefold()
        if missing_ok and any(
            message in error for message in ("no such image", "image not known", "no such object")
        ):
            return None
        result.check_returncode()
    records = json.loads(result.stdout)
    if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
        raise ValueError(f"Engine tidak mengembalikan satu image untuk {reference}.")
    details = records[0]
    details["Id"] = _image_id(details.get("Id") or details.get("ID"))
    return details


def _member_name(name: str) -> str:
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name or not path.parts:
        raise ValueError(f"Nama anggota arsip tidak valid: {name!r}")
    return path.as_posix()


def _read_archive_file(archive: tarfile.TarFile, member: tarfile.TarInfo, maximum: int) -> bytes:
    if not member.isfile() or member.size > maximum:
        raise ValueError(f"Metadata arsip tidak valid: {member.name}")
    with archive.extractfile(member) as content:
        return content.read()


def _docker_manifest(payload: bytes) -> dict:
    manifest = json.loads(payload)
    if not isinstance(manifest, list) or len(manifest) != 1 or not isinstance(manifest[0], dict):
        raise ValueError("Arsip harus berisi tepat satu image.")
    item = manifest[0]
    config = item.get("Config")
    layers = item.get("Layers")
    if not isinstance(config, str) or not isinstance(layers, list) or not all(
        isinstance(layer, str) for layer in layers
    ):
        raise ValueError("Manifest arsip image tidak valid.")
    return {"Config": _member_name(config), "RepoTags": item.get("RepoTags"),
            "Layers": [_member_name(layer) for layer in layers]}


def _clean_archive(source, target) -> str | None:
    """Pertahankan format docker-archive dan hapus semua nama image dari ekspor."""
    config = None
    with tarfile.open(fileobj=source, mode="r|*") as incoming, tarfile.open(
        fileobj=target, mode="w|",
    ) as outgoing:
        for member in incoming:
            if member.isdir() and member.name in {".", "./"}:
                continue
            name = _member_name(member.name)
            if name in IMAGE_TAG_METADATA:
                continue
            # Podman juga menulis alias v1. Manifest Docker menunjuk file .tar
            # reguler. Abaikan alias tanpa mengikuti tautan, lalu periksa semua layer.
            if (member.issym() and re.fullmatch(r"[0-9a-f]{64}/layer\.tar", name)
                    and re.fullmatch(r"\.\./[0-9a-f]{64}\.tar", member.linkname)):
                continue
            entry = tarfile.TarInfo(name)
            if member.isdir():
                entry.type = tarfile.DIRTYPE
                entry.mode = 0o755
                outgoing.addfile(entry)
                continue
            if not member.isfile():
                raise ValueError(f"Tipe anggota arsip image tidak didukung: {name}")
            if name == "manifest.json":
                manifest = _docker_manifest(_read_archive_file(incoming, member, MAX_METADATA))
                config = manifest["Config"]
                manifest["RepoTags"] = None
                payload = json.dumps([manifest]).encode()
                entry.size = len(payload)
                outgoing.addfile(entry, io.BytesIO(payload))
            else:
                entry.size = member.size
                with incoming.extractfile(member) as content:
                    outgoing.addfile(entry, content)
    return config


@contextmanager
def _saved_image(engine: str, image_id: str):
    command = [engine, "image", "save"]
    if engine == "podman":
        command.extend(["--format", "docker-archive"])
    command.append(image_id)
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        try:
            yield process.stdout
            with open(os.devnull, "wb") as discard:
                shutil.copyfileobj(process.stdout, discard)
        except BaseException:
            process.kill()
            raise
        returncode = process.wait()
        if returncode:
            raise subprocess.CalledProcessError(returncode, command)


def _descriptor_id(engine: str, details: dict) -> str | None:
    descriptor = details.get("Descriptor") or {}
    if engine == "docker" and descriptor.get("digest") == details["Id"]:
        return details["Id"].removeprefix("sha256:")
    return None


def matches_image(engine: str, details: dict, expected: str) -> bool:
    """Docker dengan containerd dapat memberi ID manifest, bukan ID konfigurasi."""
    if details["Id"] == expected:
        return True
    digest = _descriptor_id(engine, details)
    if digest is None:
        return False
    # Pakai ID yang tetap selama ekspor. Baca hanya manifest, tanpa menyimpan layer.
    payload = None
    with _saved_image(engine, details["Id"]) as stream, tarfile.open(
        fileobj=stream, mode="r|", bufsize=256 * 1024,
    ) as archive:
        for member in archive:
            if member.name == f"blobs/sha256/{digest}":
                if payload is not None:
                    raise ValueError("Manifest image lokal ganda.")
                payload = _read_archive_file(archive, member, MAX_METADATA)
    if payload is None or hashlib.sha256(payload).hexdigest() != digest:
        return False
    manifest = json.loads(payload)
    return manifest.get("schemaVersion") == 2 and manifest.get("config", {}).get("digest") == expected


def _export_image(engine: str, details: dict, target: Path) -> str:
    with gzip.open(target, "wb", compresslevel=1) as compressed, _saved_image(engine, details["Id"]) as stream:
        config = _clean_archive(stream, compressed)
    if _descriptor_id(engine, details) and config and config.startswith("blobs/sha256/"):
        # _check_image_archive memverifikasi isi blob terhadap digest dari manifest.
        return _image_id(config.removeprefix("blobs/sha256/"))
    return details["Id"]


def _check_image_archive(path: Path, image_id: str, architecture: str) -> None:
    digest = image_id.removeprefix("sha256:")
    config_paths = {f"{digest}.json", f"blobs/sha256/{digest}"}
    files = set()
    configs = {}
    manifest = None
    with tarfile.open(path, mode="r|gz") as archive:
        for member in archive:
            name = _member_name(member.name)
            if name in IMAGE_TAG_METADATA:
                raise ValueError(f"Arsip image mengandung metadata tag: {name}")
            if member.isdir():
                continue
            if not member.isfile() or name in files:
                raise ValueError(f"Anggota arsip image tidak valid atau ganda: {name}")
            files.add(name)
            if name == "manifest.json":
                manifest = _docker_manifest(_read_archive_file(archive, member, MAX_METADATA))
            if name in config_paths:
                configs[name] = _read_archive_file(archive, member, MAX_METADATA)
    if manifest is None or manifest["RepoTags"] not in (None, []):
        raise ValueError("Arsip harus berisi satu image tanpa tag.")
    config = configs.get(manifest["Config"])
    if config is None or hashlib.sha256(config).hexdigest() != digest:
        raise ValueError("ID konfigurasi image dalam arsip berbeda dari release.json.")
    if not set(manifest["Layers"]) <= files:
        raise ValueError("Arsip image kehilangan layer.")
    details = json.loads(config)
    if not isinstance(details, dict) or details.get("os") != "linux" or details.get(
        "architecture",
    ) != architecture:
        raise ValueError("Platform image dalam arsip berbeda dari metadata rilis.")


def _approved_bootstrap(name: str) -> bool:
    path = PurePosixPath(name)
    return name in BOOTSTRAP_ROOT or name in BACKUP_UNITS or (
        path.parent == PurePosixPath("ops/portable")
        and path.suffix in BOOTSTRAP_SUFFIXES
        and not path.name.startswith(".")
    )


def _write_bootstrap(repo: Path, destination: Path) -> None:
    scripts = repo / "ops/portable"
    if scripts.is_symlink() or (repo / "ops").is_symlink() or (repo / "ops/systemd").is_symlink():
        raise ValueError("Folder skrip bootstrap harus berupa direktori biasa.")
    names = BOOTSTRAP_ROOT | BACKUP_UNITS | {
        f"ops/portable/{path.name}" for path in scripts.iterdir()
        if _approved_bootstrap(f"ops/portable/{path.name}")
    }
    if not BOOTSTRAP_REQUIRED <= names:
        raise ValueError("Skrip atau konfigurasi bootstrap wajib belum lengkap.")
    with tarfile.open(destination, "w:gz") as archive:
        for name in sorted(names):
            source = repo / name
            if source.is_symlink() or not source.is_file():
                raise ValueError(f"Bootstrap hanya menerima file biasa: {name}")
            archive.add(source, arcname=name, recursive=False)


def _read_bootstrap(path: Path, destination: Path | None = None) -> None:
    seen = set()
    expanded_size = 0
    with tarfile.open(path, "r:gz") as archive:
        for member in archive:
            name = _member_name(member.name)
            if not _approved_bootstrap(name) or name in seen or not member.isfile():
                raise ValueError(f"Anggota bootstrap tidak diizinkan atau ganda: {name}")
            seen.add(name)
            expanded_size += member.size
            if expanded_size > MAX_BOOTSTRAP:
                raise ValueError("Ukuran bootstrap melebihi batas.")
            if destination is not None:
                output = destination / name
                output.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, output.open("xb") as target:
                    shutil.copyfileobj(source, target)
                if output.suffix == ".sh":
                    output.chmod(0o755)
    if not BOOTSTRAP_REQUIRED <= seen:
        raise ValueError("Skrip atau konfigurasi bootstrap wajib belum lengkap.")


def _git_sha(repo: Path) -> str | None:
    try:
        result = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "--verify", "HEAD"],
            capture_output=True, text=True,
        )
    except FileNotFoundError:
        return None
    return result.stdout.strip() if result.returncode == 0 else None


def create_release(
    repo: Path, output: Path, *, release: str, image: str, engine: str = "docker",
) -> dict:
    tag_for(release)
    engine = _engine(engine)
    with _staged_directory(output, allow_empty=True) as stage:
        details = inspect_image(engine, image)
        architecture = details.get("Architecture")
        if details.get("Os") != "linux" or not isinstance(architecture, str) or not architecture:
            raise ValueError("Rilis memerlukan image Linux dengan arsitektur yang diketahui.")
        _write_bootstrap(repo, stage / BOOTSTRAP)
        _read_bootstrap(stage / BOOTSTRAP)
        image_id = _export_image(engine, details, stage / IMAGE)
        _check_image_archive(stage / IMAGE, image_id, architecture)
        info = {
            "format": 1, "release": release, "image_id": image_id, "architecture": architecture,
            "git_sha": _git_sha(repo),
            "files": {name: _hash(stage / name) for name in sorted(ARCHIVE_FILES)},
            "sizes": {name: (stage / name).stat().st_size for name in sorted(ARCHIVE_FILES)},
        }
        (stage / MANIFEST).write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    return info


def verify_release(source: Path) -> dict:
    manifest = source / MANIFEST
    if manifest.is_symlink() or not manifest.is_file() or manifest.stat().st_size > MAX_METADATA:
        raise ValueError("File release.json tidak valid.")
    info = json.loads(manifest.read_bytes())
    if not isinstance(info, dict) or type(info.get("format")) is not int or info["format"] != 1:
        raise ValueError("Format release.json tidak didukung.")
    tag_for(info.get("release"))
    image_id = _image_id(info.get("image_id"))
    architecture = info.get("architecture")
    if not isinstance(architecture, str) or not architecture:
        raise ValueError("Arsitektur release.json tidak valid.")
    files = info.get("files")
    sizes = info.get("sizes")
    if not isinstance(files, dict) or set(files) != ARCHIVE_FILES or not isinstance(
        sizes, dict,
    ) or set(sizes) != ARCHIVE_FILES:
        raise ValueError("Daftar file release.json tidak valid.")
    for name in sorted(ARCHIVE_FILES):
        path = source / name
        checksum = files[name]
        size = sizes[name]
        if not isinstance(checksum, str) or DIGEST.fullmatch(checksum) is None:
            raise ValueError(f"Checksum release.json tidak valid: {name}")
        if (
            type(size) is not int or size <= 0 or path.is_symlink() or not path.is_file()
            or path.stat().st_size != size or _hash(path) != checksum
        ):
            raise ValueError(f"Ukuran atau checksum rilis tidak cocok: {name}")
    _read_bootstrap(source / BOOTSTRAP)
    _check_image_archive(source / IMAGE, image_id, architecture)
    info["image_id"] = image_id
    return info


def _matching_tag(engine: str, tag: str, expected: str) -> str | None:
    current = inspect_image(engine, tag, missing_ok=True)
    if current is None:
        return None
    if not matches_image(engine, current, expected):
        raise ValueError(f"Tag rilis sudah menunjuk ke image berbeda: {tag}")
    return current["Id"]


def load_release(source: Path, destination: Path, *, engine: str = "docker") -> dict:
    engine = _engine(engine)
    _require_absent(destination)
    info = verify_release(source)
    tag = tag_for(info["release"])
    expected = info["image_id"]
    with _staged_directory(destination) as stage:
        _read_bootstrap(source / BOOTSTRAP, stage)
        # Serialisasi operasi tag dari proses portable dengan UID yang sama.
        lock = Path(tempfile.gettempdir()) / f"bola-portable-{os.getuid()}"
        lock.mkdir(mode=0o700, exist_ok=True)
        state = lock.lstat()
        if state.st_uid != os.getuid() or not stat.S_ISDIR(state.st_mode) or state.st_mode & 0o077:
            raise ValueError("Direktori kunci image portable tidak aman.")
        with _locked_directory(lock):
            local_id = _matching_tag(engine, tag, expected)
            if local_id is None:
                loaded = subprocess.run(
                    [engine, "image", "load", "--input", str(source / IMAGE)],
                    check=True, capture_output=True, text=True,
                )
                match = re.fullmatch(r"Loaded image ID: (sha256:[a-f0-9]{64})", loaded.stdout.strip())
                reference = match.group(1) if engine == "docker" and match else expected
                details = inspect_image(engine, reference)
                if details["Id"] != reference or not matches_image(engine, details, expected):
                    raise ValueError("Engine memuat image berbeda dari release.json.")
                local_id = details["Id"]
                if not _matching_tag(engine, tag, local_id):
                    subprocess.run([engine, "image", "tag", local_id, tag], check=True)
                    if inspect_image(engine, tag)["Id"] != local_id:
                        raise ValueError(f"Engine gagal menerapkan tag rilis: {tag}")
            if local_id != expected:
                info["engine_image_id"] = local_id
    return info


def _seed_files(copy: Path, destination: Path) -> None:
    if copy.is_symlink() or not copy.is_dir():
        raise ValueError("Image tidak memuat direktori /app/data.")
    names = {path.name for path in copy.iterdir()}
    if not SEED_REQUIRED.keys() <= names:
        raise ValueError("Image tidak memuat registry atau manifest data yang diperlukan.")
    for path in sorted(copy.iterdir()):
        if path.is_symlink():
            raise ValueError(f"Symlink tidak diizinkan di data image: {path.name}")
        if path.name == "historical" and path.is_dir():
            # README historis di image bukan input runtime.
            if {entry.name for entry in path.iterdir()} - {"README.md"} or any(
                entry.is_symlink() or not entry.is_file() for entry in path.iterdir()
            ):
                raise ValueError("Folder data/historical mengandung file lain.")
            continue
        if path.name == "model-artifacts" and path.is_dir():
            (destination / path.name).mkdir()
            for artifact in sorted(path.iterdir()):
                match = RATINGS_ARTIFACT.fullmatch(artifact.name)
                if artifact.is_symlink() or not artifact.is_file() or match is None:
                    raise ValueError(f"Artefak model tidak diizinkan: {artifact.name}")
                _copy_seed_json(artifact, destination / path.name, expected_hash=match[1])
            continue
        if path.name not in SEED_JSON or not path.is_file():
            raise ValueError(f"File data image tidak diizinkan: {path.name}")
        _copy_seed_json(path, destination, required_key=SEED_REQUIRED.get(path.name))

    active = json.loads((destination / "model-manifest.json").read_bytes())
    ratings_hash = active.get("ratingsHash")
    if not isinstance(ratings_hash, str) or not re.fullmatch(r"sha256:[0-9a-f]{16}", ratings_hash):
        raise ValueError("Manifest aktif kehilangan hash artefak rating yang valid.")
    prefix = ratings_hash.removeprefix("sha256:")
    if not any((destination / "model-artifacts").glob(f"ratings-{prefix}*.json")):
        raise ValueError("Artefak rating untuk model aktif tidak tersedia di image.")


def _invalid_json_constant(value: str) -> None:
    raise ValueError(f"Konstanta JSON data image tidak valid: {value}")


def _copy_seed_json(
    path: Path, destination: Path, *, required_key: str | None = None,
    expected_hash: str | None = None,
) -> None:
    raw = path.read_bytes()
    value = json.loads(raw.decode("utf-8"), parse_constant=_invalid_json_constant)
    if not isinstance(value, (dict, list)):
        raise ValueError(f"Format JSON data image tidak valid: {path.name}")
    if required_key is not None:
        expected_type = str if required_key == "modelVersion" else list
        if not isinstance(value, dict) or not isinstance(value.get(required_key), expected_type):
            raise ValueError(f"JSON data image kehilangan {required_key}: {path.name}")
    if expected_hash is not None and hashlib.sha256(raw).hexdigest() != expected_hash:
        raise ValueError(f"Checksum artefak data image tidak cocok: {path.name}")
    (destination / path.name).write_bytes(raw)


def seed_data(destination: Path, *, release: str, engine: str = "docker") -> None:
    engine = _engine(engine)
    tag = tag_for(release)
    with _staged_directory(destination) as stage:
        image_id = inspect_image(engine, tag)["Id"]
        result = subprocess.run(
            [engine, "create", "--pull=never", image_id], capture_output=True, check=True, text=True,
        )
        container = result.stdout.strip()
        if DIGEST.fullmatch(container) is None:
            raise ValueError("ID kontainer seed dari engine tidak valid.")
        try:
            copy = stage.parent / "data"
            subprocess.run([engine, "cp", f"{container}:/app/data", str(copy)], check=True)
            _seed_files(copy, stage)
        finally:
            subprocess.run([engine, "container", "rm", "--volumes", container], check=True)
