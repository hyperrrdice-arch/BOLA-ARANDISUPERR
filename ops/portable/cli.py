"""Antarmuka operator. Semua perubahan lokal diserialkan per BOLA_HOME."""
import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

import release
from handoff import Handoff, check_platform, locked, summary
from snapshot import DB_TABLES
from runtime import port_available, run, settings
from store import Store, head, identifier, now

ROOT = Path(__file__).resolve().parents[2]


def options(group, args):
    cli = argparse.ArgumentParser(prog=f"{group}.sh")
    commands = cli.add_subparsers(dest="action", required=True)
    if group == "deploy":
        for name in ("plan", "status", "rehearse", "rollback"):
            commands.add_parser(name)
        publish = commands.add_parser("publish")
        publish.add_argument("--image", required=True)
        publish.add_argument("--release", required=True)
        restore = commands.add_parser("restore")
        restore.add_argument("--snapshot", required=True)
        start = commands.add_parser("activate")
        start.add_argument("--domain")
        start.add_argument("--previous-host-stopped-at", metavar="UTC")
        start.add_argument("--confirm-source-off", action="store_true", required=True)
    else:
        seed = commands.add_parser("seed")
        seed.add_argument("--source", required=True, type=Path)
        seed.add_argument("--snapshot", required=True)
        first = commands.add_parser("import")
        first.add_argument("--source", required=True, type=Path)
        first.add_argument("--release", required=True)
        first.add_argument("--confirm-source-off", action="store_true", required=True)
        for name in ("retry", "prepare"):
            commands.add_parser(name)
        commands.add_parser("backup").add_argument("--if-due", action="store_true")
    return cli.parse_args(args)


def home_dir(create):
    home = Path(os.getenv("BOLA_HOME", ""))
    if (not home.is_absolute() or home == Path("/") or home.is_symlink()
            or home.resolve().is_relative_to(ROOT) or ":" in str(home)):
        raise ValueError("Atur BOLA_HOME ke direktori privat absolut di luar repo")
    if create:
        home.mkdir(mode=0o700, parents=True, exist_ok=True)
    if home.exists() and (home.stat().st_uid != os.getuid() or home.stat().st_mode & 0o077):
        raise ValueError("Direktori BOLA_HOME harus milik operator dengan mode 0700")
    return home


def probe(command):
    try:
        return run(command, timeout=10).splitlines()[0]
    except (OSError, RuntimeError, subprocess.TimeoutExpired, IndexError):
        return None


def status(app):
    s = app.state
    result = {"phase": s.get("phase", "empty"), "host": s.get("host"),
              "pending": app.queue.exists(), "clock_utc": now(), "engine": app.engine}
    if not s:
        return result
    result.update(backup=summary(s["receipt"]), domain=s.get("domain"), git_sha=s["git_sha"],
                  image_id=s["image_id"], recovery=s.get("recovery"))
    try:
        services = app.runtime().services()
        result["running"] = services
        result["web"] = ("web" in services and app.runtime().compose(
            "exec", "-T", "web", "curl", "-fsS", "http://127.0.0.1:3101/healthz", timeout=10) == "ok")
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        result["web"] = "unknown"
    result["data_present"] = all((app.live / "storage" / name).is_file() for name in DB_TABLES)
    journal = app.live / "state/jobs.json"
    if journal.exists():
        jobs = json.loads(journal.read_bytes())
        entries = [v for v in jobs["slots"].values() if v["attempts"]]
        result["job_statuses"] = Counter(v["attempts"][-1]["status"] for v in entries)
        result["latest_jobs"] = {v["job"]: [v["slot_wib"], v["attempts"][-1]["status"],
                                             v["attempts"][-1]["reason"]]
                                 for v in sorted(entries, key=lambda v: v["slot_wib"])}
        result["possible_loss"] = jobs["history_gaps"]
    return result


def plan(app):
    result = status(app)
    home = next(p for p in (app.home, *app.home.parents) if p.exists())
    compose = [os.environ["BOLA_COMPOSE"]] if os.getenv("BOLA_COMPOSE") else [app.engine, "compose"]
    result.update(architecture=platform.machine(), cpus=os.cpu_count(),
                  ram_bytes=os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"),
                  free_bytes=shutil.disk_usage(home).free, settings=settings(app.home),
                  available_ports={port: port_available(port) for port in [80, 443]},
                  engine_version=probe([app.engine, "version", "--format", "{{.Server.Version}}"]),
                  compose_version=probe([*compose, "version"]), rclone=probe(["rclone", "version"]),
                  clock_synchronized=probe(["timedatectl", "show", "-p", "NTPSynchronized", "--value"]),
                  source_off="perlu konfirmasi pemilik sebelum aktivasi")
    history = app.store.history()
    key = head(history)
    result["tip"] = key
    result["snapshots"] = sorted((summary(v) for v in history.values()), key=lambda r: r["frozen_wib"], reverse=True)
    result["remote_snapshot_bytes"] = sum(item["transfer_bytes"] for item in result["snapshots"])
    if key:
        item = history[key]
        image = app.store.record("releases", item["release"])
        result["restore_budget_bytes"] = (3 * item["unpacked_bytes"] + summary(item)["transfer_bytes"]
                                          + 5 * image["files"]["image.tar.gz"]["bytes"])
        result["action"] = "restore --snapshot " + key if not app.state else (
            "pertahankan data lokal" if app.state["generation"] == key else "tahan, periksa konflik generasi")
    return result


def publish(app, args):
    name = identifier(args.release)
    output = app.home / "releases" / name
    if output.exists():
        info = release.verify_release(output)
        if not release.matches_image(app.engine, release.inspect_image(app.engine, args.image), info["image_id"]):
            raise ValueError("Gunakan ID rilis baru untuk image berbeda")
    else:
        info = release.create_release(ROOT, output, release=name, image=args.image, engine=app.engine)
    check_platform(info)
    receipt = app.store.upload("releases", name, output)
    return {"release": name, "image_id": info["image_id"], "git_sha": info["git_sha"],
            "verified_at": receipt["verified_at"], "bootstrap_sha256": info["files"]["bootstrap.tar.gz"]}


def main(args):
    os.umask(0o077)
    action = args.action
    home = home_dir(action not in ("plan", "status"))
    engine = os.getenv("BOLA_ENGINE", "docker")
    if engine not in ("docker", "podman"):
        raise ValueError("BOLA_ENGINE harus docker atau podman")
    store = Store(os.getenv("BOLA_REMOTE", "")) if action not in ("status", "rehearse") else None
    if action in ("plan", "status"):
        return (plan if action == "plan" else status)(Handoff(home, store, engine))
    with locked(home / "operator.lock"):
        app = Handoff(home, store, engine)
        if action == "publish":
            return publish(app, args)
        if action == "seed":
            key = identifier(args.snapshot)
            if app.queue.exists() or (app.state and (
                app.state["phase"] != "restored" or app.state["generation"] != key
            )):
                raise ValueError("Seed memerlukan host kosong atau restore generasi awal tanpa antrean")
            return summary(store.seed(args.source.resolve(), key))
        if action == "import":
            return app.first(args.source.resolve(), identifier(args.release))
        if action == "restore":
            return app.restore(identifier(args.snapshot))
        if action == "activate":
            if args.domain is not None and not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,63}", args.domain):
                raise ValueError("Gunakan nama domain lengkap tanpa skema atau port")
            return app.activate(args.domain, args.previous_host_stopped_at)
        if action == "rehearse":
            return app.rehearse()
        if action == "backup":
            return app.backup(if_due=args.if_due)
        if action == "prepare":
            return app.backup(final=True)
        if action == "retry":
            return app.flush()
        if action == "rollback":
            return app.rollback()
        raise ValueError("Perintah tidak dikenal")


if __name__ == "__main__":
    try:
        print(json.dumps(main(options(sys.argv[1], sys.argv[2:])), indent=2, ensure_ascii=False))
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        print(f"Gagal. {error}", file=sys.stderr)
        sys.exit(1)
