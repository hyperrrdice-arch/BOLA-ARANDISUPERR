/**
 * SUITE ITEM 6 (Sprint A+B) — instrumentasi available_at / ingest_status.
 *
 * Memverifikasi pada DB fixture in-memory: skema aditif idempoten,
 * available_at terisi hanya untuk baris baru (historis tetap NULL —
 * tidak ada backfill), last_successful_ingest tercatat, statistik lag
 * p50/p95 terhitung dari baris ber-cap (null jujur saat kosong), dan
 * umur hasil per tim.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildCoreSchemas, createFixtureEnv, runScript, settleFixtureEnv, Suite, writeCsv } from "./helpers/fixture-env";
import {
  ensureIngestSchema,
  getIngestStatus,
  perTeamResultAge,
  recordIngestAttempt,
  recordSuccessfulIngest,
  resultLagStats,
} from "../lib/feeds/ingest-freshness";
import { loadCandidateManifest } from "../lib/quant/model-manifest";

const suite = new Suite("ingest-freshness (Item 6)");

const db = new DatabaseSync(":memory:");
db.exec(
  `CREATE TABLE matches (
     match_id TEXT PRIMARY KEY, competition_id TEXT NOT NULL, season TEXT NOT NULL,
     utc_date TEXT NOT NULL, status TEXT NOT NULL,
     home_team_id TEXT NOT NULL, away_team_id TEXT NOT NULL,
     home_score INTEGER, away_score INTEGER, referee_name TEXT,
     updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
   )`,
);
// Baris historis pra-instrumentasi.
db.prepare(
  "INSERT INTO matches (match_id, competition_id, season, utc_date, status, home_team_id, away_team_id, home_score, away_score) VALUES ('sm_old', 'sm:x', '2526', '2026-10-01T19:00:00Z', 'finished', 'T1', 'T2', 2, 1)",
).run();

ensureIngestSchema(db);
ensureIngestSchema(db); // idempoten — tidak boleh melempar / menggandakan kolom
const cols = db.prepare("PRAGMA table_info(matches)").all() as unknown as { name: string }[];
suite.eq("skema: tepat satu kolom available_at", cols.filter((c) => c.name === "available_at").length, 1);
const oldRow = db.prepare("SELECT available_at FROM matches WHERE match_id = 'sm_old'").get() as unknown as { available_at: string | null };
suite.eq("historis: available_at tetap NULL (tanpa backfill)", oldRow.available_at, null);

// Statistik lag saat belum ada baris ber-cap: null jujur.
suite.eq("lag kosong: {n:0, null, null}", resultLagStats(db), { n: 0, p50_hours: null, p95_hours: null });

// Baris baru pasca-instrumentasi dengan cap ketersediaan.
// Lag (jam): m1 = 26, m2 = 50, m3 = 74, m4 = 122 → p50 = indeks floor(0.5*4)=2 → 74; p95 = indeks 3 → 122.
const ins = db.prepare(
  "INSERT INTO matches (match_id, competition_id, season, utc_date, status, home_team_id, away_team_id, home_score, away_score, available_at) VALUES (?, 'fd:E0', '2627', ?, 'finished', ?, ?, 1, 0, ?)",
);
ins.run("fd_1", "2026-11-20T20:00:00Z", "T1", "T3", "2026-11-21T22:00:00Z");
ins.run("fd_2", "2026-11-20T20:00:00Z", "T2", "T3", "2026-11-22T22:00:00Z");
ins.run("fd_3", "2026-11-21T20:00:00Z", "T1", "T2", "2026-11-24T22:00:00Z");
ins.run("fd_4", "2026-11-19T20:00:00Z", "T3", "T1", "2026-11-24T22:00:00Z");
const lag = resultLagStats(db);
suite.eq("lag: n=4 (baris NULL tidak ikut)", lag.n, 4);
suite.check("lag: p50 = 74 jam", Math.abs((lag.p50_hours ?? -1) - 74) < 1e-6, `${lag.p50_hours}`);
suite.check("lag: p95 = 122 jam", Math.abs((lag.p95_hours ?? -1) - 122) < 1e-6, `${lag.p95_hours}`);

// Status ingest: attempt lalu success.
suite.eq("status awal: null", getIngestStatus(db, "football-data"), null);
recordIngestAttempt(db, "football-data", "2026-11-24T16:21:00Z");
suite.eq("attempt tercatat, success masih null", getIngestStatus(db, "football-data")?.last_successful_ingest_utc, null);
recordSuccessfulIngest(db, "football-data", "2026-11-24T16:21:05Z", "results_inserted=4");
const st = getIngestStatus(db, "football-data");
suite.eq("success tercatat", st?.last_successful_ingest_utc, "2026-11-24T16:21:05Z");
suite.eq("detail tercatat", st?.detail, "results_inserted=4");

// Umur hasil per tim pada now = 2026-11-25T20:00Z.
// Hasil terbaru: T1 → fd_3 2026-11-21T20:00 (96 jam); T2 → fd_3 juga (96 jam); T3 → fd_2 2026-11-20T20:00 (120 jam).
const ages = perTeamResultAge(db, "2026-11-25T20:00:00Z");
const ageOf = (t: string): number | undefined => ages.find((a) => a.team_id === t)?.age_hours;
suite.check("umur T3 = 120 jam (paling tua, urutan pertama)", Math.abs((ageOf("T3") ?? -1) - 120) < 1e-6 && ages[0].team_id === "T3", JSON.stringify(ages));
suite.check("umur T1 = 96 jam", Math.abs((ageOf("T1") ?? -1) - 96) < 1e-6, `${ageOf("T1")}`);

db.close();

async function testRefreshStorage(): Promise<void> {
  const env = createFixtureEnv("ingest-storage");
  fs.rmdirSync(env.tasksDir);
  const storage = path.join(env.root, "storage");
  const evaluation = path.join(env.root, "evaluation");
  const scriptEnv = { DB_DIR: storage, CALIBRATION_INPUT_DIR: evaluation };
  const cwd = process.cwd();
  const originalDbDir = process.env.DB_DIR;
  try {
    process.chdir(env.root);
    process.env.DB_DIR = storage;
    await buildCoreSchemas();
  } finally {
    process.chdir(cwd);
    if (originalDbDir === undefined) delete process.env.DB_DIR;
    else process.env.DB_DIR = originalDbDir;
  }

  const ds = new DatabaseSync(path.join(storage, "thestats_dataset.db"));
  const up = new DatabaseSync(path.join(storage, "upcoming_fixtures.db"));
  const seasonCsv = "mmz4281/2627/E0.csv";
  const resultHeader = "Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG";
  const fixtureHeader = "Div,Date,Time,HomeTeam,AwayTeam";
  const importFeed = (...args: string[]) =>
    runScript(env, "scripts/import-free-feed.ts", ["--divs=E0", ...args], scriptEnv);
  const readStatus = () => getIngestStatus(ds, "football-data");
  const count = (query: string) => ds.prepare(query).get()?.n;
  try {
    const missingResults = importFeed("--results");
    suite.check("CSV hasil hilang: exit gagal dan sumber disebut", missingResults.code !== 0 && missingResults.stderr.includes("E0.csv"), missingResults.stderr);
    suite.eq("CSV hasil hilang: belum ada cap sukses", readStatus()?.last_successful_ingest_utc, null);

    writeCsv(env, seasonCsv, `${resultHeader}\nE0,18/11/2026,15:00,Alpha Athletic,Beta Town,2,1\n`);
    const missingFixtures = importFeed();
    suite.check("fixtures.csv hilang: exit gagal", missingFixtures.code !== 0 && missingFixtures.stderr.includes("fixtures.csv"), missingFixtures.stderr);
    suite.eq("sumber wajib diperiksa sebelum menulis hasil", count("SELECT COUNT(*) AS n FROM matches"), 0);

    writeCsv(env, "fixtures.csv", `${fixtureHeader}\nE0,19/11/2026,16:00,Alpha Athletic,Beta Town\n`);
    const imported = importFeed();
    suite.check("impor CSV lokal tanpa tasks/: exit sukses", imported.code === 0, imported.stderr);
    suite.eq("hasil impor berada di DB_DIR", count("SELECT COUNT(*) AS n FROM matches"), 1);
    suite.eq("fixture impor berada di DB_DIR", up.prepare("SELECT COUNT(*) AS n FROM upcoming_fixtures").get()?.n, 1);
    suite.check("laporan berada di DB_DIR/reports", fs.existsSync(path.join(storage, "reports", "free-import-unmatched.json")));
    suite.check("impor tidak membutuhkan tasks/", !fs.existsSync(env.tasksDir));
    const firstSuccess = readStatus()?.last_successful_ingest_utc;
    suite.check("impor mencatat cap sukses", typeof firstSuccess === "string");

    const repeated = importFeed();
    suite.check("impor ulang sukses tanpa duplikat", repeated.code === 0 && repeated.stdout.includes("\"results_already_present\":1") && repeated.stdout.includes("\"fixtures_already_present\":1"), repeated.stderr);

    const priorStatus = readStatus();
    fs.rmSync(path.join(env.csvDir, "fixtures.csv"));
    const failedRetry = importFeed();
    suite.check("rerun dengan sumber hilang gagal", failedRetry.code !== 0, failedRetry.stderr);
    suite.eq("gagal ulang mempertahankan cap sukses", readStatus()?.last_successful_ingest_utc, priorStatus?.last_successful_ingest_utc);
    suite.check("gagal ulang tetap mencatat upaya", (readStatus()?.last_attempt_utc ?? "") > (priorStatus?.last_attempt_utc ?? ""));

    writeCsv(env, "fixtures.csv", "<html>service unavailable</html>\n");
    const invalid = importFeed("--fixtures");
    suite.check("respons tanpa header CSV yang sah gagal", invalid.code !== 0 && invalid.stderr.includes("Header CSV"), invalid.stderr);
    suite.eq("CSV invalid mempertahankan cap sukses", readStatus()?.last_successful_ingest_utc, priorStatus?.last_successful_ingest_utc);

    writeCsv(env, "fixtures.csv", `${fixtureHeader}\n`);
    const empty = importFeed("--fixtures");
    suite.check("CSV header-only sah meski nol perubahan", empty.code === 0 && empty.stdout.includes("\"fixtures_inserted\":0"), empty.stderr);
    suite.check("input sah tanpa perubahan menggeser cap sukses", (readStatus()?.last_successful_ingest_utc ?? "") > (priorStatus?.last_successful_ingest_utc ?? ""));

    const writeMarker = readStatus()?.last_successful_ingest_utc;
    ds.exec("CREATE TRIGGER fail_match_insert BEFORE INSERT ON matches BEGIN SELECT RAISE(ABORT, 'uji gagal tulis'); END");
    writeCsv(env, seasonCsv, `${resultHeader}\nE0,20/11/2026,15:00,Alpha Athletic,Beta Town,1,0\n`);
    const writeFailure = importFeed("--results");
    suite.check("gagal tulis DB: exit gagal", writeFailure.code !== 0 && writeFailure.stderr.includes("uji gagal tulis"), writeFailure.stderr);
    suite.eq("gagal tulis mempertahankan cap sukses", readStatus()?.last_successful_ingest_utc, writeMarker);
    ds.exec("DROP TRIGGER fail_match_insert");

    const writeJson = (dir: string, file: string, value: unknown) =>
      fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
    fs.mkdirSync(evaluation);
    writeJson(evaluation, "cup-oos.json", { competitions: { "sm:2": { status: "partial", coverage: 0.6, reason: "fixture OOS" } } });
    writeJson(evaluation, "tier-table.json", [{ league_id: "sm:8", tier: "A" }]);
    writeJson(evaluation, "oos-gate.json", { "sm:8": { heldout_logloss: 2, naive_logloss: 1, n: 30 } });
    writeJson(env.dataDir, "league-canonical.json", { leagues: [
      { canonical_id: "sm:8", name: "Premier League", country: "England", aliases: [{ system: "sportmonks", id: "sm:8" }], fits: [{ system: "sportmonks", ratings_key: "SM8" }] },
      { canonical_id: "sm:2", name: "European Cup", country: "Europe", aliases: [], fits: [] },
    ] });
    writeJson(env.dataDir, "calibrated_ratings.json", { version: "fixture", compiledAt: "2026-11-01", leagues: {} });
    const calibrateRatings = () => runScript(env, "scripts/calibrate-ratings.ts", [], scriptEnv);
    const csvOnly = calibrateRatings();
    suite.check("kalibrasi instalasi CSV tanpa katalog berhasil", csvOnly.code === 0, csvOnly.stderr);
    suite.eq("kalibrasi tidak membuat katalog", up.prepare("SELECT name FROM sqlite_schema WHERE name = 'competition_catalog'").get(), undefined);
    suite.eq("kalibrasi tidak membuat fit Sportmonks palsu", count("SELECT COUNT(*) AS n FROM league_calibration WHERE source = 'sportmonks-fit'"), 0);

    up.exec("CREATE TABLE competition_catalog (competition_id TEXT)");
    const brokenCatalog = calibrateRatings();
    suite.check("skema katalog rusak tetap dilaporkan", brokenCatalog.code !== 0 && brokenCatalog.stderr.includes("no such column"), brokenCatalog.stderr);
    up.exec("DROP TABLE competition_catalog");
    up.exec("CREATE TABLE competition_catalog (competition_id TEXT, name TEXT, country TEXT)");
    up.exec("INSERT INTO competition_catalog VALUES ('sm:8', 'Premier League', 'England')");
    const teams = ["t1", "t2", "t3", "t4"];
    for (const id of teams) ds.prepare("INSERT INTO teams (team_id, name) VALUES (?, ?)").run(id, `Fixture ${id}`);
    const insertMatch = ds.prepare(`INSERT INTO matches
      (match_id, competition_id, season, utc_date, status, home_team_id, away_team_id, home_score, away_score)
      VALUES (?, ?, '2026-2027', ?, 'finished', ?, ?, 2, 1)`);
    for (let i = 0; i < 32; i++) {
      const date = new Date(Date.UTC(2026, 9, i + 1)).toISOString();
      insertMatch.run(`domestic-${i}`, "sm:8", date, teams[i % 4], teams[(i + 1) % 4]);
    }
    insertMatch.run("cup-fixture", "sm:2", "2026-11-22T19:00:00.000Z", teams[0], teams[1]);

    const calibrate = calibrateRatings();
    suite.check("kalibrasi dari data/ berisi JSON saja", calibrate.code === 0, calibrate.stderr);
    const league = ds.prepare("SELECT tier, notes FROM league_calibration WHERE league_id = 'sm:8'").get();
    suite.eq("kalibrasi membaca tier dari direktori evaluasi", league?.tier, "A");
    suite.check("kalibrasi membaca gerbang OOS", String(league?.notes).includes("Gerbang OOS gagal"), String(league?.notes));

    function checkOffsets(scenario: string): void {
      const fit = runScript(env, "scripts/fit-global-offsets.ts", [], scriptEnv);
      suite.check(`${scenario}: fit membaca hasil dan nama tim DB_DIR`, fit.code === 0 && fit.stdout.includes("jangkar=1 teridentifikasi=1"), fit.stderr + fit.stdout);
      suite.eq(`${scenario}: status cup dari input evaluasi`, ds.prepare("SELECT status FROM league_calibration WHERE league_id = 'sm:2'").get()?.status, "partial");
      suite.eq(`${scenario}: jendela manifest dari DB_DIR`, loadCandidateManifest(env.dataDir).training.window.end, "2026-11-22");
    }
    checkOffsets("data/ hanya JSON");
    const stalePath = path.join(env.dataDir, "thestats_dataset.db");
    const stale = new DatabaseSync(stalePath);
    stale.exec("CREATE TABLE teams (team_id TEXT, name TEXT); CREATE TABLE matches (utc_date TEXT, status TEXT, home_score INTEGER, away_score INTEGER)");
    stale.exec("INSERT INTO matches VALUES ('2020-01-01', 'finished', 1, 0)");
    stale.close();
    const staleBytes = fs.readFileSync(stalePath);
    checkOffsets("data/ memuat DB lama");
    suite.check("DB lama tidak ditulis", fs.readFileSync(stalePath).equals(staleBytes));
  } finally {
    ds.close();
    up.close();
  }
  settleFixtureEnv(env, suite.failedCount > 0);
}

testRefreshStorage().then(() => suite.finish()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
