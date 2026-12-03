/**
 * TEST:KOREKSI-KICKOFF — PR koreksi kickoff Jadwal (brief 2026-11-28,
 * audit produksi §3). Dua kegagalan yang direproduksi:
 *
 *  1. Importer lupa mengubah katalog: impor fixture E0 15:00 UTC lalu
 *     CSV direvisi ke 18:00 UTC — canonical_fixtures.kickoff_utc pindah
 *     (resolver alias dikenal) tetapi upcoming_fixtures.utc_date dan
 *     Jadwal tetap 15:00. Koreksi harus menggerakkan KEDUA store lewat
 *     cabang fixture-yang-sudah-ada, dengan guard otoritas (jam CSV
 *     eksplisit valid, UID terverifikasi, status non-terminal, tanpa
 *     konflik anchor sumber lain) yang berjalan SEBELUM resolver.
 *  2. Paket lama memunculkan laga pada tanggal lama: katalog sudah
 *     18:00 UTC (= 01:00 WIB hari berikutnya) dan paket beku 15:00 UTC
 *     (= 22:00 WIB hari yang sama) — listSchedule menampilkan laga di
 *     DUA jendela tanggal WIB. Katalog adalah sumber waktu + keanggotaan
 *     jendela: laga tampil sekali, di jendela katalog, jam katalog.
 *
 * Semua impor lewat CLI asli scripts/import-free-feed.ts --fixtures
 * --divs=E0 dengan SQLite sementara + FOOTBALL_DATA_CSV_DIR fixture
 * (helper K0: createFixtureEnv, writeCsv, runScript; skema dibangun
 * subprocess tests/helpers/koreksi-schema-probe.ts supaya banyak env
 * bisa hidup dalam satu proses suite). Adapter dibaca lewat subprocess
 * tests/helpers/koreksi-jadwal-probe.ts.
 *
 * Pakai: npm run test:data (atau langsung: npx tsx tests/test-koreksi-kickoff.ts)
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  REPO_ROOT,
  Suite,
  createFixtureEnv,
  openRo,
  runScript,
  seedDatasetTeams,
  settleFixtureEnv,
  writeCsv,
  writeTeamRegistry,
  type FixtureEnv,
  type RunResult,
} from "./helpers/fixture-env";

const suite = new Suite("koreksi-kickoff (audit §3)");

const TEAMS = [
  { team_id: "tm_arsenal", name: "Arsenal" },
  { team_id: "tm_chelsea", name: "Chelsea" },
];
const FD6 = "fd_E0_20261206_arsenal_chelsea";
const FD20 = "fd_E0_20261120_arsenal_chelsea";
const T15 = "2026-12-06T15:00:00.000Z";
const T18 = "2026-12-06T18:00:00.000Z";
const T20 = "2026-12-06T20:00:00.000Z";
const T00 = "2026-12-06T00:00:00.000Z";
const P15 = "2026-11-20T15:00:00.000Z";
const P18 = "2026-11-20T18:00:00.000Z";
// Jendela tanggal WIB (adapter menerima jendela UTC [dari, sampai)).
const WIB_6DES: [string, string] = ["2026-12-05T17:00:00.000Z", "2026-12-06T17:00:00.000Z"];
const WIB_7DES: [string, string] = ["2026-12-06T17:00:00.000Z", "2026-12-07T17:00:00.000Z"];
const LEBAR: [string, string] = ["2026-12-05T00:00:00.000Z", "2026-12-08T00:00:00.000Z"];

const CSV_HEAD = "Div,Date,Time,HomeTeam,AwayTeam,PPH,PPD,PPA,B365H,B365D,B365A";
const csvRow = (date: string, time: string) =>
  `E0,${date},${time},Arsenal,Chelsea,1.80,3.60,4.40,1.85,3.55,4.30`;

interface Tally {
  fixtures_inserted: number;
  fixtures: {
    parsed: number;
    inserted: number;
    bridged: number;
    already: number;
    schedule_updated?: number;
    schedule_unchanged?: number;
    schedule_conflict?: number;
    schedule_events?: {
      source_match_id: string;
      fixture_uid: string | null;
      old_kickoff_utc: string | null;
      new_kickoff_utc: string | null;
      outcome: string;
      reason: string | null;
    }[];
  };
}

function buatEnv(label: string): FixtureEnv {
  const env = createFixtureEnv(label);
  const skema = runScript(env, "tests/helpers/koreksi-schema-probe.ts");
  if (skema.code !== 0 || !skema.stdout.includes("SCHEMA_OK")) {
    throw new Error(`schema probe gagal untuk env ${label}: ${skema.stdout} ${skema.stderr}`);
  }
  seedDatasetTeams(env, TEAMS);
  writeTeamRegistry(env, TEAMS);
  fs.writeFileSync(
    path.join(env.dataDir, "league-canonical.json"),
    JSON.stringify({ version: 1, leagues: [] }),
  );
  fs.writeFileSync(path.join(env.dataDir, "fixture-links.json"), JSON.stringify({}));
  return env;
}

function tulisFixtures(env: FixtureEnv, rows: string[]): void {
  writeCsv(env, "fixtures.csv", [CSV_HEAD, ...rows, ""].join("\n"));
}

function impor(env: FixtureEnv, extraArgs: string[] = []): { res: RunResult; tally: Tally } {
  return imporArg(env, ["--fixtures", ...extraArgs]);
}

function imporArg(env: FixtureEnv, args: string[]): { res: RunResult; tally: Tally } {
  const res = runScript(env, "scripts/import-free-feed.ts", [...args, "--divs=E0"]);
  const line = res.stdout.split("\n").find((l) => l.startsWith("TALLY "));
  if (!line) {
    throw new Error(`importer tanpa TALLY (exit=${res.code}): ${res.stdout} ${res.stderr}`);
  }
  return { res, tally: JSON.parse(line.slice("TALLY ".length)) as Tally };
}

function katalog(env: FixtureEnv, matchId: string): { utc_date: string; status: string | null } | null {
  const db = openRo(env, "upcoming_fixtures.db");
  try {
    const r = db
      .prepare("SELECT utc_date, status FROM upcoming_fixtures WHERE match_id = ?")
      .get(matchId) as { utc_date: string; status: string | null } | undefined;
    return r ?? null;
  } finally {
    db.close();
  }
}

function jumlahBaris(env: FixtureEnv, file: string, tabel: string): number {
  const db = openRo(env, file);
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${tabel}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function jumlahPrematch(env: FixtureEnv, matchId: string): number {
  const db = openRo(env, "thestats_dataset.db");
  try {
    return (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM match_odds_history WHERE match_id = ? AND capture_kind = 'fd-prematch'",
        )
        .get(matchId) as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

function kickoffUid(env: FixtureEnv, uid: string): string | null {
  const db = openRo(env, "thestats_dataset.db");
  try {
    const r = db
      .prepare("SELECT kickoff_utc FROM canonical_fixtures WHERE fixture_uid = ?")
      .get(uid) as { kickoff_utc: string | null } | undefined;
    return r?.kickoff_utc ?? null;
  } finally {
    db.close();
  }
}

function kanonik(
  env: FixtureEnv,
  fdId: string,
): { fixture_uid: string; kickoff_utc: string | null; state: string } | null {
  const db = openRo(env, "thestats_dataset.db");
  try {
    const r = db
      .prepare(
        `SELECT cf.fixture_uid AS fixture_uid, cf.kickoff_utc AS kickoff_utc, cf.state AS state
         FROM canonical_fixtures cf
         JOIN fixture_aliases fa ON fa.fixture_uid = cf.fixture_uid
         WHERE fa.source = 'football-data' AND fa.source_match_id = ?`,
      )
      .get(fdId) as
      | { fixture_uid: string; kickoff_utc: string | null; state: string }
      | undefined;
    return r ?? null;
  } finally {
    db.close();
  }
}

function tulisDb(env: FixtureEnv, file: string, sql: string, params: unknown[] = []): void {
  const db = new DatabaseSync(path.join(env.dataDir, file));
  try {
    db.prepare(sql).run(...(params as never[]));
  } finally {
    db.close();
  }
}

function tanamPaket(env: FixtureEnv, matchId: string, kickoffUtc: string): number {
  const db = new DatabaseSync(path.join(env.dataDir, "analysis_snapshots.db"));
  try {
    const payload = {
      fixture: {
        match_id: matchId,
        competition_name: "English Premier League",
        home: "Arsenal",
        away: "Chelsea",
        kickoff_utc: kickoffUtc,
      },
      gate_status: "calibrated",
      population: "league",
      lambda: 1.6,
      mu: 1.0,
      rho: 0,
      probabilities: { "1x2:1": 0.52, "1x2:x": 0.27, "1x2:2": 0.21 },
      top_scores: [{ home_goals: 1, away_goals: 0, prob: 0.13 }],
      score_matrix: Array.from({ length: 6 }, () => Array.from({ length: 6 }, () => 0.03)),
      legs: [],
    };
    const r = db
      .prepare(
        `INSERT INTO packages (match_id, competition_canonical_id, kickoff_utc, computed_utc, trigger, fit_source, gate_status, payload_json)
         VALUES (?, 'E0', ?, '2026-11-19T00:00:00.000Z', 'slate', 'free', 'calibrated', ?)`,
      )
      .run(matchId, kickoffUtc, JSON.stringify(payload));
    return Number(r.lastInsertRowid);
  } finally {
    db.close();
  }
}

interface ItemJadwal {
  match_id: string;
  fixture_uid: string | null;
  kickoff_utc: string;
  package_id: number | null;
}

function probeJadwal(env: FixtureEnv, windows: [string, string][]): ItemJadwal[][] {
  const res = runScript(env, "tests/helpers/koreksi-jadwal-probe.ts", [
    JSON.stringify(windows),
  ]);
  const line = res.stdout.split("\n").find((l) => l.startsWith("PROBE_JSON "));
  if (!line) {
    throw new Error(`jadwal probe gagal (exit=${res.code}): ${res.stdout} ${res.stderr}`);
  }
  return JSON.parse(line.slice("PROBE_JSON ".length)) as ItemJadwal[][];
}

// ===========================================================================
// A — Alur utama: impor 15:00 → koreksi 18:00 → rerun / dry-run / odds.
// ===========================================================================
function blokA(): void {
  console.log("\n[A] koreksi kickoff dua store lewat CLI");
  const env = buatEnv("kick-a");
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  const a1 = impor(env);
  suite.check("A1 impor awal: exit 0", a1.res.code === 0, a1.res.stderr.slice(0, 200));
  suite.eq("A1 katalog: 15:00 UTC", katalog(env, FD6)?.utc_date, T15);
  const kanA1 = kanonik(env, FD6);
  suite.eq("A1 kanonik: 15:00 UTC", kanA1?.kickoff_utc, T15);
  suite.check("A1 UID terbit dari alias football-data", !!kanA1?.fixture_uid);
  const uidA = kanA1?.fixture_uid;

  tulisFixtures(env, [csvRow("06/12/2026", "18:00")]);
  const a2 = impor(env);
  suite.check("A2 impor revisi: exit 0", a2.res.code === 0, a2.res.stderr.slice(0, 200));
  suite.eq("A2 tally: schedule_updated = 1", a2.tally.fixtures.schedule_updated, 1);
  suite.eq("A2 katalog: ikut koreksi ke 18:00 UTC", katalog(env, FD6)?.utc_date, T18);
  const kanA2 = kanonik(env, FD6);
  suite.eq("A2 kanonik: 18:00 UTC", kanA2?.kickoff_utc, T18);
  suite.eq("A2 UID tetap sama", kanA2?.fixture_uid, uidA);
  suite.eq("A2 katalog tetap 1 baris", jumlahBaris(env, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  suite.eq("A2 kanonik tetap 1 baris", jumlahBaris(env, "thestats_dataset.db", "canonical_fixtures"), 1);

  const a3 = impor(env);
  suite.eq("A3 rerun CSV sama: 0 koreksi tambahan", a3.tally.fixtures.schedule_updated, 0);
  suite.eq("A3 rerun CSV sama: schedule_unchanged = 1", a3.tally.fixtures.schedule_unchanged, 1);
  suite.eq("A3 katalog tetap 18:00", katalog(env, FD6)?.utc_date, T18);

  tulisFixtures(env, [csvRow("06/12/2026", "19:00")]);
  const a4 = impor(env, ["--dry-run"]);
  suite.check("A4 dry-run: exit 0", a4.res.code === 0);
  suite.eq("A4 dry-run: katalog tidak berubah", katalog(env, FD6)?.utc_date, T18);
  suite.eq("A4 dry-run: kanonik tidak berubah", kanonik(env, FD6)?.kickoff_utc, T18);

  // --odds SAJA (tanpa --fixtures): jalur koreksi tidak boleh tersentuh.
  const a5res = runScript(env, "scripts/import-free-feed.ts", ["--odds", "--divs=E0"]);
  suite.check("A5 odds saja: exit 0", a5res.code === 0, a5res.stderr.slice(0, 200));
  suite.eq("A5 odds saja: katalog tidak berubah", katalog(env, FD6)?.utc_date, T18);
  suite.eq("A5 odds saja: kanonik tidak berubah", kanonik(env, FD6)?.kickoff_utc, T18);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// B — Warisan: kanonik sudah 18:00, katalog masih 15:00 (kegagalan parsial
// antar dua koneksi). Input yang sama harus menyembuhkan tanpa UID kedua.
// ===========================================================================
function blokB(): void {
  console.log("\n[B] warisan split-store sembuh pada rerun");
  const env = buatEnv("kick-b");
  tulisDb(
    env,
    "upcoming_fixtures.db",
    `INSERT INTO upcoming_fixtures (match_id, competition_id, competition_name, competition_country,
       utc_date, status, home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc)
     VALUES (?, 'E0', 'English Premier League', 'England', ?, 'scheduled',
       'tm_arsenal', 'Arsenal', 'tm_chelsea', 'Chelsea', '2026-11-19T00:00:00.000Z')`,
    [FD6, T15],
  );
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO canonical_fixtures (fixture_uid, competition_id, season, home_cid, away_cid,
       home_name, away_name, kickoff_utc, kickoff_precision, state, created_at, updated_at)
     VALUES ('fx_warisan01', 'E0', '2026-2027', 'tm_arsenal', 'tm_chelsea',
       'Arsenal', 'Chelsea', ?, 'exact', 'scheduled', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [T18],
  );
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('football-data', ?, 'fx_warisan01', 'created', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [FD6],
  );
  tulisFixtures(env, [csvRow("06/12/2026", "18:00")]);
  const b1 = impor(env);
  suite.check("B1 impor: exit 0", b1.res.code === 0, b1.res.stderr.slice(0, 200));
  suite.eq("B1 tally: schedule_updated = 1 (katalog menyusul)", b1.tally.fixtures.schedule_updated, 1);
  suite.eq("B1 katalog sembuh ke 18:00", katalog(env, FD6)?.utc_date, T18);
  const kanB = kanonik(env, FD6);
  suite.eq("B1 kanonik tetap 18:00", kanB?.kickoff_utc, T18);
  suite.eq("B1 UID tetap fx_warisan01 (tanpa UID kedua)", kanB?.fixture_uid, "fx_warisan01");
  suite.eq("B1 kanonik tetap 1 baris", jumlahBaris(env, "thestats_dataset.db", "canonical_fixtures"), 1);
  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// C — Guard otoritas: koreksi yang harus DITAHAN + tengah malam eksplisit.
// ===========================================================================
function blokC(): void {
  console.log("\n[C] guard: jam absen/di luar rentang, anchor lain, status terminal, ganti tanggal UTC");
  const env = buatEnv("kick-c");
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  impor(env);
  const uidC = kanonik(env, FD6)?.fixture_uid;
  suite.check("C0 baseline: UID ada", !!uidC);

  // C1 — Time absen: parser warisan mengimputasi 00:00; itu BUKAN bukti.
  tulisFixtures(env, [csvRow("06/12/2026", "")]);
  const c1 = impor(env);
  suite.eq("C1 jam absen: schedule_conflict = 1", c1.tally.fixtures.schedule_conflict, 1);
  suite.eq(
    "C1 jam absen: alasan time_absent tercatat",
    c1.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "time_absent",
  );
  suite.eq("C1 katalog tetap 15:00", katalog(env, FD6)?.utc_date, T15);
  suite.eq("C1 kanonik tetap 15:00 (tidak jadi 00:00 imputasi)", kanonik(env, FD6)?.kickoff_utc, T15);

  // C2 — Menit di luar rentang (15:75 → parser melonggarkan ke 16:15).
  tulisFixtures(env, [csvRow("06/12/2026", "15:75")]);
  const c2 = impor(env);
  suite.eq("C2 jam di luar rentang: schedule_conflict = 1", c2.tally.fixtures.schedule_conflict, 1);
  suite.eq(
    "C2 alasan time_out_of_range tercatat",
    c2.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "time_out_of_range",
  );
  suite.eq("C2 katalog tetap 15:00", katalog(env, FD6)?.utc_date, T15);
  suite.eq("C2 kanonik tetap 15:00", kanonik(env, FD6)?.kickoff_utc, T15);

  // C3 — Anchor sumber lain (sm_) pada jam berbeda: otoritas belum diputuskan.
  tulisDb(
    env,
    "upcoming_fixtures.db",
    `INSERT INTO upcoming_fixtures (match_id, competition_id, competition_name, competition_country,
       utc_date, status, home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc)
     VALUES ('sm_4242', 'E0', 'English Premier League', 'England', ?, 'scheduled',
       'tm_arsenal', 'Arsenal', 'tm_chelsea', 'Chelsea', '2026-11-19T00:00:00.000Z')`,
    [T20],
  );
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('sportmonks', 'sm_4242', ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uidC],
  );
  tulisFixtures(env, [csvRow("06/12/2026", "18:00")]);
  const c3 = impor(env);
  suite.eq("C3 anchor lain beda jam: schedule_conflict = 1", c3.tally.fixtures.schedule_conflict, 1);
  suite.eq(
    "C3 alasan other_source_anchor tercatat",
    c3.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "other_source_anchor",
  );
  suite.eq("C3 katalog fd tetap 15:00", katalog(env, FD6)?.utc_date, T15);
  suite.eq("C3 kanonik tetap 15:00", kanonik(env, FD6)?.kickoff_utc, T15);
  tulisDb(env, "upcoming_fixtures.db", "DELETE FROM upcoming_fixtures WHERE match_id = 'sm_4242'");
  tulisDb(env, "thestats_dataset.db", "DELETE FROM fixture_aliases WHERE source_match_id = 'sm_4242'");

  // C4 — Status terminal di katalog menahan koreksi.
  tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET status = 'cancelled' WHERE match_id = ?", [FD6]);
  const c4 = impor(env);
  suite.eq("C4 status cancelled: schedule_conflict = 1", c4.tally.fixtures.schedule_conflict, 1);
  suite.eq(
    "C4 alasan terminal_status tercatat",
    c4.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "terminal_status",
  );
  suite.eq("C4 katalog tetap 15:00", katalog(env, FD6)?.utc_date, T15);
  suite.eq("C4 kanonik tetap 15:00", kanonik(env, FD6)?.kickoff_utc, T15);
  tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET status = 'scheduled' WHERE match_id = ?", [FD6]);

  // C5 — Tanggal UTC berubah = reschedule, di luar cakupan: laga lama utuh.
  tulisFixtures(env, [csvRow("07/12/2026", "15:00")]);
  const c5 = impor(env);
  suite.eq("C5 ganti tanggal UTC: 0 koreksi pada laga lama", c5.tally.fixtures.schedule_updated, 0);
  suite.eq("C5 katalog laga lama tetap 15:00 6 Des", katalog(env, FD6)?.utc_date, T15);
  suite.eq("C5 kanonik laga lama tetap 15:00", kanonik(env, FD6)?.kickoff_utc, T15);
  suite.eq("C5 UID laga lama tetap", kanonik(env, FD6)?.fixture_uid, uidC);

  // C6 — Tengah malam eksplisit adalah jam sumber yang sah.
  tulisFixtures(env, [csvRow("06/12/2026", "00:00")]);
  const c6 = impor(env);
  suite.eq("C6 tengah malam eksplisit: schedule_updated = 1", c6.tally.fixtures.schedule_updated, 1);
  suite.eq("C6 katalog pindah ke 00:00 UTC", katalog(env, FD6)?.utc_date, T00);
  suite.eq("C6 kanonik pindah ke 00:00 UTC", kanonik(env, FD6)?.kickoff_utc, T00);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// D — Histori penerbitan beku + kickoff yang dimajukan melewati jam kini.
// ===========================================================================
function blokD(): void {
  console.log("\n[D] histori penerbitan tidak berubah; kickoff lampau tetap dikoreksi");
  const env = buatEnv("kick-d");
  tulisFixtures(env, [csvRow("20/11/2026", "15:00")]);
  impor(env);
  const uidD = kanonik(env, FD20)?.fixture_uid;
  suite.check("D0 baseline: UID ada", !!uidD);
  const pkgId = tanamPaket(env, FD20, P15);
  tulisDb(
    env,
    "picks.db",
    `INSERT INTO picks (created_utc, match_id, competition_canonical_id, kickoff_utc, market, selection,
       model_prob, grade, source, pick_uid, published_prob, package_id, published_at_utc,
       probability_basis, kickoff_at_issue_utc, fixture_uid)
     VALUES ('2026-11-19T10:00:00.000Z', ?, 'E0', ?, 'team_over05_home', 'home', 0.87, 'A', 'live-run',
       'uid-koreksi-d', 0.8, ?, '2026-11-19T10:00:00.000Z', 'model', ?, ?)`,
    [FD20, P15, pkgId, P15, uidD],
  );
  const pickRow = (() => {
    const db = openRo(env, "picks.db");
    try {
      return db.prepare("SELECT id FROM picks WHERE pick_uid = 'uid-koreksi-d'").get() as { id: number };
    } finally {
      db.close();
    }
  })();
  tulisDb(
    env,
    "picks.db",
    `INSERT INTO fix4_tickets (ticket_uid, date_wib, decision_ts, expected_hit_prob, ticket_hash, policy_version, created_utc)
     VALUES ('fx4_koreksi_d', '2026-11-19', '2026-11-19T07:00:00.000Z', 0.8, 'hash-d', 'fix4-test', '2026-11-19T07:00:00.000Z')`,
  );
  tulisDb(
    env,
    "picks.db",
    `INSERT INTO fix4_ticket_legs (ticket_uid, position, pick_id, match_id, market, selection, published_prob)
     VALUES ('fx4_koreksi_d', 1, ?, ?, 'team_over05_home', 'home', 0.8)`,
    [pickRow.id, FD20],
  );

  tulisFixtures(env, [csvRow("20/11/2026", "18:00")]);
  const d2 = impor(env);
  suite.eq("D2 koreksi kickoff lampau: schedule_updated = 1", d2.tally.fixtures.schedule_updated, 1);
  suite.eq("D2 katalog: 18:00", katalog(env, FD20)?.utc_date, P18);
  suite.eq("D2 katalog: status tetap scheduled (jam saja tak menyimpulkan live)", katalog(env, FD20)?.status, "scheduled");
  suite.eq("D2 kanonik: 18:00", kanonik(env, FD20)?.kickoff_utc, P18);

  const snap = openRo(env, "analysis_snapshots.db");
  const pkgSesudah = snap
    .prepare("SELECT kickoff_utc FROM packages WHERE id = ?")
    .get(pkgId) as { kickoff_utc: string };
  snap.close();
  suite.eq("D2 histori: kickoff paket terbit tetap 15:00", pkgSesudah.kickoff_utc, P15);

  const pdb = openRo(env, "picks.db");
  const pickSesudah = pdb
    .prepare(
      "SELECT kickoff_utc, kickoff_at_issue_utc, published_prob, fixture_uid FROM picks WHERE pick_uid = 'uid-koreksi-d'",
    )
    .get() as {
    kickoff_utc: string;
    kickoff_at_issue_utc: string;
    published_prob: number;
    fixture_uid: string;
  };
  const legSesudah = pdb
    .prepare("SELECT published_prob FROM fix4_ticket_legs WHERE ticket_uid = 'fx4_koreksi_d'")
    .get() as { published_prob: number };
  pdb.close();
  suite.eq("D2 histori: kickoff pick tetap 15:00", pickSesudah.kickoff_utc, P15);
  suite.eq("D2 histori: kickoff_at_issue pick tetap 15:00", pickSesudah.kickoff_at_issue_utc, P15);
  suite.eq("D2 histori: probabilitas pick tetap 0.8", pickSesudah.published_prob, 0.8);
  suite.eq("D2 histori: UID pick tetap", pickSesudah.fixture_uid, uidD);
  suite.eq("D2 histori: probabilitas leg Fix-4 tetap 0.8", legSesudah.published_prob, 0.8);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// E — Adapter Jadwal: paket lama tidak memunculkan laga di tanggal lama.
// ===========================================================================
function blokE(): void {
  console.log("\n[E] adapter: katalog sumber waktu + keanggotaan jendela WIB");
  const env = buatEnv("kick-e");
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  impor(env);
  // Keadaan brief §1: katalog sudah benar 18:00, paket lama beku 15:00.
  tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET utc_date = ? WHERE match_id = ?", [T18, FD6]);
  const pkgId = tanamPaket(env, FD6, T15);

  const [w6, w7, lebar] = probeJadwal(env, [WIB_6DES, WIB_7DES, LEBAR]);
  const di6 = w6.filter((i) => i.match_id === FD6);
  const di7 = w7.filter((i) => i.match_id === FD6);
  const diLebar = lebar.filter((i) => i.match_id === FD6);
  suite.eq("E jendela WIB 6 Des: laga TIDAK tampil di tanggal lama", di6.length, 0);
  suite.eq("E jendela WIB 7 Des: laga tampil tepat sekali", di7.length, 1);
  suite.eq("E jendela WIB 7 Des: jam katalog 18:00 UTC (= 01:00 WIB)", di7[0]?.kickoff_utc, T18);
  suite.eq("E jendela lebar: laga tampil tepat sekali", diLebar.length, 1);
  suite.eq("E jendela lebar: jam katalog terbaru, bukan jam paket", diLebar[0]?.kickoff_utc, T18);
  suite.eq("E jendela lebar: paket lama tetap menempel pada baris katalog", diLebar[0]?.package_id, pkgId);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// F — Adapter: paket berasal dari alias terverifikasi (id berbeda dari
// baris katalog) — tetap satu baris, jam katalog.
// ===========================================================================
function blokF(): void {
  console.log("\n[F] adapter: paket alias terverifikasi ikut aturan katalog");
  const env = buatEnv("kick-f");
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  impor(env);
  const uidF = kanonik(env, FD6)?.fixture_uid;
  tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET utc_date = ? WHERE match_id = ?", [T18, FD6]);
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('sportmonks', 'sm_999', ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uidF],
  );
  const pkgId = tanamPaket(env, "sm_999", T15);

  const [w6, lebar] = probeJadwal(env, [WIB_6DES, LEBAR]);
  const di6 = [...w6.filter((i) => i.match_id === "sm_999"), ...w6.filter((i) => i.match_id === FD6)];
  const grupLebar = lebar.filter((i) => i.fixture_uid === uidF);
  suite.eq("F jendela WIB 6 Des: tidak ada baris grup ini", di6.length, 0);
  suite.eq("F jendela lebar: tepat satu baris per UID", grupLebar.length, 1);
  suite.eq("F jendela lebar: jam katalog 18:00", grupLebar[0]?.kickoff_utc, T18);
  suite.eq("F jendela lebar: paket alias menempel", grupLebar[0]?.package_id, pkgId);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// G — Adapter: laga tanpa katalog yang mengandalkan paket tetap tampil.
// ===========================================================================
function blokG(): void {
  console.log("\n[G] adapter: paket tanpa katalog tetap tampil di jendela paket");
  const env = buatEnv("kick-g");
  const pkgId = tanamPaket(env, "sm_111", T15);
  const [w6, w7] = probeJadwal(env, [WIB_6DES, WIB_7DES]);
  const di6 = w6.filter((i) => i.match_id === "sm_111");
  suite.eq("G jendela paket: tampil sekali", di6.length, 1);
  suite.eq("G jendela paket: jam paket dipertahankan", di6[0]?.kickoff_utc, T15);
  suite.eq("G jendela paket: package_id terisi", di6[0]?.package_id, pkgId);
  suite.eq("G jendela lain: kosong", w7.filter((i) => i.match_id === "sm_111").length, 0);
  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// H — Revisi PR #13 butir 1: kegagalan penulisan parsial (fault injection
// trigger RAISE(IGNORE) pada UPDATE kickoff kanonik) harus membuat
// importer keluar NONNOL, cap sukses ingest TIDAK maju, transaksi katalog
// rollback, dan rantai free-refresh berhenti sebelum marker sukses.
// Replay sesudah fault dilepas menyembuhkan kedua store (ID/UID sama).
// ===========================================================================
function execDb(env: FixtureEnv, file: string, sql: string): void {
  const db = new DatabaseSync(path.join(env.dataDir, file));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function markerIngest(env: FixtureEnv): string | null {
  const db = openRo(env, "thestats_dataset.db");
  try {
    const r = db
      .prepare(
        "SELECT last_successful_ingest_utc FROM ingest_status WHERE source = 'football-data'",
      )
      .get() as { last_successful_ingest_utc: string | null } | undefined;
    return r?.last_successful_ingest_utc ?? null;
  } finally {
    db.close();
  }
}

const REFRESH_MARKER_KEY = "free_refresh_last_success_utc";

function markerRefresh(env: FixtureEnv): string | null {
  const db = openRo(env, "analysis_snapshots.db");
  try {
    const r = db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(REFRESH_MARKER_KEY) as { value: string } | undefined;
    return r?.value ?? null;
  } finally {
    db.close();
  }
}

function blokH(): void {
  console.log("\n[H] fault injection partial_write: exit nonnol, marker diam, replay menyembuhkan");
  const env = buatEnv("kick-h");
  // Persiapan rantai refresh asli: langkah selain importer = stub sukses,
  // langkah importer = stub yang menjalankan importer ASLI repo ini.
  const scriptsDir = path.join(env.root, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  for (const nama of [
    "build-team-canonical",
    "build-fixture-links",
    "calibrate-ratings",
    "fit-global-offsets",
    "build-canonical-telemetry",
    "pick-slate",
    "resolve-pick-outcomes",
    "wal-checkpoint",
  ]) {
    fs.writeFileSync(path.join(scriptsDir, `${nama}.ts`), `console.log("[stub] ${nama} jalan");\n`);
  }
  fs.writeFileSync(
    path.join(scriptsDir, "import-free-feed.ts"),
    `import ${JSON.stringify(path.join(REPO_ROOT, "scripts", "import-free-feed.ts"))};\n`,
  );
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(env.root, "node_modules"), "dir");

  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  const h1 = impor(env);
  suite.check("H1 impor awal: exit 0", h1.res.code === 0, h1.res.stderr.slice(0, 200));
  const uidH = kanonik(env, FD6)?.fixture_uid;
  suite.check("H1 baseline: UID ada", !!uidH);
  const markerAwal = markerIngest(env);
  suite.check("H1 cap sukses ingest tercatat", !!markerAwal);

  // Fault: UPDATE kickoff kanonik menuju 18:00 diabaikan diam-diam.
  execDb(
    env,
    "thestats_dataset.db",
    `CREATE TRIGGER trg_koreksi_partial
     BEFORE UPDATE OF kickoff_utc ON canonical_fixtures
     WHEN NEW.kickoff_utc = '${T18}'
     BEGIN SELECT RAISE(IGNORE); END`,
  );
  tulisFixtures(env, [csvRow("06/12/2026", "18:00")]);
  const gagal = runScript(env, "scripts/import-free-feed.ts", ["--fixtures", "--divs=E0"]);
  suite.check("H2 fault: importer keluar NONNOL", gagal.code !== 0, `exit=${gagal.code}`);
  suite.check(
    "H2 fault: partial_write terlapor dengan jam kedua store",
    (gagal.stdout + gagal.stderr).includes("partial_write"),
    (gagal.stdout + gagal.stderr).slice(0, 300),
  );
  suite.eq("H2 fault: katalog rollback tetap 15:00", katalog(env, FD6)?.utc_date, T15);
  suite.eq("H2 fault: kanonik tetap 15:00", kanonik(env, FD6)?.kickoff_utc, T15);
  suite.eq("H2 fault: cap sukses ingest TIDAK maju", markerIngest(env), markerAwal);

  // Rantai refresh: langkah importer gagal → marker sukses tidak ditulis.
  tulisDb(env, "analysis_snapshots.db", "INSERT INTO meta (key, value) VALUES (?, ?)", [
    REFRESH_MARKER_KEY,
    "2026-11-20T00:00:00.000Z",
  ]);
  const rantai = runScript(env, "scripts/free-refresh.ts", [], {
    PATH: `${path.join(REPO_ROOT, "node_modules", ".bin")}:${process.env.PATH ?? ""}`,
  });
  suite.check("H3 rantai: free-refresh keluar NONNOL", rantai.code !== 0, `exit=${rantai.code}`);
  suite.check(
    "H3 rantai: berhenti di langkah import-free-feed",
    rantai.stdout.includes("KEGAGALAN di langkah import-free-feed"),
    rantai.stdout.slice(0, 400),
  );
  suite.check(
    "H3 rantai: marker sukses refresh tidak ditulis",
    !rantai.stdout.includes("marker refresh sukses:"),
  );
  suite.eq("H3 rantai: marker lama utuh", markerRefresh(env), "2026-11-20T00:00:00.000Z");

  // Fault dilepas → replay input yang sama menyembuhkan kedua store.
  execDb(env, "thestats_dataset.db", "DROP TRIGGER trg_koreksi_partial");
  const h4 = impor(env);
  suite.check("H4 replay: exit 0", h4.res.code === 0, h4.res.stderr.slice(0, 200));
  suite.eq("H4 replay: schedule_updated = 1", h4.tally.fixtures.schedule_updated, 1);
  suite.eq("H4 replay: katalog 18:00", katalog(env, FD6)?.utc_date, T18);
  const kanH4 = kanonik(env, FD6);
  suite.eq("H4 replay: kanonik 18:00", kanH4?.kickoff_utc, T18);
  suite.eq("H4 replay: UID tetap sama", kanH4?.fixture_uid, uidH);
  suite.eq("H4 replay: katalog tetap 1 baris", jumlahBaris(env, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  suite.eq("H4 replay: kanonik tetap 1 baris", jumlahBaris(env, "thestats_dataset.db", "canonical_fixtures"), 1);
  suite.check(
    "H4 replay: cap sukses ingest maju",
    markerIngest(env) !== null && markerIngest(env) !== markerAwal,
    `marker=${markerIngest(env)} awal=${markerAwal}`,
  );

  const h5 = impor(env);
  suite.eq("H5 rerun bersih: 0 koreksi tambahan", h5.tally.fixtures.schedule_updated, 0);
  suite.eq("H5 rerun bersih: schedule_unchanged = 1", h5.tally.fixtures.schedule_unchanged, 1);

  // Kontrol: konflik sumber yang ditahan SEBELUM perubahan tetap exit 0.
  tulisDb(
    env,
    "upcoming_fixtures.db",
    `INSERT INTO upcoming_fixtures (match_id, competition_id, competition_name, competition_country,
       utc_date, status, home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc)
     VALUES ('sm_4242', 'E0', 'English Premier League', 'England', ?, 'scheduled',
       'tm_arsenal', 'Arsenal', 'tm_chelsea', 'Chelsea', '2026-11-19T00:00:00.000Z')`,
    [T20],
  );
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('sportmonks', 'sm_4242', ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uidH],
  );
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  const h6 = impor(env);
  suite.check("H6 kontrol konflik sumber: exit tetap 0", h6.res.code === 0, `exit=${h6.res.code}`);
  suite.eq("H6 kontrol: schedule_conflict = 1", h6.tally.fixtures.schedule_conflict, 1);
  suite.eq("H6 kontrol: katalog tetap 18:00", katalog(env, FD6)?.utc_date, T18);
  suite.eq("H6 kontrol: kanonik tetap 18:00", kanonik(env, FD6)?.kickoff_utc, T18);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// I — Revisi PR #13 butir 2: jalur bridge tidak boleh menurunkan jam
// kanonik yang sudah dikenal, tidak boleh memindahkan alias antar-UID,
// payload satu kunci dua jam = konflik tanpa write, observasi identik
// di-dedupe, dan registrasi UID warisan (jam sama, UID belum terbukti)
// tetap berjalan lewat resolver.
// ===========================================================================
function aliasUid(env: FixtureEnv, source: string, sourceMatchId: string): string | null {
  const db = openRo(env, "thestats_dataset.db");
  try {
    const r = db
      .prepare("SELECT fixture_uid FROM fixture_aliases WHERE source = ? AND source_match_id = ?")
      .get(source, sourceMatchId) as { fixture_uid: string } | undefined;
    return r?.fixture_uid ?? null;
  } finally {
    db.close();
  }
}

function tanamKatalogSm(env: FixtureEnv, matchId: string, kickoffUtc: string): void {
  tulisDb(
    env,
    "upcoming_fixtures.db",
    `INSERT INTO upcoming_fixtures (match_id, competition_id, competition_name, competition_country,
       utc_date, status, home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc)
     VALUES (?, 'E0', 'English Premier League', 'England', ?, 'scheduled',
       'tm_arsenal', 'Arsenal', 'tm_chelsea', 'Chelsea', '2026-11-19T00:00:00.000Z')`,
    [matchId, kickoffUtc],
  );
}

function tanamKanonik(
  env: FixtureEnv,
  uid: string,
  kickoffUtc: string,
  aliases: [string, string][],
): void {
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO canonical_fixtures (fixture_uid, competition_id, season, home_cid, away_cid,
       home_name, away_name, kickoff_utc, kickoff_precision, state, created_at, updated_at)
     VALUES (?, 'E0', '2026-2027', 'tm_arsenal', 'tm_chelsea',
       'Arsenal', 'Chelsea', ?, 'exact', 'scheduled', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uid, kickoffUtc],
  );
  for (const [source, mid] of aliases) {
    tulisDb(
      env,
      "thestats_dataset.db",
      `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
       VALUES (?, ?, ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
      [source, mid, uid],
    );
  }
}

function blokI(): void {
  console.log("\n[I] bridge: jam kanonik + UID alias dilindungi; payload ganda; warisan UID");

  // I1 — Kanonik sudah 18:00; CSV hanya cocok dengan anchor katalog 15:00.
  const env1 = buatEnv("kick-i1");
  tanamKatalogSm(env1, "sm_777", T15);
  tanamKanonik(env1, "fx_bridge_a", T18, [
    ["sportmonks", "sm_777"],
    ["football-data", FD6],
  ]);
  tulisFixtures(env1, [csvRow("06/12/2026", "15:00")]);
  const i1 = impor(env1);
  suite.check("I1 bridge: exit 0", i1.res.code === 0, i1.res.stderr.slice(0, 200));
  suite.eq("I1 kanonik TIDAK turun: tetap 18:00", kanonik(env1, FD6)?.kickoff_utc, T18);
  suite.check(
    "I1 bridge ditahan tercatat sebagai konflik",
    (i1.tally.fixtures.schedule_conflict ?? 0) >= 1,
    `conflict=${i1.tally.fixtures.schedule_conflict}`,
  );
  suite.eq(
    "I1 alasan bridge_canonical_conflict tercatat",
    i1.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "bridge_canonical_conflict",
  );
  suite.eq("I1 alias sm_777 tetap di UID A", aliasUid(env1, "sportmonks", "sm_777"), "fx_bridge_a");
  settleFixtureEnv(env1, suite.failedCount > 0);

  // I2 — Anchor menunjuk UID A, alias fd_ menunjuk UID B, jam sama:
  // alias anchor TIDAK boleh pindah ke B.
  const env2 = buatEnv("kick-i2");
  tanamKatalogSm(env2, "sm_777", T15);
  tanamKanonik(env2, "fx_bridge_a", T15, [["sportmonks", "sm_777"]]);
  tanamKanonik(env2, "fx_bridge_b", T15, [["football-data", FD6]]);
  tulisFixtures(env2, [csvRow("06/12/2026", "15:00")]);
  const i2 = impor(env2);
  suite.check("I2 bridge: exit 0", i2.res.code === 0, i2.res.stderr.slice(0, 200));
  suite.eq("I2 alias anchor tetap di UID A", aliasUid(env2, "sportmonks", "sm_777"), "fx_bridge_a");
  suite.eq("I2 alias fd_ tetap di UID B", aliasUid(env2, "football-data", FD6), "fx_bridge_b");
  suite.eq(
    "I2 alasan bridge_uid_conflict tercatat",
    i2.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "bridge_uid_conflict",
  );
  settleFixtureEnv(env2, suite.failedCount > 0);

  // I3 — Satu payload, satu kunci sumber, dua jam valid berbeda:
  // konflik tanpa write jadwal; replay tidak menumpuk koreksi.
  const env3 = buatEnv("kick-i3");
  tulisFixtures(env3, [csvRow("06/12/2026", "15:00")]);
  impor(env3);
  tulisFixtures(env3, [csvRow("06/12/2026", "18:00"), csvRow("06/12/2026", "20:00")]);
  const i3 = impor(env3);
  suite.check("I3 payload ganda: exit 0", i3.res.code === 0, i3.res.stderr.slice(0, 200));
  suite.eq("I3 payload ganda: 0 koreksi", i3.tally.fixtures.schedule_updated, 0);
  suite.check(
    "I3 payload ganda: konflik tercatat",
    (i3.tally.fixtures.schedule_conflict ?? 0) >= 1,
    `conflict=${i3.tally.fixtures.schedule_conflict}`,
  );
  suite.eq(
    "I3 alasan payload_time_conflict tercatat",
    i3.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "payload_time_conflict",
  );
  suite.eq("I3 katalog tetap 15:00 (tanpa write jadwal)", katalog(env3, FD6)?.utc_date, T15);
  suite.eq("I3 kanonik tetap 15:00", kanonik(env3, FD6)?.kickoff_utc, T15);
  const i3b = impor(env3);
  suite.eq("I3 replay payload ganda: tetap 0 koreksi", i3b.tally.fixtures.schedule_updated, 0);
  suite.eq("I3 replay: katalog tetap 15:00", katalog(env3, FD6)?.utc_date, T15);
  settleFixtureEnv(env3, suite.failedCount > 0);

  // I4 — Observasi identik ganda dalam satu payload di-dedupe.
  const env4 = buatEnv("kick-i4");
  tulisFixtures(env4, [csvRow("06/12/2026", "15:00"), csvRow("06/12/2026", "15:00")]);
  const i4 = impor(env4);
  suite.check("I4 dedupe: exit 0", i4.res.code === 0, i4.res.stderr.slice(0, 200));
  suite.eq("I4 dedupe: inserted = 1", i4.tally.fixtures.inserted, 1);
  suite.eq("I4 dedupe: duplikat tidak dihitung unchanged", i4.tally.fixtures.schedule_unchanged, 0);
  suite.eq("I4 dedupe: 0 konflik", i4.tally.fixtures.schedule_conflict, 0);
  suite.eq("I4 katalog 1 baris", jumlahBaris(env4, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  suite.eq("I4 kanonik 1 baris", jumlahBaris(env4, "thestats_dataset.db", "canonical_fixtures"), 1);
  settleFixtureEnv(env4, suite.failedCount > 0);

  // I5 — Warisan: baris fd_ lama TANPA alias. Perubahan jam saat UID
  // belum terbukti tetap ditahan; jam yang sama harus meregistrasi UID.
  const env5 = buatEnv("kick-i5");
  tulisDb(
    env5,
    "upcoming_fixtures.db",
    `INSERT INTO upcoming_fixtures (match_id, competition_id, competition_name, competition_country,
       utc_date, status, home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc)
     VALUES (?, 'E0', 'English Premier League', 'England', ?, 'scheduled',
       'tm_arsenal', 'Arsenal', 'tm_chelsea', 'Chelsea', '2026-11-19T00:00:00.000Z')`,
    [FD6, T15],
  );
  tulisFixtures(env5, [csvRow("06/12/2026", "18:00")]);
  const i5a = impor(env5);
  suite.eq(
    "I5 jam berubah + UID belum terbukti: ditahan (uid_unproven)",
    i5a.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "uid_unproven",
  );
  suite.eq("I5 katalog tetap 15:00", katalog(env5, FD6)?.utc_date, T15);
  suite.eq("I5 kanonik belum terbit", kanonik(env5, FD6), null);
  tulisFixtures(env5, [csvRow("06/12/2026", "15:00")]);
  const i5b = impor(env5);
  suite.check("I5 registrasi warisan: exit 0", i5b.res.code === 0, i5b.res.stderr.slice(0, 200));
  suite.eq("I5 registrasi warisan: 0 konflik", i5b.tally.fixtures.schedule_conflict, 0);
  const kanI5 = kanonik(env5, FD6);
  suite.check("I5 UID warisan teregistrasi lewat resolver", !!kanI5?.fixture_uid);
  suite.eq("I5 kanonik warisan: 15:00", kanI5?.kickoff_utc, T15);
  settleFixtureEnv(env5, suite.failedCount > 0);
}

// ===========================================================================
// J — Revisi PR #13 butir 3: pada tanggal WIB baru yang SEMPIT paket
// alias harus tetap menempel pada kartu (kickoff beku paket di luar
// jendela katalog), href kartu (id fd_) harus membuka Detail berisi
// analisis, dan satu UID banyak alias memilih paket deterministik.
// ===========================================================================
interface HasilDetail {
  found: boolean;
  pkg_id: number | null;
  pkg_match_id: string | null;
}

function probeDetail(env: FixtureEnv, matchId: string): HasilDetail {
  const res = runScript(env, "tests/helpers/koreksi-detail-probe.ts", [matchId]);
  const line = res.stdout.split("\n").find((l) => l.startsWith("PROBE_JSON "));
  if (!line) {
    throw new Error(`detail probe gagal (exit=${res.code}): ${res.stdout} ${res.stderr}`);
  }
  return JSON.parse(line.slice("PROBE_JSON ".length)) as HasilDetail;
}

function blokJ(): void {
  console.log("\n[J] adapter: paket alias di jendela sempit + tautan Detail + determinisme multi-alias");
  const env = buatEnv("kick-j");
  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  impor(env);
  const uidJ = kanonik(env, FD6)?.fixture_uid;
  suite.check("J0 baseline: UID ada", !!uidJ);
  tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET utc_date = ? WHERE match_id = ?", [T18, FD6]);
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('sportmonks', 'sm_999', ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uidJ],
  );
  const pkgId = tanamPaket(env, "sm_999", T15);

  const grup = (items: ItemJadwal[]) =>
    items.filter((i) => i.fixture_uid === uidJ || i.match_id === FD6 || i.match_id === "sm_999");
  const [w6, w7, lebar] = probeJadwal(env, [WIB_6DES, WIB_7DES, LEBAR]);
  suite.eq("J tanggal WIB lama: grup kosong", grup(w6).length, 0);
  const g7 = grup(w7);
  suite.eq("J rentang satu hari (WIB 7 Des): tepat satu baris", g7.length, 1);
  suite.eq("J rentang satu hari: jam katalog 18:00 UTC", g7[0]?.kickoff_utc, T18);
  suite.eq("J rentang satu hari: paket alias TETAP menempel", g7[0]?.package_id, pkgId);
  const gLebar = grup(lebar);
  suite.eq("J rentang lebar: tepat satu baris", gLebar.length, 1);
  suite.eq("J rentang lebar: jam katalog 18:00 UTC", gLebar[0]?.kickoff_utc, T18);
  suite.eq("J rentang lebar: paket alias menempel", gLebar[0]?.package_id, pkgId);

  // Ikuti href kartu Analisa: id pada kartu adalah id katalog fd_.
  const hrefId = g7[0]?.match_id;
  suite.eq("J href kartu memakai id katalog fd_", hrefId, FD6);
  const detail = probeDetail(env, hrefId ?? FD6);
  suite.check("J Detail dari href kartu: analisis DITEMUKAN", detail.found);
  suite.eq("J Detail membaca paket yang ditampilkan kartu", detail.pkg_id, pkgId);
  suite.eq("J Detail: paket milik alias sm_999", detail.pkg_match_id, "sm_999");

  // Satu UID, banyak alias berpaket: pilihan paket deterministik —
  // paket edisi terbaru (id terbesar) di antara alias terverifikasi,
  // konsisten antara kartu dan Detail, stabil antar-probe.
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('thestats', 'mt_777', ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [uidJ],
  );
  const pkgId2 = tanamPaket(env, "mt_777", T15);
  suite.check("J multi-alias: paket kedua terbit dengan id lebih besar", pkgId2 > pkgId);
  const grup2 = (items: ItemJadwal[]) =>
    items.filter(
      (i) => i.fixture_uid === uidJ || i.match_id === FD6 || i.match_id === "sm_999" || i.match_id === "mt_777",
    );
  const [w7a] = probeJadwal(env, [WIB_7DES]);
  const [w7b, lebar2] = probeJadwal(env, [WIB_7DES, LEBAR]);
  suite.eq("J multi-alias: rentang satu hari tepat satu baris", grup2(w7a).length, 1);
  suite.eq("J multi-alias: paket deterministik = edisi terbaru alias", grup2(w7a)[0]?.package_id, pkgId2);
  suite.eq("J multi-alias: probe ulang memberi paket yang sama", grup2(w7b)[0]?.package_id, pkgId2);
  suite.eq("J multi-alias: rentang lebar paket yang sama", grup2(lebar2)[0]?.package_id, pkgId2);
  const detail2 = probeDetail(env, FD6);
  suite.eq("J multi-alias: Detail konsisten dengan kartu", detail2.pkg_id, pkgId2);

  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// J2 — Revisi lanjutan PR #13 regresi 1: fixture berkatalog fd_ (18:00
// UTC) punya DUA alias sah berpaket — mt_777 dan sm_999. Kartu Analisa
// dan Detail harus memilih paket yang SAMA: paket ID persis lebih dulu,
// lalu ID paket tertinggi dari alias terverifikasi (aturan Detail).
// Kasus 1 urutan brief (mt_777 edisi lama, sm_999 edisi baru); kasus 2
// urutan alias terbalik (sm_999 edisi lama, mt_777 edisi baru).
// ===========================================================================
function blokJ2(): void {
  console.log("\n[J2] kartu vs Detail: paket yang sama untuk dua alias berpaket");

  const siapkan = (label: string): { env: FixtureEnv; uid: string } => {
    const env = buatEnv(label);
    tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
    impor(env);
    const uid = kanonik(env, FD6)?.fixture_uid;
    if (!uid) throw new Error(`J2 ${label}: UID baseline tidak ada`);
    tulisDb(env, "upcoming_fixtures.db", "UPDATE upcoming_fixtures SET utc_date = ? WHERE match_id = ?", [T18, FD6]);
    for (const [source, mid] of [
      ["sportmonks", "sm_999"],
      ["thestats", "mt_777"],
    ] as const) {
      tulisDb(
        env,
        "thestats_dataset.db",
        `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
         VALUES (?, ?, ?, 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
        [source, mid, uid],
      );
    }
    return { env, uid };
  };
  const grup = (items: ItemJadwal[], uid: string) =>
    items.filter(
      (i) => i.fixture_uid === uid || i.match_id === FD6 || i.match_id === "sm_999" || i.match_id === "mt_777",
    );

  // Kasus 1 — urutan brief: paket mt_777 terbit lebih dulu (edisi lama),
  // paket sm_999 sesudahnya (edisi terbaru).
  {
    const { env, uid } = siapkan("kick-j2");
    const pkgMt = tanamPaket(env, "mt_777", T15);
    const pkgSm = tanamPaket(env, "sm_999", T15);
    suite.check("J2 kasus 1: paket sm_999 adalah edisi terbaru", pkgSm > pkgMt);
    const [w7, lebar] = probeJadwal(env, [WIB_7DES, LEBAR]);
    suite.eq("J2 kasus 1: rentang satu hari tepat satu baris", grup(w7, uid).length, 1);
    suite.eq("J2 kasus 1: jam katalog 18:00 UTC", grup(w7, uid)[0]?.kickoff_utc, T18);
    suite.eq(
      "J2 kasus 1: kartu rentang satu hari memilih edisi terbaru (sm_999)",
      grup(w7, uid)[0]?.package_id,
      pkgSm,
    );
    suite.eq(
      "J2 kasus 1: kartu rentang lebar memilih paket yang sama",
      grup(lebar, uid)[0]?.package_id,
      pkgSm,
    );
    const det = probeDetail(env, FD6);
    suite.check("J2 kasus 1: Detail menemukan analisis", det.found);
    suite.eq("J2 kasus 1: Detail memilih paket yang sama dengan kartu", det.pkg_id, pkgSm);
    settleFixtureEnv(env, suite.failedCount > 0);
  }

  // Kasus 2 — urutan terbalik: paket sm_999 terbit lebih dulu (edisi
  // lama), paket mt_777 sesudahnya (edisi terbaru).
  {
    const { env, uid } = siapkan("kick-j3");
    const pkgSm = tanamPaket(env, "sm_999", T15);
    const pkgMt = tanamPaket(env, "mt_777", T15);
    suite.check("J2 kasus 2: paket mt_777 adalah edisi terbaru", pkgMt > pkgSm);
    const [w7, lebar] = probeJadwal(env, [WIB_7DES, LEBAR]);
    suite.eq("J2 kasus 2: rentang satu hari tepat satu baris", grup(w7, uid).length, 1);
    suite.eq(
      "J2 kasus 2: kartu rentang satu hari memilih edisi terbaru (mt_777)",
      grup(w7, uid)[0]?.package_id,
      pkgMt,
    );
    suite.eq(
      "J2 kasus 2: kartu rentang lebar memilih paket yang sama",
      grup(lebar, uid)[0]?.package_id,
      pkgMt,
    );
    const det = probeDetail(env, FD6);
    suite.check("J2 kasus 2: Detail menemukan analisis", det.found);
    suite.eq("J2 kasus 2: Detail memilih paket yang sama dengan kartu", det.pkg_id, pkgMt);
    settleFixtureEnv(env, suite.failedCount > 0);
  }
}

// ===========================================================================
// K — Revisi lanjutan PR #13 regresi 2: anchor sm_777 sudah terikat ke
// UID A (kickoff 15:00, id kanonik tim KOSONG — warisan pra-registry,
// tak terlihat oleh pencocokan kandidat resolver). Kandidat kanonik B
// (tim + kompetisi + tanggal sama, jam 18:00) adalah satu-satunya
// kandidat yang terlihat resolver untuk observasi fd_ 15:00. Bridge
// TIDAK boleh memindahkan anchor dari A, TIDAK boleh mengikat alias
// fd_ yang ambigu, dan harus mencatat penahanannya. Dua replay CSV
// 15:00 mempertahankan kanonik B di 18:00.
// ===========================================================================
function blokK(): void {
  console.log("\n[K] bridge: anchor terikat mempertahankan UID; kandidat lain menahan bridge");
  const env = buatEnv("kick-k");
  tanamKatalogSm(env, "sm_777", T15);
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO canonical_fixtures (fixture_uid, competition_id, season, home_cid, away_cid,
       home_name, away_name, kickoff_utc, kickoff_precision, state, created_at, updated_at)
     VALUES ('fx_anchor_a', 'E0', '2026-2027', NULL, NULL,
       'Arsenal', 'Chelsea', ?, 'exact', 'scheduled', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
    [T15],
  );
  tulisDb(
    env,
    "thestats_dataset.db",
    `INSERT INTO fixture_aliases (source, source_match_id, fixture_uid, match_basis, first_seen_utc, last_seen_utc)
     VALUES ('sportmonks', 'sm_777', 'fx_anchor_a', 'catalog_bridge', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`,
  );
  tanamKanonik(env, "fx_kandidat_b", T18, [["thestats", "mt_555"]]);

  tulisFixtures(env, [csvRow("06/12/2026", "15:00")]);
  const k1 = impor(env);
  suite.check("K1 bridge: exit 0", k1.res.code === 0, k1.res.stderr.slice(0, 200));
  suite.eq("K1 anchor sm_777 TETAP di UID A", aliasUid(env, "sportmonks", "sm_777"), "fx_anchor_a");
  suite.eq("K1 alias fd_ yang ambigu BELUM terikat", aliasUid(env, "football-data", FD6), null);
  suite.eq("K1 kickoff kanonik A tetap 15:00", kickoffUid(env, "fx_anchor_a"), T15);
  suite.eq("K1 kickoff kanonik B tetap 18:00", kickoffUid(env, "fx_kandidat_b"), T18);
  suite.check(
    "K1 bridge ditahan tercatat sebagai konflik",
    (k1.tally.fixtures.schedule_conflict ?? 0) >= 1,
    `conflict=${k1.tally.fixtures.schedule_conflict}`,
  );
  suite.eq(
    "K1 alasan bridge_uid_conflict tercatat",
    k1.tally.fixtures.schedule_events?.find((e) => e.source_match_id === FD6)?.reason,
    "bridge_uid_conflict",
  );

  const k2 = impor(env);
  suite.check("K2 replay: exit 0", k2.res.code === 0, k2.res.stderr.slice(0, 200));
  suite.eq("K2 replay: anchor sm_777 TETAP di UID A", aliasUid(env, "sportmonks", "sm_777"), "fx_anchor_a");
  suite.eq("K2 replay: alias fd_ tetap BELUM terikat", aliasUid(env, "football-data", FD6), null);
  suite.eq("K2 replay: kickoff kanonik A tetap 15:00", kickoffUid(env, "fx_anchor_a"), T15);
  suite.eq("K2 replay: kickoff kanonik B tetap 18:00", kickoffUid(env, "fx_kandidat_b"), T18);
  settleFixtureEnv(env, suite.failedCount > 0);
}

// ===========================================================================
// L — Revisi lanjutan PR #13 regresi 3: deduplikasi payload hanya
// membatasi penulisan JADWAL. Baris duplikat dengan waktu identik tetap
// meneruskan pembacaan odds ke anchor yang sudah aman (guard capture
// idempoten yang ada). Baris invalid ketat (18:00x) tidak ikut
// deduplikasi sehingga tidak menyingkirkan observasi sah 18:00.
// ===========================================================================
const csvRowTanpaOdds = (date: string, time: string) =>
  ["E0", date, time, "Arsenal", "Chelsea", "", "", "", "", "", ""].join(",");

function blokL(): void {
  console.log("\n[L] dedupe payload: odds baris duplikat tetap terbaca; baris invalid tak menyingkirkan yang sah");

  // L1/L2 — baris pertama tanpa odds, baris kedua odds valid.
  const env = buatEnv("kick-l");
  tulisFixtures(env, [csvRowTanpaOdds("06/12/2026", "18:00"), csvRow("06/12/2026", "18:00")]);
  const l1 = imporArg(env, ["--fixtures", "--odds"]);
  suite.check("L1 mode gabungan: exit 0", l1.res.code === 0, l1.res.stderr.slice(0, 200));
  suite.eq("L1 mode gabungan: fixtures inserted = 1", l1.tally.fixtures.inserted, 1);
  suite.eq("L1 katalog: 18:00 UTC", katalog(env, FD6)?.utc_date, T18);
  suite.eq("L1 katalog tetap 1 baris", jumlahBaris(env, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  suite.eq("L1 snapshot pra-laga dari baris duplikat = 1", jumlahPrematch(env, FD6), 1);

  const l2 = imporArg(env, ["--fixtures", "--odds"]);
  suite.check("L2 replay gabungan: exit 0", l2.res.code === 0, l2.res.stderr.slice(0, 200));
  suite.eq("L2 replay: snapshot tetap 1 (0 tambahan)", jumlahPrematch(env, FD6), 1);
  suite.eq("L2 replay: katalog tetap 1 baris", jumlahBaris(env, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  settleFixtureEnv(env, suite.failedCount > 0);

  // L3 — baris pertama invalid ketat (18:00x, tanpa odds), baris kedua
  // observasi sah 18:00 dengan odds valid.
  const env3 = buatEnv("kick-l3");
  tulisFixtures(env3, [csvRowTanpaOdds("06/12/2026", "18:00x"), csvRow("06/12/2026", "18:00")]);
  const l3 = imporArg(env3, ["--fixtures", "--odds"]);
  suite.check("L3 invalid+sah: exit 0", l3.res.code === 0, l3.res.stderr.slice(0, 200));
  suite.eq("L3 katalog: 18:00 UTC", katalog(env3, FD6)?.utc_date, T18);
  suite.eq("L3 katalog tetap 1 baris", jumlahBaris(env3, "upcoming_fixtures.db", "upcoming_fixtures"), 1);
  suite.eq("L3 snapshot pra-laga dari observasi sah = 1", jumlahPrematch(env3, FD6), 1);
  settleFixtureEnv(env3, suite.failedCount > 0);
}

async function main(): Promise<void> {
  blokA();
  blokB();
  blokC();
  blokD();
  blokE();
  blokF();
  blokG();
  blokH();
  blokI();
  blokJ();
  blokJ2();
  blokK();
  blokL();
  suite.finish();
}

main().catch((e) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
