/**
 * Entry point VPS untuk startup dan Supercronic.
 * Wrapper memegang flock jobs.lock selama proses ini dan seluruh subprosesnya.
 */
import path from "node:path";
import { dbDir } from "../lib/db/paths";
import {
  activeSlot, appendAttempt, canonicalUtc, elapsedSlots, jobNames, latestSlot, loadJournal,
  publicationHoldUntil, recordGap, SLOT_MS, slotKey, statusFor, unknownSlot, wibDate, writeStateJson,
  type JobAttempt, type JobName, type JobOutcome, type JobSlot,
} from "../lib/ops/job-journal";
import { runJobScript } from "../lib/ops/job-result";
import { fix4Decision, lastIngest, oddsEvidence, reconcilePublications, refreshMarker } from "../lib/ops/job-evidence";
import { MARKET_MAX_AGE_MS } from "../lib/market/market-snapshot";

const DAY_MS = 86_400_000;
const now = () => new Date().toISOString();
const startupUtc = now();
const startupMs = Date.parse(startupUtc);
const stateDir = path.resolve(process.env.BOLA_STATE_DIR?.trim() ||
  (process.cwd() === "/app" ? "/app/state" : path.join(dbDir(), ".bola-state")));

const args = process.argv.slice(2);
const command = args.shift();
const offline = command === "startup" && args.includes("--offline");
const usage = "Pakai: recover-jobs.ts startup [--offline] [--snapshot-at ISO_UTC] [--previous-host-stopped-at ISO_UTC] | run fdorg|refresh|odds|fix4";

function startupOptions(): { snapshotUtc?: string; stoppedUtc?: string } {
  const options = new Map<string, string>();
  const argv = args.filter((arg) => arg !== "--offline");
  while (argv.length > 0) {
    const [flag, inline] = argv.shift()!.split("=");
    if (!["--snapshot-at", "--previous-host-stopped-at"].includes(flag) || options.has(flag)) throw new Error(usage);
    const value = inline ?? argv.shift();
    if (!value) throw new Error(usage);
    options.set(flag, canonicalUtc(value));
  }
  const snapshotUtc = options.get("--snapshot-at");
  const stoppedUtc = options.get("--previous-host-stopped-at");
  if ((stoppedUtc && !snapshotUtc) || (snapshotUtc && snapshotUtc > startupUtc) || (stoppedUtc && stoppedUtc > startupUtc)) {
    throw new Error("Waktu snapshot atau penghentian host tidak konsisten dengan jam startup");
  }
  return { snapshotUtc, stoppedUtc };
}

const journal = loadJournal(stateDir, startupUtc);
const saveJournal = () => writeStateJson(stateDir, "jobs.json", journal);
const unknownUntil = () => journal.history_gaps.map((gap) => gap.unknown_until_utc).sort().at(-1) ?? null;

function recordBackupRequest(job: JobName | "publication", slot: JobSlot | null, status: string): void {
  if (offline) return;
  writeStateJson(stateDir, "backup.request", {
    requested_utc: now(), job, slot_wib: slot?.slot_wib ?? null, status,
  });
}

function observePending(attempt: JobAttempt, outcome: JobOutcome): void {
  Object.assign(attempt, outcome, { ended_utc: now() });
}

function recoverInterrupted(): void {
  for (const entry of Object.values(journal.slots)) {
    const attempt = entry.attempts.at(-1)!;
    if (attempt.status !== "running") continue;
    let evidence: JobOutcome["evidence"];
    let completed = false;
    let changes: number | null = null;
    if (entry.job === "fix4") {
      const decision = fix4Decision(entry.slot_wib.slice(0, 10));
      completed = decision !== null;
      evidence = decision ?? undefined;
      if (decision) changes = 1;
    } else if (entry.job === "odds") {
      const odds = oddsEvidence(attempt.started_utc, new Date(Date.now() + 1).toISOString());
      evidence = odds;
      changes = odds.rows || null;
    } else if (entry.job === "refresh") {
      const marker = refreshMarker();
      completed = marker !== null && marker >= attempt.started_utc;
      evidence = { last_refresh_utc: marker };
    } else {
      const ingest = lastIngest("football-data-org");
      evidence = { last_successful_ingest_utc: ingest };
    }
    if (completed || changes) recordBackupRequest(entry.job, entry, "reconciled");
    observePending(attempt, {
      status: completed ? "success" : "unknown",
      reason: completed ? "Transaksi selesai dapat dibuktikan dari SQLite" : "Proses terputus; cakupan hasil tidak dapat dipastikan",
      changes, evidence,
    });
  }
}

function inferredSlotOutcome(slot: JobSlot): JobOutcome | null {
  if (slot.job === "fix4") {
    const decision = fix4Decision(slot.slot_wib.slice(0, 10));
    if (decision) return {
      status: "no_changes", reason: "Keputusan resmi sudah tersimpan", changes: 0, evidence: decision,
    };
  } else if (slot.job === "odds") {
    const odds = oddsEvidence(slot.scheduled_utc, new Date(Date.parse(slot.scheduled_utc) + SLOT_MS).toISOString());
    if (odds.rows > 0) return {
      status: "unknown", reason: "Ada revisi odds pada slot; cakupan tangkapan belum terbukti", changes: odds.rows, evidence: odds,
    };
  }
  return null;
}

function recordObservation(slot: JobSlot, outcome: JobOutcome): void {
  const at = now();
  appendAttempt(journal, slot, { trigger: "reconciliation", started_utc: at, ended_utc: at, ...outcome });
}

function seasonsForRefresh(lastRefresh: string | null): string[] {
  const seasonYear = (date: string) => {
    const year = Number(date.slice(0, 4));
    return Number(date.slice(5, 7)) >= 7 ? year : year - 1;
  };
  const current = seasonYear(wibDate(Date.now()));
  const start = lastRefresh ? Math.min(current, seasonYear(wibDate(Date.parse(lastRefresh)))) : current;
  const years: string[] = [];
  for (let year = start; year <= current; year++) {
    years.push(`${String(year).slice(-2)}${String(year + 1).slice(-2)}`);
  }
  return years;
}

async function execute(slot: JobSlot, trigger: "startup" | "schedule"): Promise<JobOutcome> {
  if (slot.job === "fix4") {
    const existing = inferredSlotOutcome(slot);
    if (existing) return existing;
    if (unknownSlot(journal, slot) || publicationHoldUntil(journal, now())) {
      return { status: "unknown", reason: "Riwayat pilihan sebelum cutoff belum dapat dibuktikan", changes: null };
    }
    if (!activeSlot("fix4", Date.now())) return { status: "missed", reason: "Menit jadwal FIX-4 sudah lewat", changes: 0 };
    const result = await runJobScript("scripts/generate-fix4-ticket.ts", [`--date=${slot.slot_wib.slice(0, 10)}`]);
    if (result.signal) throw new Error(`FIX-4 terputus oleh ${result.signal}`);
    const decision = fix4Decision(slot.slot_wib.slice(0, 10));
    if (decision && result.exitCode === 0) return {
      status: "success", reason: "Keputusan harian sudah dibekukan", changes: 1, evidence: decision,
    };
    return { status: decision ? "partial" : "failed", reason: "Generator FIX-4 gagal atau keputusan absen", changes: decision ? 1 : 0, evidence: decision ?? undefined };
  }
  if (slot.job === "odds") {
    const existing = inferredSlotOutcome(slot);
    if (existing) return existing;
    if (unknownSlot(journal, slot)) return { status: "unknown", reason: "Riwayat slot odds belum dapat dibuktikan", changes: null };
    if (!activeSlot("odds", Date.now())) return { status: "missed", reason: "Menit jadwal odds sudah lewat", changes: 0 };
  }
  const previousMarker = slot.job === "refresh" ? refreshMarker() : null;
  let script: string;
  const scriptArgs: string[] = [];
  if (slot.job === "refresh") {
    script = "scripts/free-refresh.ts";
    const holdUntil = publicationHoldUntil(journal, now());
    const gapUntil = unknownUntil();
    scriptArgs.push("--recover-publications", ...seasonsForRefresh(previousMarker).map((season) => `--season=${season}`));
    if (holdUntil) scriptArgs.push(`--hold-publication-until=${holdUntil}`);
    if (gapUntil) scriptArgs.push(`--unknown-history-until=${gapUntil}`);
  } else if (slot.job === "fdorg") {
    script = "scripts/import-fdorg-results.ts";
    // Tambah overlap dua hari untuk hasil terlambat dan koreksi skor.
    const since = lastIngest("football-data-org");
    const fallbackDays = trigger === "startup" ? 3 : 1;
    const sinceMs = Math.min(since ? Date.parse(since) : startupMs - fallbackDays * DAY_MS, startupMs);
    scriptArgs.push(`--date-from=${new Date(sinceMs - 2 * DAY_MS).toISOString().slice(0, 10)}`);
    scriptArgs.push(`--date-to=${new Date(startupMs + DAY_MS).toISOString().slice(0, 10)}`);
  } else {
    script = "scripts/capture-odds-apifootball.ts";
  }
  const result = await runJobScript(script, scriptArgs);
  if (result.signal) throw new Error(`Job ${slot.job} terputus oleh ${result.signal}`);
  const report = result.results.find((item) => item.job === slot.job);
  if (report) {
    const { status, reason, changes, evidence } = report;
    if (result.exitCode === 0 || status === "partial" || status === "failed") return { status, reason, changes, evidence };
    return { status: "partial", reason: `Laporan dibuat, proses exit ${result.exitCode}`, changes, evidence };
  }
  if (slot.job === "refresh") {
    const marker = refreshMarker();
    if (marker && (!previousMarker || marker > previousMarker)) return {
      status: "partial", reason: "Marker refresh tercatat; proses berhenti sebelum laporan", changes: null,
      evidence: { marker_utc: marker },
    };
  }
  return { status: "failed", reason: `Proses exit ${result.exitCode} tanpa laporan job yang sah`, changes: null };
}

async function runSlot(slot: JobSlot, trigger: "startup" | "schedule"): Promise<JobOutcome | null> {
  const previous = statusFor(journal, slot);
  const canRetryToken = trigger === "startup" && slot.job === "fdorg" && previous === "waiting_configuration" &&
    !!process.env.FOOTBALL_DATA_API_TOKEN?.trim();
  if (previous && !canRetryToken) {
    console.log(`[jobs] ${slotKey(slot)} sudah tercatat: ${previous}`);
    return null;
  }
  const attempt: JobAttempt = {
    trigger, started_utc: now(), status: "running", reason: "Eksekusi dimulai", changes: null,
  };
  appendAttempt(journal, slot, attempt);
  saveJournal();
  const outcome = await execute(slot, trigger);
  if (outcome.changes || outcome.evidence?.marker_utc || outcome.status === "partial") {
    recordBackupRequest(slot.job, slot, outcome.status);
  }
  observePending(attempt, outcome);
  saveJournal();
  console.log(`[jobs] ${slotKey(slot)} ${outcome.status}: ${outcome.reason}`);
  return outcome;
}

async function startup(): Promise<void> {
  const { snapshotUtc, stoppedUtc } = startupOptions();
  if (snapshotUtc) {
    if (stoppedUtc && journal.coverage_started_utc === startupUtc) {
      journal.coverage_started_utc = stoppedUtc;
    }
    recordGap(journal, snapshotUtc, stoppedUtc ?? startupUtc);
  }

  const refreshSlot = latestSlot("refresh", startupMs);
  const fdorgSlot = latestSlot("fdorg", startupMs);
  const previousStartup = journal.last_startup?.at_utc;
  const sinceMs = typeof previousStartup === "string"
    ? Date.parse(previousStartup) - SLOT_MS
    : Math.min(startupMs - 3 * DAY_MS, snapshotUtc ? Date.parse(snapshotUtc) : startupMs);
  let lastRefresh = refreshMarker();
  if (!offline) recoverInterrupted();
  for (const job of jobNames) {
    const latest = latestSlot(job, startupMs);
    for (const slot of elapsedSlots(job, sinceMs, startupMs)) {
      if (statusFor(journal, slot)) continue;
      if ((job === "refresh" || job === "fdorg") && slotKey(slot) === slotKey(latest)) continue;
      const proof = inferredSlotOutcome(slot);
      const uncertain = unknownSlot(journal, slot);
      recordObservation(slot, proof ?? {
        status: uncertain ? "unknown" : "missed",
        changes: uncertain ? null : 0,
        reason: uncertain ? "Slot tanpa bukti dalam riwayat tidak pasti"
          : job === "refresh" || job === "fdorg" ? `Dilewati untuk catch-up ${latest.slot_wib}`
            : "Slot lewat; menunggu jadwal berikutnya",
      });
    }
  }
  const startedRefresh = statusFor(journal, refreshSlot);
  if (!startedRefresh && lastRefresh && lastRefresh >= refreshSlot.scheduled_utc && lastRefresh <= startupUtc) {
    recordObservation(refreshSlot, {
      status: "no_changes", changes: 0, reason: "Refresh sudah dibuktikan oleh marker SQLite", evidence: { last_refresh_utc: lastRefresh },
    });
  }

  saveJournal();
  const fdorg = offline ? null : await runSlot(fdorgSlot, "startup");
  const refresh = offline ? null : await runSlot(refreshSlot, "startup");
  const publications = refresh?.evidence?.publications ?? reconcilePublications(offline || refresh !== null, unknownUntil());
  const intentResults = Array.isArray(publications) ? publications : [];
  if (intentResults.some((entry) => entry && typeof entry === "object" && "status" in entry &&
    (entry.status === "committed" || entry.status === "rejected_cutoff"))) {
    recordBackupRequest("publication", null, "reconciled");
  }
  let settlementExit: number | null = null;
  if (!offline && (fdorg?.changes ?? 0) > 0 && !refresh?.evidence?.marker_utc) {
    const settlement = await runJobScript("scripts/resolve-pick-outcomes.ts");
    settlementExit = settlement.exitCode ?? 1;
    recordBackupRequest("fdorg", fdorgSlot, settlementExit === 0 ? "settled" : "settlement_failed");
  }

  lastRefresh = refreshMarker();
  const lastFdorg = lastIngest("football-data-org");
  const lastFreeFeed = lastIngest("football-data");
  const odds = oddsEvidence(new Date(startupMs - MARKET_MAX_AGE_MS).toISOString(), now());
  const latest = Object.fromEntries(jobNames.map((job) => {
    const slot = latestSlot(job, startupMs);
    const entry = journal.slots[slotKey(slot)];
    return [job, { slot_wib: slot.slot_wib, scheduled_utc: slot.scheduled_utc, attempt: entry?.attempts.at(-1) ?? null }];
  }));
  const reasons: string[] = [];
  if (offline) reasons.push("Startup offline; provider dan publikasi tidak dijalankan");
  if (!lastRefresh || lastRefresh < refreshSlot.scheduled_utc || lastRefresh > now()) reasons.push("Refresh terakhir belum mencakup slot terbaru");
  const fdorgStatus = statusFor(journal, fdorgSlot);
  if (fdorgStatus !== "success" && fdorgStatus !== "no_changes") {
    reasons.push(`Hasil football-data.org: ${fdorgStatus ?? "belum diperiksa"}`);
  }
  if (!odds.newest_first_observed_utc || Date.parse(odds.newest_first_observed_utc) < startupMs - MARKET_MAX_AGE_MS) {
    reasons.push("Odds aktual yang memenuhi batas umur belum terlihat");
  }
  const holdUntil = publicationHoldUntil(journal, now());
  if (holdUntil) reasons.push(`Publikasi ditahan sampai batas kickoff ${holdUntil}`);
  if (intentResults.some((entry) => entry && typeof entry === "object" && "status" in entry &&
    entry.status !== "committed" && entry.status !== "rejected_cutoff")) reasons.push("Ada intent publikasi yang masih menunggu verifikasi");
  if (settlementExit) reasons.push("Penilaian hasil yang sudah terimpor gagal");
  const counts: Record<string, number> = {};
  for (const entry of Object.values(journal.slots)) {
    if (Date.parse(entry.scheduled_utc) < sinceMs) continue;
    const key = `${entry.job}:${entry.attempts.at(-1)!.status}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const report = {
    at_utc: startupUtc, completed_utc: now(), data_freshness: reasons.length === 0 ? "current" : "degraded", reasons,
    last_refresh_utc: lastRefresh, last_fdorg_ingest_utc: lastFdorg, last_free_ingest_utc: lastFreeFeed,
    odds, latest, history_gaps: journal.history_gaps, slot_counts: counts,
    publication_hold_until_utc: holdUntil, publications, settlement_exit_code: settlementExit,
  };
  journal.last_startup = report;
  saveJournal();
  console.log(`RECOVERY_STATUS ${JSON.stringify(report)}`);
}

async function main(): Promise<void> {
  if (command === "startup") return startup();
  const job = jobNames.find((item) => item === args[0]);
  if (command !== "run" || args.length !== 1 || !job) throw new Error(usage);
  const slot = activeSlot(job, startupMs);
  if (!slot) {
    console.log(`[jobs] ${job}: menunggu menit jadwal WIB berikutnya`);
    return;
  }
  // Panggilan cron juga harus menilai bukti larian terputus sebelum menyentuh slot baru.
  recoverInterrupted();
  saveJournal();
  const outcome = await runSlot(slot, "schedule");
  if (outcome?.status === "failed" || outcome?.status === "partial") process.exitCode = 1;
}

main().catch((error) => {
  console.error("[recover-jobs] GAGAL:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
