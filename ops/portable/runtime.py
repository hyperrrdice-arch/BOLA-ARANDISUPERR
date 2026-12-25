"""Operasi runtime pada satu host Linux. Tidak ada socket Docker dalam image."""
import json
import os
import shutil
import socket
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import release

PROBE = r"""
set -eu
body=$(mktemp)
for path in healthz pertandingan pilihan bukti; do
  code=$(curl --max-time 40 --retry 12 --retry-delay 1 --retry-connrefused -fsS -o "$body" -w '%{http_code}' "http://127.0.0.1:3101/$path")
  test "$code" = 200
  case "$path" in
    healthz) test "$(cat "$body")" = ok && continue || exit 1 ;;
    pertandingan) title='Jadwal pertandingan' ;;
    pilihan) title='Pilihan pra-laga' ;;
    bukti) title='Rekam hasil' ;;
  esac
  # Next menyertakan CSS fallback dalam payload halaman sehat. Periksa
  # tag yang benar-benar dirender dan judul spesifik untuk tiap halaman.
  grep -Fq "<title>$title | Bola</title>" "$body"
  if grep -Eq '<html[^>]*id="__next_error__"|<h1[^>]*class="next-error-h1"|<template[^>]*data-dgst="[0-9]+' "$body"; then exit 1; fi
done
rm -f "$body"
"""
OFFLINE = r"""
set -eu
/usr/local/bin/supercronic -test /app/ops/portable/jobs.cron
./node_modules/.bin/tsx scripts/recover-jobs.ts startup --offline --snapshot-at "$1"
node server.js >/tmp/bola-standalone.log 2>&1 &
web=$!
trap 'kill "$web" 2>/dev/null || true' EXIT
""" + PROBE
REQUIRED = ("NINE_ROUTER_BASE_URL", "NINE_ROUTER_API_KEY", "STATS_API_KEY", "RAPIDAPI_1XBET_KEY")
OPTIONAL = ("FOOTBALL_DATA_API_TOKEN", "APIFOOTBALL_API_KEY")


def settings(home):
    path = home / ".env.local"
    names = set()
    private = path.is_file() and not path.is_symlink() and not path.stat().st_mode & 0o077
    if private:
        lines = path.read_text().splitlines()
        # Pilihan eksplisit tanpa kredensial. File kosong atau campuran tetap
        # mengikuti pemeriksaan konfigurasi provider di bawah.
        if lines == ["BOLA_FEED_PROFILE=free"]:
            return {"private_env": True, "profile": "free", "missing": [],
                    "unconfigured": sorted(REQUIRED + OPTIONAL)}
        for line in lines:
            name, sep, value = line.partition("=")
            if sep and not value.strip().startswith("your_") and value.strip() not in ("", "''", '""', "dummy-build-only"):
                names.add(name)
    return {"private_env": private, "missing": sorted(set(REQUIRED) - names),
            "unconfigured": sorted(set(OPTIONAL) - names)}


def port_available(port):
    try:
        with socket.socket() as sock:
            sock.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False


def run(args, *, timeout=120, env=None):
    # Hindari menampilkan isi env, raw log provider dan stdout dari container.
    proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)
    if proc.returncode:
        raise RuntimeError(f"Perintah {Path(args[0]).name} {args[1]} gagal (kode {proc.returncode})")
    return proc.stdout.strip()


def recovery(output):
    lines = [line.removeprefix("RECOVERY_STATUS ") for line in output.splitlines()
             if line.startswith("RECOVERY_STATUS ")]
    if len(lines) != 1:
        raise ValueError("Laporan startup tidak tersedia")
    return json.loads(lines[0])


class Runtime:
    def __init__(self, home, state, engine):
        self.home = home
        self.state = state
        self.engine = engine
        self.tag = release.tag_for(state["release"])
        self.project = "bola-" + state["host"]

    def verify_image(self):
        if release.inspect_image(self.engine, self.tag)["Id"] != self.state["image_id"]:
            raise ValueError("ID image berubah, aktivasi diblokir")

    def compose(self, *args, timeout=180):
        cmd = [os.environ["BOLA_COMPOSE"]] if os.getenv("BOLA_COMPOSE") else [self.engine, "compose"]
        env = dict(os.environ, BOLA_IMAGE=self.tag, BOLA_HOME=str(self.home), BOLA_UID=str(os.getuid()),
                   BOLA_GID=str(os.getgid()), APP_DOMAIN=self.state.get("domain") or "localhost")
        return run([*cmd, "--env-file", "/dev/null", "-p", self.project, "-f",
                    str(self.home / "bundle/ops/portable/compose.yml"), *args], env=env, timeout=timeout)

    def services(self):
        # ps tidak memerlukan .env.local atau koneksi ke Drive.
        rows = run([self.engine, "ps", "--filter", f"label=com.docker.compose.project={self.project}",
                    "--format", '{{.Label "com.docker.compose.service"}}'])
        return sorted(rows.splitlines())

    def stop(self):
        self.compose("stop", "--timeout", "75", "scheduler", "caddy", "web", timeout=300)
        if self.services():
            raise ValueError("Masih ada container aktif, snapshot dibatalkan")

    def recover(self, stopped_at):
        cmd = ["run", "--rm", "-T", "--no-deps", "scheduler", "./node_modules/.bin/tsx",
               "scripts/recover-jobs.ts", "startup", "--snapshot-at", self.state["frozen_at"]]
        if stopped_at:
            cmd.extend(["--previous-host-stopped-at", stopped_at])
        return recovery(self.compose(*cmd, timeout=3600))

    def start(self, *, check_https=True):
        self.verify_image()
        self.compose("up", "-d", "--no-deps", "web")
        self.compose("exec", "-T", "web", "sh", "-ec", PROBE, timeout=240)
        domain = self.state.get("domain")
        if domain:
            self.compose("up", "-d", "--no-deps", "caddy")
            if check_https:
                # Periksa sertifikat mesin ini, meskipun DNS lokal masih di-cache.
                for attempt in range(30):
                    try:
                        if run(["curl", "-fsS", "--noproxy", "*", "--max-time", "5", "--resolve",
                                f"{domain}:443:127.0.0.1", f"https://{domain}/healthz"]) == "ok":
                            break
                    except RuntimeError:
                        pass
                    time.sleep(2)
                else:
                    raise ValueError("Verifikasi HTTPS gagal, scheduler belum dinyalakan")
        self.compose("up", "-d", "--no-deps", "--scale", "scheduler=1", "scheduler")
        if self.services() != sorted(["web", "scheduler"] + (["caddy"] if domain else [])):
            raise ValueError("Daftar container aktif berbeda dari yang diharapkan")

    def rehearse(self):
        self.verify_image()
        # Halaman web dapat bermigrasi atau menulis saat dibaca. Isolasi seluruh salinan.
        with TemporaryDirectory(prefix=".rehearse-", dir=self.home) as temp:
            work = Path(temp)
            args = [self.engine, "run", "--rm", "--pull=never", "--network=none",
                    "--memory=2500m", "--cpus=1.5", "-e", "BOLA_STATE_DIR=/app/state",
                    "-e", "HOME=/tmp", "-e", "HOSTNAME=127.0.0.1"]
            if self.engine == "podman":
                args.extend(["--userns=keep-id:uid=1000,gid=1000", "--user=node"])
            else:
                args += ["--user", f"{os.getuid()}:{os.getgid()}"]
            for folder in ("data", "storage", "tasks", "state"):
                target = work / folder
                shutil.copytree(self.home / "live" / folder, target)
                args.extend(["-v", f"{target}:/app/{folder}"])
            args += [self.tag, "sh", "-ec", OFFLINE, "rehearse", self.state["frozen_at"]]
            return recovery(run(args, timeout=600))
