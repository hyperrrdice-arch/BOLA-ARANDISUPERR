import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  activeSlot, appendAttempt, latestSlot, loadJournal, publicationHoldUntil, slotKey, unknownSlot, writeStateJson,
} from "../lib/ops/job-journal";
import { ensureMarketSnapshotSchema } from "../lib/market/market-snapshot";
import { FREE_REFRESH_LAST_SUCCESS_KEY } from "../lib/picks/packages";
import { buildCoreSchemas, createFixtureEnv, openRo, REPO_ROOT, runScript, settleFixtureEnv, Suite } from "./helpers/fixture-env";
import type { PublishFixtureInput } from "../lib/picks/publication";

const suite = new Suite("recovery job VPS (fixture sintetis)");
const afterSlot = "2026-12-25T07:11:00.000Z";
const beforeSlot = "2026-12-25T07:05:00.000Z";
const fallback = "2026-12-22T01:00:00.000Z";

async function main(): Promise<void> {
  const env = createFixtureEnv("recover-jobs");
  const originalCwd = process.cwd();
  const originalDbDir = process.env.DB_DIR;
  const clock = path.join(env.root, "clock-fixture.mjs");
  const networkAttempt = path.join(env.root, "network-attempt");
  fs.writeFileSync(clock, `
import fs from "node:fs";
const ClockDate = globalThis.Date;
globalThis.Date = class extends ClockDate {
  constructor(...args) { super(...(args.length ? args : [process.env.BOLA_FIXTURE_NOW])); }
  static now() { return ClockDate.parse(process.env.BOLA_FIXTURE_NOW); }
};
globalThis.fetch = async () => {
  fs.writeFileSync(process.env.BOLA_FIXTURE_NETWORK_LOG, "fetch");
  throw new Error("Network tidak tersedia di fixture");
};`);
  const execute = (stateDir: string, fixtureNow: string, args: string[]) => {
    const result = runScript(env, "scripts/recover-jobs.ts", args, {
      DB_DIR: env.dataDir, BOLA_STATE_DIR: stateDir,
      FOOTBALL_DATA_API_TOKEN: "", APIFOOTBALL_API_KEY: "",
      NODE_OPTIONS: `--import=${clock}`, BOLA_FIXTURE_NOW: fixtureNow, BOLA_FIXTURE_NETWORK_LOG: networkAttempt,
    });
    suite.eq(`CLI ${args[0]} ${fixtureNow}: exit 0 (${result.stderr.trim()})`, result.code, 0);
    return result.stdout;
  };
  const count = (file: string, table: string): number => {
    const db = openRo(env, file);
    try {
      return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count);
    } finally {
      db.close();
    }
  };
  try {
    process.chdir(env.root);
    process.env.DB_DIR = env.dataDir;
    await buildCoreSchemas();
    fs.symlinkSync(path.join(REPO_ROOT, "scripts"), path.join(env.root, "scripts"), "dir");
    const market = new DatabaseSync(path.join(env.dataDir, "market_snapshots.db"));
    ensureMarketSnapshotSchema(market);
    market.close();
    const packages = new DatabaseSync(path.join(env.dataDir, "analysis_snapshots.db"));
    packages.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
      .run(FREE_REFRESH_LAST_SUCCESS_KEY, "2026-12-25T00:15:00.000Z");
    packages.close();
    const up = new DatabaseSync(path.join(env.dataDir, "upcoming_fixtures.db"));
    const publicExec = await import("../lib/picks/publication");
    const originalDecision = "2026-12-24T21:30:00.000Z";
    const input = (id: string, kickoff: string): PublishFixtureInput => ({
      series: "live-run", source_match_id: id, decision_at_utc: originalDecision,
      scheduled_cutoff_utc: originalDecision, kickoff_utc: kickoff,
      package: { trigger: "slate", payload: { fixture: id } },
      legs: [{ market: "1x2", selection: "1", model_prob: 0.8, grade: "A" }],
    });
    const future = input("fixture-future", "2026-12-25T15:00:00.000Z");
    const begun = publicExec.beginPublication(future, originalDecision);
    up.prepare("INSERT INTO upcoming_fixtures (match_id, utc_date, status, fetched_utc) VALUES (?, ?, 'scheduled', ?)")
      .run(future.source_match_id, future.kickoff_utc, originalDecision);
    up.close();
    const late = input("fixture-late", "2026-12-25T02:51:00.000Z");
    const interrupted = publicExec.beginPublication(late, originalDecision);
    const pickStore = new DatabaseSync(path.join(env.dataDir, "picks.db"));
    pickStore.prepare("UPDATE publication_intents SET state = 'intent', package_id = NULL WHERE operation_key = ?")
      .run(interrupted.operation_key);
    pickStore.close();
    const packageStore = new DatabaseSync(path.join(env.dataDir, "analysis_snapshots.db"));
    packageStore.prepare("DELETE FROM packages WHERE id = ?").run(interrupted.package_id);
    packageStore.close();

    suite.eq("FIX-4 13.59 WIB belum punya slot aktif", activeSlot("fix4", Date.parse("2026-12-25T06:59:00Z")), null);
    suite.eq("FIX-4 14.05 WIB belum punya slot aktif", activeSlot("fix4", Date.parse(beforeSlot)), null);
    suite.eq("FIX-4 14.10 WIB memakai tanggal hari ini", activeSlot("fix4", Date.parse("2026-12-25T07:10:19Z"))?.slot_wib, "2026-12-25T14:10+07:00");
    suite.eq("FIX-4 14.11 WIB slot sudah lewat", activeSlot("fix4", Date.parse(afterSlot)), null);
    suite.eq("Lewat tengah malam WIB tetap mengenali FIX-4 sebelumnya", latestSlot("fix4", Date.parse("2026-12-25T17:01:00Z")).slot_wib, "2026-12-25T14:10+07:00");

    const offlineState = path.join(env.root, "offline-state");
    const offline = execute(offlineState, afterSlot, ["startup", "--offline", "--snapshot-at", fallback]);
    suite.check("Startup offline melaporkan kesegaran terdegradasi", offline.includes('"data_freshness":"degraded"'));
    const offlineJournal = loadJournal(offlineState, afterSlot);
    suite.eq("Satu gap dicatat untuk snapshot lama", offlineJournal.history_gaps.length, 1);
    suite.check("Gap memblokir publikasi dalam horizon 72 jam", publicationHoldUntil(offlineJournal, afterSlot) !== null);
    suite.check("FIX-4 pada gap berstatus belum dapat dibuktikan", unknownSlot(offlineJournal, latestSlot("fix4", Date.parse(afterSlot))));
    suite.check("Startup offline tidak menjalankan importer hasil", !offlineJournal.slots[slotKey(latestSlot("fdorg", Date.parse(afterSlot)))]);
    suite.eq("Startup offline tidak menerbitkan pilihan", count("picks.db", "picks"), 0);
    suite.eq("Startup offline tidak menyimpan odds susulan", count("market_snapshots.db", "market_snapshots"), 0);
    suite.eq("Offline tidak mengubah niat publikasi", publicExec.getIntent(begun.operation_key)?.state, "package_written");
    suite.check("Offline tidak meminta unggah backup", !fs.existsSync(path.join(offlineState, "backup.request")));

    const onlineState = path.join(env.root, "online-state");
    const online = execute(onlineState, afterSlot, ["startup", "--snapshot-at", fallback, "--previous-host-stopped-at", fallback]);
    const journal = loadJournal(onlineState, afterSlot);
    const fixSlot = latestSlot("fix4", Date.parse(afterSlot));
    suite.eq("Downtime terkonfirmasi: slot FIX-4 ditandai terlewat", journal.slots[slotKey(fixSlot)]?.attempts.at(-1)?.status, "missed");
    suite.eq("Token kosong menghasilkan status menunggu konfigurasi", journal.slots[slotKey(latestSlot("fdorg", Date.parse(afterSlot)))]?.attempts.at(-1)?.status, "waiting_configuration");
    suite.check("Recovery melanjutkan paket yang sama", online.includes('"status":"committed"') && publicExec.getIntent(begun.operation_key)?.package_id === begun.package_id);
    suite.eq("Recovery menolak kickoff lewat tanpa membuat paket", publicExec.getIntent(interrupted.operation_key)?.state, "rejected_cutoff");
    suite.eq("Recovery hanya menyelesaikan satu pilihan", count("picks.db", "picks"), 1);
    suite.eq("Recovery tidak mengganti ID paket", count("analysis_snapshots.db", "packages"), 1);
    suite.check("Publikasi yang selesai meminta backup", fs.existsSync(path.join(onlineState, "backup.request")));

    execute(onlineState, "2026-12-25T07:12:05.000Z", ["startup"]);
    execute(onlineState, "2026-12-25T07:13:41.000Z", ["run", "fix4"]);
    suite.eq("Ulang startup dan cron terlambat tidak menggandakan pilihan", count("picks.db", "picks"), 1);
    const interruptedState = path.join(env.root, "interrupted-state");
    const interruptedAt = "2026-12-24T21:21:18.000Z";
    const unfinishedJournal = loadJournal(interruptedState, interruptedAt);
    const unfinishedSlot = latestSlot("refresh", Date.parse(interruptedAt));
    appendAttempt(unfinishedJournal, unfinishedSlot, {
      trigger: "schedule", started_utc: interruptedAt, status: "running", reason: "Crash yang disimulasikan", changes: null,
    });
    writeStateJson(interruptedState, "jobs.json", unfinishedJournal);
    execute(interruptedState, afterSlot, ["startup"]);
    const recovered = loadJournal(interruptedState, afterSlot);
    suite.eq("Refresh yang terputus setelah marker commit tidak dijalankan lagi",
      recovered.slots[slotKey(unfinishedSlot)]?.attempts.map((attempt) => attempt.status), ["success"]);

    const oddsState = path.join(env.root, "odds-state");
    const activeOddsUtc = "2026-12-25T11:00:20.000Z";
    execute(oddsState, activeOddsUtc, ["run", "odds"]);
    execute(oddsState, activeOddsUtc, ["run", "odds"]);
    const oddsJournal = loadJournal(oddsState, activeOddsUtc);
    const oddsAttempts = oddsJournal.slots[slotKey(latestSlot("odds", Date.parse(activeOddsUtc)))]?.attempts;
    suite.eq("Slot odds aktif tercatat sekali walau cron dipanggil dua kali", oddsAttempts?.map((a) => a.status), ["waiting_configuration"]);
    suite.check("Seluruh rehearsal tidak memakai jaringan", !fs.existsSync(networkAttempt));
  } finally {
    process.chdir(originalCwd);
    if (originalDbDir === undefined) delete process.env.DB_DIR;
    else process.env.DB_DIR = originalDbDir;
    settleFixtureEnv(env, suite.failedCount > 0);
  }
  suite.finish();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
