/**
 * Consumer penanda goal-settlement.request di dalam container scheduler.
 * Dijalankan di bawah flock -n /app/state/jobs.lock oleh Supercronic.
 * Tidak melakukan request API; hanya memanggil resolve-pick-outcomes.ts lokal.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const MARKER_NAME = "goal-settlement.request";
const FAILED_NAME = "goal-settlement.failed";
const BACKUP_NAME = "backup.request";
const MAX_ATTEMPTS = 5;

function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  const data = JSON.stringify(payload) + "\n";
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  const dirFd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

function readMarker(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      parsed.source !== "goal" ||
      typeof parsed.request_id !== "string" ||
      !parsed.request_id.trim()
    ) {
      return { ok: false, reason: "invalid_schema" };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, reason: "unreadable_or_bad_json" };
  }
}

export function consumeSettlement({
  stateDir = process.env.BOLA_STATE_DIR?.trim() || "/app/state",
  maxAttempts = MAX_ATTEMPTS,
  runResolver = defaultRunResolver,
} = {}) {
  const markerPath = path.join(stateDir, MARKER_NAME);
  const failedPath = path.join(stateDir, FAILED_NAME);
  const backupPath = path.join(stateDir, BACKUP_NAME);
  const loaded = readMarker(markerPath);

  if (loaded.missing) {
    return { exitCode: 0, status: "no_marker" };
  }

  if (!loaded.ok) {
    fs.renameSync(markerPath, failedPath);
    return { exitCode: 1, status: "quarantined", reason: loaded.reason };
  }

  const marker = loaded.data;
  const nowUtc = new Date().toISOString();
  const prevAttempts = Number.isInteger(marker.attempts) && marker.attempts >= 0 ? marker.attempts : 0;

  let outcome;
  try {
    outcome = runResolver();
  } catch (err) {
    outcome = { exitCode: 1, signal: null, error: err instanceof Error ? err.message : String(err) };
  }

  const ok = outcome && outcome.exitCode === 0 && !outcome.signal;
  if (ok) {
    if (!fs.existsSync(backupPath)) {
      writeJsonAtomic(backupPath, {
        requested_utc: nowUtc,
        job: "goal_settlement",
        request_id: marker.request_id,
        status: "settled",
      });
    }
    // Hapus hanya bila request_id belum diganti oleh penulisan baru.
    const latest = readMarker(markerPath);
    if (latest.ok && latest.data.request_id === marker.request_id) {
      fs.unlinkSync(markerPath);
    }
    return {
      exitCode: 0,
      status: "settled",
      request_id: marker.request_id,
      matches_added: Number(marker.matches_added) || 0,
    };
  }

  const attempts = prevAttempts + 1;
  const updated = {
    ...marker,
    attempts,
    last_attempt_utc: nowUtc,
    last_error: outcome?.signal
      ? `signal:${outcome.signal}`
      : outcome?.error || `exit:${outcome?.exitCode ?? 1}`,
  };

  if (attempts >= maxAttempts) {
    writeJsonAtomic(failedPath, updated);
    const latest = readMarker(markerPath);
    if (latest.ok && latest.data.request_id === marker.request_id) {
      fs.unlinkSync(markerPath);
    }
    return {
      exitCode: 1,
      status: "exhausted",
      request_id: marker.request_id,
      attempts,
      last_error: updated.last_error,
    };
  }

  writeJsonAtomic(markerPath, updated);
  return {
    exitCode: 1,
    status: "retry_pending",
    request_id: marker.request_id,
    attempts,
    last_error: updated.last_error,
  };
}

function defaultRunResolver() {
  const res = spawnSync("./node_modules/.bin/tsx", ["scripts/resolve-pick-outcomes.ts"], {
    stdio: "inherit",
    timeout: 600_000,
    env: process.env,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    signal: res.signal ?? null,
    error: res.error ? res.error.message : null,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const result = consumeSettlement();
  console.log(`[goal-settlement] ${JSON.stringify(result)}`);
  process.exitCode = result.exitCode;
}
