/**
 * IMPORT FEED GRATIS football-data.co.uk → store lokal (mode tanpa Sportmonks).
 *
 * Desain: tasks/free-feed-research.md (§A, §D). Mengisi:
 *  - Hasil musim berjalan (22 divisi)      → dataset.matches (+ teams fd_ baru)
 *  - Telemetri gol/tembakan/xG hasil fd    → dataset.team_match_logs
 *    (source='football-data' — filter saji source='sportmonks' TIDAK diubah;
 *    baris fd adalah arsip hasil + sumber odds closing, bukan telemetri saji)
 *  - Odds closing tiap hasil               → dataset.match_odds_history
 *    (source='football-data', capture_kind='closing'; Pinnacle closing
 *    didahulukan, Bet365 closing hanya bila Pinnacle absen — label jujur)
 *  - Fixture dari fixtures.csv (22 divisi) → upcoming_fixtures (id fd_*)
 *  - Odds pra-laga fixture                 → match_odds_history
 *    (capture_kind='fd-prematch', envelope books Pinnacle/Bet365 terpisah)
 *
 * Anti-duplikasi laga fisik: sebelum insert, laga dijembatani terhadap
 * store yang ada (tanggal UTC + nama home/away ternormalisasi). Laga yang
 * sudah ada sebagai sm_/mt_ TIDAK diduplikasi; id yang ada menjadi jangkar
 * odds-nya.
 *
 * Resolusi tim: nama CSV → baris teams yang ada lewat normalizeTeamName +
 * TEAM_NAME_ALIASES (lib/quant/team-normalizer.ts — satu-satunya normalizer),
 * lalu REGISTRY PAKEM (lib/quant/team-identity.ts — alias yang diputuskan
 * di data/team-canonical.json, mis. "KV Mechelen" → Mechelen sm:2938).
 * Masih tak ter-resolve → id fd_<slug>; untuk HASIL dibuatkan baris
 * teams-nya, untuk FIXTURE tidak; baris fd_ baru terdaftar otomatis ke
 * registry pada build berikutnya (build-team-canonical di rantai
 * refresh). Semua yang tak ter-resolve masuk laporan
 * tasks/free-import-unmatched.json — tidak ada tebakan fuzzy di luar itu.
 *
 * Idempoten: re-run memasukkan 0 baris baru di semua tabel.
 *
 * Pakai:
 *   npx tsx scripts/import-free-feed.ts [--results --odds --fixtures]
 *                                       [--season=2627] [--divs=E0,SP1] [--dry-run]
 *   (tanpa flag bagian = semua bagian jalan)
 */
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import {
  FD_DIVISIONS,
  fetchSeasonCsv,
  fetchFixturesCsv,
  toResultRow,
  toFixtureRow,
  preMatchBooks,
  closingBook,
  hasBothClosingBooks,
  strictFixtureKickoffUtc,
  teamSlug,
  yyyymmdd,
  type FdRawRow,
} from "../lib/feeds/football-data";
import { normalizeTeamName } from "../lib/quant/team-normalizer";
import { getCanonicalBySourceId } from "../lib/quant/league-identity";
import {
  canonicalIdForTeamId,
  canonicalIdForTeamName,
  memberIdsForCanonical,
} from "../lib/quant/team-identity";
import {
  applyResultObservation,
  ensureIdentitySchema,
  getAliasesForUid,
  getFixtureByUid,
  getUidForAlias,
  identityTablesExist,
  linkAlias,
  normalizeMatchStatus,
  resolveFixtureIdentity,
  sourceOfMatchId,
  type ObservationOutcome,
} from "../lib/identity/fixture-resolver";
import {
  INGEST_SOURCE_FOOTBALL_DATA,
  ensureIngestSchema,
  recordIngestAttempt,
  recordSuccessfulIngest,
} from "../lib/feeds/ingest-freshness";
import { dbPath } from "../lib/db/paths";

const args = process.argv.slice(2);
const argVal = (k: string): string | null => {
  const hit = args.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.split("=")[1] : null;
};
const anyPartFlag = args.includes("--results") || args.includes("--odds") || args.includes("--fixtures");
const DO_RESULTS = !anyPartFlag || args.includes("--results");
const DO_ODDS = !anyPartFlag || args.includes("--odds");
const DO_FIXTURES = !anyPartFlag || args.includes("--fixtures");
const DRY_RUN = args.includes("--dry-run");
const SEASON_CODE = argVal("season") ?? "2627";
const SEASON_LABEL = `${2000 + Number(SEASON_CODE.slice(0, 2))}-${2000 + Number(SEASON_CODE.slice(0, 2)) + 1}`;
const DIVS = (argVal("divs") ?? FD_DIVISIONS.map((d) => d.code).join(","))
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter((c) => FD_DIVISIONS.some((d) => d.code === c));

const nowIso = new Date().toISOString();
const todayUtc = nowIso.slice(0, 10);

function dataPath(file: string): string {
  return dbPath(file);
}

interface UnmatchedTeam {
  csv_name: string;
  normalized: string;
  team_id: string;
  div: string;
  context: "result" | "fixture";
  team_row_created: boolean;
}

interface DivSummary {
  div: string;
  rows_parsed: number;
  results_inserted: number;
  results_bridged: number;
  results_already_present: number;
  rows_skipped_invalid: number;
  telemetry_rows: number;
  closing_odds_written: number;
  closing_odds_skipped_existing: number;
  closing_pinnacle_preferred: number;
  rows_without_closing_odds: number;
}

async function main() {
  if (DIVS.length === 0) {
    console.error("Tidak ada divisi valid yang dipilih.");
    process.exit(1);
  }
  console.log(
    `Import feed gratis: musim ${SEASON_CODE} (${SEASON_LABEL}), divisi ${DIVS.join(",")}` +
      `, bagian: results=${DO_RESULTS} odds=${DO_ODDS} fixtures=${DO_FIXTURES}${DRY_RUN ? " [DRY-RUN]" : ""}`,
  );

  const ds = new DatabaseSync(dataPath("thestats_dataset.db"));
  ds.exec("PRAGMA journal_mode = WAL;");
  ds.exec("PRAGMA busy_timeout = 60000;");
  const up = new DatabaseSync(dataPath("upcoming_fixtures.db"));
  up.exec("PRAGMA journal_mode = WAL;");
  up.exec("PRAGMA busy_timeout = 60000;");
  // Store identitas persisten (K1) hidup di dataset; skema aditif +
  // idempoten, dibuat sebelum jalur hasil/fixture menulis apa pun.
  if (!DRY_RUN) ensureIdentitySchema(ds);
  // Instrumentasi kesegaran (Item 6): skema aditif available_at +
  // ingest_status; upaya ingest dicatat di awal, keberhasilan di akhir.
  if (!DRY_RUN) {
    ensureIngestSchema(ds);
    recordIngestAttempt(ds, INGEST_SOURCE_FOOTBALL_DATA, nowIso);
  }

  // --- Peta resolusi tim: nama ternormalisasi → team_id yang ada.
  const teamRows = ds.prepare("SELECT team_id, name FROM teams").all() as unknown as {
    team_id: string;
    name: string;
  }[];
  const teamIdByNorm = new Map<string, string>();
  const teamNameById = new Map<string, string>();
  for (const t of teamRows) {
    teamNameById.set(t.team_id, t.name);
    const key = normalizeTeamName(t.name);
    if (!teamIdByNorm.has(key)) teamIdByNorm.set(key, t.team_id);
  }

  const unmatched: UnmatchedTeam[] = [];
  const unmatchedSeen = new Set<string>();
  let registryResolved = 0;
  const resolveTeam = (
    csvName: string,
    div: string,
    context: "result" | "fixture",
  ): { teamId: string; resolved: boolean; normalized: string } => {
    const normalized = normalizeTeamName(csvName);
    const hit = teamIdByNorm.get(normalized);
    if (hit) return { teamId: hit, resolved: true, normalized };
    // Registry pakem: nama/alias yang sudah diputuskan pemiliknya di
    // data/team-canonical.json mengikat ke tim kanonik; id yang dipakai
    // = anggota kanonik yang benar-benar punya baris teams (jangkar
    // sm:<id> didahulukan). Kanonik tanpa baris teams → jatuh ke fd_.
    const canonicalId = canonicalIdForTeamName(csvName) ?? canonicalIdForTeamName(normalized);
    if (canonicalId) {
      const members = memberIdsForCanonical(canonicalId).filter((id) => teamNameById.has(id));
      const anchor = canonicalId.startsWith("sm:") ? canonicalId.slice(3) : null;
      const pick = (anchor && members.includes(anchor) ? anchor : members[0]) ?? null;
      if (pick) {
        registryResolved += 1;
        return { teamId: pick, resolved: true, normalized };
      }
    }
    const teamId = `fd_${teamSlug(normalized)}`;
    const seenKey = `${teamId}|${context}`;
    if (!unmatchedSeen.has(seenKey)) {
      unmatchedSeen.add(seenKey);
      unmatched.push({
        csv_name: csvName,
        normalized,
        team_id: teamId,
        div,
        context,
        team_row_created: false,
      });
    }
    return { teamId, resolved: false, normalized };
  };

  // --- Indeks jembatan laga fisik yang sudah ada.
  const bridgeKey = (date10: string, homeNorm: string, awayNorm: string) =>
    `${date10}|${homeNorm}|${awayNorm}`;
  const existingMatchByKey = new Map<string, string>();
  {
    const rows = ds
      .prepare(
        `SELECT m.match_id AS match_id, m.utc_date AS utc_date,
                ht.name AS home_name, at.name AS away_name
         FROM matches m
         JOIN teams ht ON ht.team_id = m.home_team_id
         JOIN teams at ON at.team_id = m.away_team_id`,
      )
      .all() as unknown as { match_id: string; utc_date: string; home_name: string; away_name: string }[];
    for (const r of rows) {
      const key = bridgeKey(r.utc_date.slice(0, 10), normalizeTeamName(r.home_name), normalizeTeamName(r.away_name));
      if (!existingMatchByKey.has(key)) existingMatchByKey.set(key, r.match_id);
    }
  }
  const existingFixtureByKey = new Map<string, string>();
  const existingFixtureIds = new Set<string>();
  {
    const rows = up
      .prepare("SELECT match_id, utc_date, home_team_name, away_team_name FROM upcoming_fixtures")
      .all() as unknown as {
      match_id: string;
      utc_date: string;
      home_team_name: string | null;
      away_team_name: string | null;
    }[];
    for (const r of rows) {
      existingFixtureIds.add(r.match_id);
      if (r.home_team_name && r.away_team_name) {
        const key = bridgeKey(
          r.utc_date.slice(0, 10),
          normalizeTeamName(r.home_team_name),
          normalizeTeamName(r.away_team_name),
        );
        if (!existingFixtureByKey.has(key)) existingFixtureByKey.set(key, r.match_id);
      }
    }
  }
  const existingMatchIds = new Set(
    (ds.prepare("SELECT match_id FROM matches").all() as unknown as { match_id: string }[]).map((r) => r.match_id),
  );

  // --- Prepared statements.
  const insTeam = ds.prepare(
    "INSERT OR IGNORE INTO teams (team_id, name, short_name, country, stadium, updated_at) VALUES (?, ?, NULL, ?, NULL, ?)",
  );
  const insMatch = ds.prepare(
    `INSERT OR IGNORE INTO matches (match_id, competition_id, season, utc_date, status, home_team_id, away_team_id, home_score, away_score, referee_name, updated_at, available_at)
     VALUES (?, ?, ?, ?, 'finished', ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insLog = ds.prepare(
    `INSERT OR IGNORE INTO team_match_logs (
       log_id, match_id, team_id, opponent_id, venue, match_date, season, result,
       goals_for, goals_against, xg_for, xg_against,
       shots_for, shots_against, shots_on_target_for, shots_on_target_against,
       created_at, source, xg_source
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // OR IGNORE wajib: kunci unik tabel adalah (match_id, captured_utc) dan semua
  // baris satu run berbagi cap waktu yang sama (nowIso), sementara penjaga di
  // bawah memilah per capture_kind — baris kedua untuk match yang sama bisa
  // lolos penjaga tapi nabrak kunci unik dan membunuh run (kejadian 2026-11-05).
  const insOdds = ds.prepare(
    `INSERT OR IGNORE INTO match_odds_history (match_id, captured_utc, payload_json, has_odds, source, capture_kind)
     VALUES (?, ?, ?, 1, 'football-data', ?)`,
  );
  const hasClosing = ds.prepare(
    "SELECT 1 AS x FROM match_odds_history WHERE match_id = ? AND source = 'football-data' AND capture_kind = 'closing' LIMIT 1",
  );
  const hasPrematchToday = ds.prepare(
    "SELECT 1 AS x FROM match_odds_history WHERE match_id = ? AND source = 'football-data' AND capture_kind = 'fd-prematch' AND substr(captured_utc, 1, 10) = ? LIMIT 1",
  );
  const insFixture = up.prepare(
    `INSERT OR IGNORE INTO upcoming_fixtures (
       match_id, competition_id, competition_name, competition_country, utc_date, status,
       home_team_id, home_team_name, away_team_id, away_team_name, fetched_utc
     ) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?)`,
  );
  const getMatchRow = ds.prepare(
    `SELECT competition_id, season, utc_date, home_team_id, away_team_id
     FROM matches WHERE match_id = ?`,
  );
  // Upsert telemetri untuk jalur jembatan/koreksi: baris log fd milik
  // jangkar ditulis/diperbarui dengan skor observasi terbaru (log_id
  // deterministik per jangkar+sisi, skema sama seperti jalur insert).
  const upsertLog = ds.prepare(
    `INSERT INTO team_match_logs (
       log_id, match_id, team_id, opponent_id, venue, match_date, season, result,
       goals_for, goals_against, xg_for, xg_against,
       shots_for, shots_against, shots_on_target_for, shots_on_target_against,
       created_at, source, xg_source
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(log_id) DO UPDATE SET
       goals_for = excluded.goals_for, goals_against = excluded.goals_against,
       result = excluded.result,
       xg_for = excluded.xg_for, xg_against = excluded.xg_against,
       shots_for = excluded.shots_for, shots_against = excluded.shots_against,
       shots_on_target_for = excluded.shots_on_target_for,
       shots_on_target_against = excluded.shots_on_target_against,
       xg_source = excluded.xg_source`,
  );

  type FdResult = NonNullable<ReturnType<typeof toResultRow>>;
  const cidOf = (teamId: string): string => canonicalIdForTeamId(teamId) ?? teamId;

  /** Tulis 2 baris telemetri sisi tim untuk jangkar (insert maupun jembatan). */
  const writeTelemetryLogs = (
    anchorId: string,
    row: FdResult,
    homeTeamId: string,
    awayTeamId: string,
  ): void => {
    const sides = [
      { team: homeTeamId, opp: awayTeamId, venue: "HOME", gf: row.homeGoals, ga: row.awayGoals, xgF: row.homeXg, xgA: row.awayXg, shF: row.homeShots, shA: row.awayShots, stF: row.homeShotsOnTarget, stA: row.awayShotsOnTarget },
      { team: awayTeamId, opp: homeTeamId, venue: "AWAY", gf: row.awayGoals, ga: row.homeGoals, xgF: row.awayXg, xgA: row.homeXg, shF: row.awayShots, shA: row.homeShots, stF: row.awayShotsOnTarget, stA: row.homeShotsOnTarget },
    ];
    for (const s of sides) {
      const result = s.gf > s.ga ? "W" : s.gf < s.ga ? "L" : "D";
      const hasXg = s.xgF !== null && s.xgA !== null;
      upsertLog.run(
        `fdlog_${anchorId}_${s.venue === "HOME" ? "h" : "a"}`,
        anchorId, s.team, s.opp, s.venue, row.kickoffUtc.slice(0, 10), SEASON_LABEL, result,
        s.gf, s.ga, s.xgF, s.xgA, s.shF, s.shA, s.stF, s.stA,
        nowIso, "football-data", hasXg ? "football-data" : null,
      );
    }
  };

  /**
   * Daftarkan hasil ke store identitas (K1): resolusi UID dari baris
   * jangkar dataset + observasi hasil final. Id fd hasil ditautkan ke UID
   * yang sama bila jangkarnya baris sumber lain. Mengembalikan outcome
   * observasi (null saat dry-run / identitas ambigu — data hasil tetap
   * tertulis, tautan identitasnya masuk antrean peninjauan).
   */
  const registerResultIdentity = (
    anchorId: string,
    fdId: string,
    row: FdResult,
  ): ObservationOutcome | null => {
    if (DRY_RUN) return null;
    const anchor = getMatchRow.get(anchorId) as
      | { competition_id: string; season: string; utc_date: string; home_team_id: string; away_team_id: string }
      | undefined;
    if (!anchor) return null;
    const resolved = resolveFixtureIdentity(
      ds,
      {
        source: sourceOfMatchId(anchorId),
        sourceMatchId: anchorId,
        competitionId: anchor.competition_id,
        season: anchor.season,
        homeCid: cidOf(anchor.home_team_id),
        awayCid: cidOf(anchor.away_team_id),
        homeName: teamNameById.get(anchor.home_team_id) ?? null,
        awayName: teamNameById.get(anchor.away_team_id) ?? null,
        kickoffUtc: anchor.utc_date,
        kickoffPrecision: "exact",
      },
      nowIso,
    );
    if (resolved.kind === "ambiguous") return null;
    const uid = resolved.fixtureUid;
    if (fdId !== anchorId) linkAlias(ds, uid, "football-data", fdId, "result_bridge", nowIso);
    return applyResultObservation(ds, {
      fixtureUid: uid,
      anchorMatchId: anchorId,
      statusRaw: "finished",
      homeScore: row.homeGoals,
      awayScore: row.awayGoals,
      source: "football-data",
      observedAt: nowIso,
    });
  };

  /**
   * Daftarkan fixture katalog ke store identitas: id fd fixture dan (bila
   * terjembatani) id katalog jangkarnya berbagi satu UID.
   */
  const registerFixtureIdentity = (
    fdId: string,
    anchorCatalogId: string | null,
    div: string,
    row: NonNullable<ReturnType<typeof toFixtureRow>>,
    homeTeamId: string,
    awayTeamId: string,
  ): void => {
    if (DRY_RUN) return;
    const resolved = resolveFixtureIdentity(
      ds,
      {
        source: "football-data",
        sourceMatchId: fdId,
        competitionId: div,
        season: SEASON_LABEL,
        homeCid: cidOf(homeTeamId),
        awayCid: cidOf(awayTeamId),
        homeName: row.homeTeam,
        awayName: row.awayTeam,
        kickoffUtc: row.kickoffUtc,
        kickoffPrecision: "exact",
      },
      nowIso,
    );
    if (resolved.kind === "ambiguous") return;
    if (anchorCatalogId && anchorCatalogId !== fdId) {
      // Anchor yang SUDAH terbukti di UID lain tidak pernah dipindahkan
      // oleh registrasi ini (revisi lanjutan PR #13 regresi 2): tautan
      // anchor hanya ditulis bila anchor belum terikat, atau UID hasil
      // resolver persis UID anchor yang sudah terbukti. Guard bridge di
      // loop utama menahan kasus bertentangan lebih dulu dengan alasan
      // tercatat; pemeriksaan di sini pagar terakhir semua pemanggil.
      const anchorUidExisting = identityTablesExist(ds)
        ? getUidForAlias(ds, sourceOfMatchId(anchorCatalogId), anchorCatalogId)
        : null;
      if (!anchorUidExisting || anchorUidExisting === resolved.fixtureUid) {
        linkAlias(ds, resolved.fixtureUid, sourceOfMatchId(anchorCatalogId), anchorCatalogId, "catalog_bridge", nowIso);
      }
    }
  };

  const fdKeyFor = (prefix: string, div: string, kickoffUtc: string, homeNorm: string, awayNorm: string) =>
    `${prefix}_${div}_${yyyymmdd(kickoffUtc)}_${teamSlug(homeNorm)}_${teamSlug(awayNorm)}`;

  const summaries: DivSummary[] = [];
  const totals = {
    results_inserted: 0,
    results_bridged: 0,
    results_already_present: 0,
    telemetry_rows: 0,
    closing_odds_written: 0,
    fixtures_inserted: 0,
    fixtures_bridged: 0,
    fixtures_already_present: 0,
    prematch_odds_written: 0,
    prematch_odds_skipped_today: 0,
  };

  // ================= HASIL + ODDS CLOSING =================
  if (DO_RESULTS || DO_ODDS) {
    for (const div of DIVS) {
      const sum: DivSummary = {
        div,
        rows_parsed: 0,
        results_inserted: 0,
        results_bridged: 0,
        results_already_present: 0,
        rows_skipped_invalid: 0,
        telemetry_rows: 0,
        closing_odds_written: 0,
        closing_odds_skipped_existing: 0,
        closing_pinnacle_preferred: 0,
        rows_without_closing_odds: 0,
      };
      const rawRows = await fetchSeasonCsv(div, SEASON_CODE);
      if (rawRows === null) {
        console.log(`[${div}] file musim tidak ditemukan (404) — dilewati.`);
        summaries.push(sum);
        continue;
      }
      const canonical = getCanonicalBySourceId(div);
      const country = canonical?.country ?? FD_DIVISIONS.find((d) => d.code === div)?.country ?? null;

      if (!DRY_RUN) ds.prepare("BEGIN").run();
      try {
        for (const raw of rawRows) {
          if ((raw["Div"] ?? "").toUpperCase() !== div) continue;
          const row = toResultRow(raw);
          if (!row) {
            sum.rows_skipped_invalid++;
            continue;
          }
          sum.rows_parsed++;
          const home = resolveTeam(row.homeTeam, div, "result");
          const away = resolveTeam(row.awayTeam, div, "result");
          const fdId = fdKeyFor("fd", div, row.kickoffUtc, home.normalized, away.normalized);
          const bKey = bridgeKey(row.kickoffUtc.slice(0, 10), home.normalized, away.normalized);

          let anchorId = fdId;
          let insertedHere = false;
          if (DO_RESULTS) {
            if (existingMatchIds.has(fdId)) {
              sum.results_already_present++;
              // Konvergensi identitas: baris fd lama (pra-K1) yang belum
              // terdaftar tetap ditautkan + observasinya dicatat sekali.
              registerResultIdentity(fdId, fdId, row);
            } else if (existingMatchByKey.has(bKey)) {
              anchorId = existingMatchByKey.get(bKey) as string;
              // Jembatan K1: hasil TIDAK lagi berhenti sebagai hitungan —
              // observasi menulis skor+status final ke baris jangkar yang
              // sudah ada (mis. sm_902 'scheduled'), mencatat revisi, dan
              // menautkan id fd ke UID yang sama.
              const outcome = registerResultIdentity(anchorId, fdId, row);
              if (outcome && outcome.action === "duplicate") {
                sum.results_already_present++;
              } else {
                sum.results_bridged++;
                if (outcome && (outcome.action === "applied" || outcome.action === "corrected")) {
                  const anchor = getMatchRow.get(anchorId) as
                    | { home_team_id: string; away_team_id: string }
                    | undefined;
                  if (anchor && !DRY_RUN) {
                    writeTelemetryLogs(anchorId, row, anchor.home_team_id, anchor.away_team_id);
                    if (outcome.action === "applied") sum.telemetry_rows += 2;
                  }
                }
              }
            } else {
              // Tim fd_ baru dari hasil: buat baris teams-nya (nama CSV apa adanya).
              for (const side of [
                { r: home, csv: row.homeTeam },
                { r: away, csv: row.awayTeam },
              ]) {
                if (!side.r.resolved) {
                  if (!DRY_RUN) insTeam.run(side.r.teamId, side.csv, country, nowIso);
                  teamIdByNorm.set(side.r.normalized, side.r.teamId);
                  teamNameById.set(side.r.teamId, side.csv);
                  const entry = unmatched.find((u) => u.team_id === side.r.teamId && u.context === "result");
                  if (entry) entry.team_row_created = true;
                }
              }
              if (!DRY_RUN) {
                insMatch.run(
                  fdId, div, SEASON_LABEL, row.kickoffUtc,
                  home.teamId, away.teamId, row.homeGoals, row.awayGoals, row.referee, nowIso,
                  // available_at (Item 6): cap saat hasil ini PERTAMA masuk
                  // store lokal. INSERT OR IGNORE → baris lama tak berubah;
                  // baris historis tetap NULL (tidak direka).
                  nowIso,
                );
                // Telemetri: 2 baris, hanya untuk match yang barusan di-insert.
                const sides = [
                  { team: home.teamId, opp: away.teamId, venue: "HOME", gf: row.homeGoals, ga: row.awayGoals, xgF: row.homeXg, xgA: row.awayXg, shF: row.homeShots, shA: row.awayShots, stF: row.homeShotsOnTarget, stA: row.awayShotsOnTarget },
                  { team: away.teamId, opp: home.teamId, venue: "AWAY", gf: row.awayGoals, ga: row.homeGoals, xgF: row.awayXg, xgA: row.homeXg, shF: row.awayShots, shA: row.homeShots, stF: row.awayShotsOnTarget, stA: row.homeShotsOnTarget },
                ];
                for (const s of sides) {
                  const result = s.gf > s.ga ? "W" : s.gf < s.ga ? "L" : "D";
                  const hasXg = s.xgF !== null && s.xgA !== null;
                  insLog.run(
                    `fdlog_${fdId}_${s.venue === "HOME" ? "h" : "a"}`,
                    fdId, s.team, s.opp, s.venue, row.kickoffUtc.slice(0, 10), SEASON_LABEL, result,
                    s.gf, s.ga, s.xgF, s.xgA, s.shF, s.shA, s.stF, s.stA,
                    nowIso, "football-data", hasXg ? "football-data" : null,
                  );
                  sum.telemetry_rows++;
                }
              } else {
                sum.telemetry_rows += 2;
              }
              existingMatchIds.add(fdId);
              existingMatchByKey.set(bKey, fdId);
              sum.results_inserted++;
              insertedHere = true;
              registerResultIdentity(fdId, fdId, row);
            }
          } else if (existingMatchByKey.has(bKey)) {
            anchorId = existingMatchByKey.get(bKey) as string;
          }
          void insertedHere;

          // Odds closing untuk SETIAP baris hasil ter-parse (jangkar = id bridged bila ada).
          if (DO_ODDS) {
            const book = closingBook(raw as FdRawRow);
            if (!book) {
              sum.rows_without_closing_odds++;
            } else if (hasClosing.get(anchorId)) {
              sum.closing_odds_skipped_existing++;
            } else {
              if (hasBothClosingBooks(raw as FdRawRow)) sum.closing_pinnacle_preferred++;
              const payload = JSON.stringify({
                source: "football-data",
                kind: "closing",
                bookmaker: book.bookmaker,
                "1x2": { home: book.h, draw: book.d, away: book.a },
                ou25:
                  book.ou25Over != null && book.ou25Under != null
                    ? { over: book.ou25Over, under: book.ou25Under }
                    : null,
                kickoff_utc: row.kickoffUtc,
              });
              if (!DRY_RUN) {
                const r = insOdds.run(anchorId, nowIso, payload, "closing");
                if (r.changes > 0) sum.closing_odds_written++;
                else sum.closing_odds_skipped_existing++;
              } else {
                sum.closing_odds_written++;
              }
            }
          }
        }
        if (!DRY_RUN) ds.prepare("COMMIT").run();
      } catch (e) {
        if (!DRY_RUN) ds.prepare("ROLLBACK").run();
        throw e;
      }
      summaries.push(sum);
      totals.results_inserted += sum.results_inserted;
      totals.results_bridged += sum.results_bridged;
      totals.results_already_present += sum.results_already_present;
      totals.telemetry_rows += sum.telemetry_rows;
      totals.closing_odds_written += sum.closing_odds_written;
      console.log(
        `[${div}] parsed=${sum.rows_parsed} inserted=${sum.results_inserted} bridged=${sum.results_bridged} ` +
          `already=${sum.results_already_present} invalid=${sum.rows_skipped_invalid} telemetry=${sum.telemetry_rows} ` +
          `closingOdds=+${sum.closing_odds_written} (skipExisting=${sum.closing_odds_skipped_existing}, pinPreferred=${sum.closing_pinnacle_preferred}, noOdds=${sum.rows_without_closing_odds})`,
      );
    }
  }

  // ================= FIXTURE + ODDS PRA-LAGA =================
  interface ScheduleEvent {
    source_match_id: string;
    fixture_uid: string | null;
    old_kickoff_utc: string | null;
    new_kickoff_utc: string | null;
    outcome: "updated" | "unchanged" | "conflict";
    reason: string | null;
  }
  const fixtureSummary = {
    parsed: 0,
    inserted: 0,
    bridged: 0,
    already: 0,
    outOfScope: 0,
    invalid: 0,
    schedule_updated: 0,
    schedule_unchanged: 0,
    schedule_conflict: 0,
    schedule_events: [] as ScheduleEvent[],
  };

  // ================= KOREKSI KICKOFF (audit §3) =================
  // Cabang fixture-yang-sudah-ada dulu hanya mendaftarkan identitas:
  // resolver menggerakkan canonical_fixtures.kickoff_utc tetapi katalog
  // upcoming_fixtures.utc_date tidak pernah ditulis, sehingga Jadwal
  // tetap menampilkan jam lama. Jalur koreksi di bawah ini TERARAH (bukan
  // UPSERT umum): satu-satunya kolom katalog yang ditulis adalah
  // utc_date (+ fetched_utc sebagai cap konfirmasi baris itu), dan hanya
  // bila seluruh guard otoritas lolos. Guard berjalan SEBELUM
  // registerFixtureIdentity karena panggilan resolver itulah yang
  // menggerakkan kickoff kanonik. Koreksi yang ditahan adalah KEPUTUSAN
  // (tercatat + alasan), bukan kegagalan run: exit tetap 0 dan marker
  // sukses refresh tetap boleh maju; kegagalan teknis tetap throw.
  const TERMINAL_STATES = new Set(["live", "finished", "cancelled", "postponed"]);
  const getCatalogFixtureRow = up.prepare(
    "SELECT match_id, competition_id, utc_date, status FROM upcoming_fixtures WHERE match_id = ?",
  );
  const updCatalogKickoff = up.prepare(
    "UPDATE upcoming_fixtures SET utc_date = ?, fetched_utc = ? WHERE match_id = ? AND utc_date = ?",
  );
  type CatalogRow = {
    match_id: string;
    competition_id: string | null;
    utc_date: string;
    status: string | null;
  };
  const catalogRowOf = (matchId: string): CatalogRow | null =>
    (getCatalogFixtureRow.get(matchId) as unknown as CatalogRow | undefined) ?? null;

  const canonicalOfFd = (
    fdId: string,
  ): { uid: string | null; fx: ReturnType<typeof getFixtureByUid> } => {
    if (!identityTablesExist(ds)) return { uid: null, fx: null };
    const uid = getUidForAlias(ds, "football-data", fdId);
    if (!uid) return { uid: null, fx: null };
    return { uid, fx: getFixtureByUid(ds, uid) };
  };

  interface ScheduleDecision {
    outcome: "updated" | "unchanged" | "conflict";
    reason: string | null;
    uid: string | null;
    oldKickoffUtc: string | null;
    newKickoffUtc: string | null;
  }

  /**
   * Keputusan koreksi untuk satu fixture fd_ yang sudah ada. Membaca
   * KEDUA store segar pada percobaan ini (bukan peta awal run), supaya
   * retry sesudah kegagalan parsial menilai keadaan terbaru.
   */
  const decideScheduleCorrection = (
    fdId: string,
    div: string,
    raw: FdRawRow,
    lenientKickoffUtc: string,
    homeTeamId: string,
    awayTeamId: string,
  ): ScheduleDecision => {
    const cat = catalogRowOf(fdId);
    if (!cat) {
      return { outcome: "conflict", reason: "catalog_row_missing", uid: null, oldKickoffUtc: null, newKickoffUtc: null };
    }
    const strict = strictFixtureKickoffUtc(raw);
    if (!strict.ok) {
      // Jam absen/di luar rentang BUKAN bukti koreksi (parser longgar
      // mengimputasi 00:00 / menormalkan rollover).
      return { outcome: "conflict", reason: strict.reason, uid: null, oldKickoffUtc: cat.utc_date, newKickoffUtc: null };
    }
    const newK = strict.kickoffUtc;
    if (newK !== lenientKickoffUtc) {
      return { outcome: "conflict", reason: "parser_mismatch", uid: null, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    if (TERMINAL_STATES.has(normalizeMatchStatus(cat.status))) {
      return { outcome: "conflict", reason: "terminal_status", uid: null, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    const { uid, fx } = canonicalOfFd(fdId);
    if (!uid || !fx) {
      // UID belum terbukti: PERUBAHAN jam tetap ditahan (uid_unproven).
      // Tetapi bila jam CSV sama persis dengan katalog, tidak ada
      // koreksi jadwal yang dipertaruhkan — registrasi identitas
      // warisan lewat resolver harus tetap berjalan (perilaku basis,
      // kontrol warisan revisi PR #13 §2): resolver membuktikan
      // identitas dari jam + tim + kompetisi, dan apply memanggilnya
      // untuk outcome unchanged. Jam berubah saat UID belum terbukti
      // tetap tidak pernah sampai ke resolver.
      if (cat.utc_date === newK) {
        return { outcome: "unchanged", reason: "uid_registration", uid: null, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
      }
      return { outcome: "conflict", reason: "uid_unproven", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    const hCid = cidOf(homeTeamId);
    const aCid = cidOf(awayTeamId);
    if (fx.home_cid && fx.away_cid && hCid && aCid && (fx.home_cid !== hCid || fx.away_cid !== aCid)) {
      return { outcome: "conflict", reason: "team_conflict", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    const canonLeague = getCanonicalBySourceId(div);
    if (
      fx.competition_id &&
      fx.competition_id !== div &&
      fx.competition_id !== (canonLeague?.canonical_id ?? null)
    ) {
      return { outcome: "conflict", reason: "competition_conflict", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    if (TERMINAL_STATES.has(normalizeMatchStatus(fx.state))) {
      return { outcome: "conflict", reason: "terminal_state", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    // Anchor sumber lain: alias lain dari UID yang sama yang punya baris
    // katalog pada jam berbeda = otoritas jam belum diputuskan pemilik.
    for (const a of getAliasesForUid(ds, uid)) {
      if (a.source_match_id === fdId) continue;
      const sib = catalogRowOf(a.source_match_id);
      if (sib && sib.utc_date !== newK) {
        return { outcome: "conflict", reason: "other_source_anchor", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
      }
    }
    const canonK = fx.kickoff_utc;
    if (cat.utc_date === newK) {
      if (canonK === newK || canonK === null) {
        return { outcome: "unchanged", reason: null, uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
      }
      // Katalog sudah di jam target; kanonik tertinggal = bekas kegagalan
      // parsial antar dua koneksi — sembuhkan sisi kanonik saja.
      return { outcome: "updated", reason: "canonical_lagging", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    if (canonK && canonK !== newK && canonK !== cat.utc_date) {
      // Kanonik tidak sepakat dengan katalog lama maupun CSV baru:
      // otoritas ketiga yang belum dijelaskan — tahan.
      return { outcome: "conflict", reason: "canonical_anchor_conflict", uid, oldKickoffUtc: cat.utc_date, newKickoffUtc: newK };
    }
    return {
      outcome: "updated",
      reason: canonK === newK ? "catalog_lagging" : null,
      uid,
      oldKickoffUtc: cat.utc_date,
      newKickoffUtc: newK,
    };
  };

  /**
   * Terapkan keputusan. Urutan tulis: katalog dulu (UPDATE terguard jam
   * lama — state yang bergeser membatalkan seluruh koreksi), lalu
   * resolver untuk sisi kanonik. Sesudahnya kedua store diverifikasi;
   * koreksi hanya dihitung "updated" bila keduanya berakhir di jam
   * target. Bila koreksi sudah dicoba ditulis tetapi pemeriksaan akhir
   * masih menemukan perbedaan (partial_write), itu KEGAGALAN TEKNIS —
   * bukan keputusan tahan: lempar error supaya transaksi katalog aktif
   * rollback, importer keluar nonnol, dan rantai refresh berhenti
   * sebelum marker sukses (revisi PR #13 §1). Replay input yang sama
   * sesudah penyebab hilang menyembuhkan sisi yang tertinggal.
   */
  const applyScheduleCorrection = (
    fdId: string,
    div: string,
    row: NonNullable<ReturnType<typeof toFixtureRow>>,
    homeTeamId: string,
    awayTeamId: string,
    dec: ScheduleDecision,
  ): ScheduleEvent => {
    const base = {
      source_match_id: fdId,
      fixture_uid: dec.uid,
      old_kickoff_utc: dec.oldKickoffUtc,
      new_kickoff_utc: dec.newKickoffUtc,
    };
    if (dec.outcome === "conflict") return { ...base, outcome: "conflict", reason: dec.reason };
    if (DRY_RUN) return { ...base, outcome: dec.outcome, reason: dec.reason };
    if (
      dec.outcome === "updated" &&
      dec.newKickoffUtc &&
      dec.oldKickoffUtc &&
      dec.oldKickoffUtc !== dec.newKickoffUtc
    ) {
      const r = updCatalogKickoff.run(dec.newKickoffUtc, nowIso, fdId, dec.oldKickoffUtc);
      if (r.changes !== 1) return { ...base, outcome: "conflict", reason: "state_shifted" };
    }
    registerFixtureIdentity(fdId, null, div, row, homeTeamId, awayTeamId);
    if (dec.outcome === "updated") {
      const catAfter = catalogRowOf(fdId);
      const { fx } = canonicalOfFd(fdId);
      if (!catAfter || catAfter.utc_date !== dec.newKickoffUtc || !fx || fx.kickoff_utc !== dec.newKickoffUtc) {
        // ID + jam masing-masing store dicatat di pesan error (tercetak
        // sebagai GAGAL oleh penangkap utama) sebelum transaksi katalog
        // di-rollback oleh catch loop fixture.
        throw new Error(
          `partial_write ${fdId} uid=${dec.uid ?? "-"} katalog=${catAfter?.utc_date ?? "null"} ` +
            `kanonik=${fx?.kickoff_utc ?? "null"} target=${dec.newKickoffUtc}`,
        );
      }
    }
    return { ...base, outcome: dec.outcome, reason: dec.reason };
  };

  const recordScheduleEvent = (ev: ScheduleEvent): void => {
    if (ev.outcome === "updated") fixtureSummary.schedule_updated++;
    else if (ev.outcome === "unchanged") fixtureSummary.schedule_unchanged++;
    else fixtureSummary.schedule_conflict++;
    if (ev.outcome !== "unchanged") {
      fixtureSummary.schedule_events.push(ev);
      console.log(
        `[fixtures][schedule] ${ev.outcome} ${ev.source_match_id} uid=${ev.fixture_uid ?? "-"} ` +
          `${ev.old_kickoff_utc ?? "-"} -> ${ev.new_kickoff_utc ?? "-"}${ev.reason ? ` (${ev.reason})` : ""}`,
      );
    }
  };
  if (DO_FIXTURES || DO_ODDS) {
    const rawRows = await fetchFixturesCsv();
    // Dedupe + konflik payload (revisi PR #13 §2): dua baris CSV dengan
    // kunci sumber (id fd_) yang sama dalam SATU payload — pengamatan
    // identik di-dedupe (baris kedua dilewati); dua jam valid yang
    // berbeda untuk kunci yang sama = konflik untuk kunci itu, kedua
    // jam TIDAK diproses berurutan dan tidak ada write jadwal untuk
    // fixture bersangkutan. Pra-pindai murni dari baris CSV: kunci
    // hanya butuh nama ternormalisasi, persis seperti loop utama,
    // jadi tidak ada efek samping resolusi tim ganda.
    const payloadConflictKeys = new Set<string>();
    const payloadDupeIdx = new Set<number>();
    if (DO_FIXTURES) {
      const seenKickoff = new Map<string, string>();
      rawRows.forEach((raw, i) => {
        const div = (raw["Div"] ?? "").toUpperCase();
        if (!DIVS.includes(div)) return;
        const r = toFixtureRow(raw);
        if (!r) return;
        // Dedupe/konflik payload hanya menilai observasi yang valid
        // KETAT (revisi lanjutan PR #13 regresi 3): baris yang jamnya
        // hanya lolos parser longgar (mis. "18:00x" terbaca sebagai
        // 18:00) bukan observasi jadwal yang sah — ia tidak boleh
        // mengklaim kunci sumber lebih dulu lalu menyingkirkan
        // observasi sah sesudahnya sebagai "duplikat". Baris seperti
        // itu tetap diproses loop utama dengan guard-nya sendiri.
        if (!strictFixtureKickoffUtc(raw).ok) return;
        const key = fdKeyFor(
          "fd",
          div,
          r.kickoffUtc,
          normalizeTeamName(r.homeTeam),
          normalizeTeamName(r.awayTeam),
        );
        const prev = seenKickoff.get(key);
        if (prev === undefined) seenKickoff.set(key, r.kickoffUtc);
        else if (prev !== r.kickoffUtc) payloadConflictKeys.add(key);
        else payloadDupeIdx.add(i);
      });
    }
    const payloadConflictRecorded = new Set<string>();
    if (!DRY_RUN) up.prepare("BEGIN").run();
    try {
      for (let rawIdx = 0; rawIdx < rawRows.length; rawIdx++) {
        const raw = rawRows[rawIdx];
        const div = (raw["Div"] ?? "").toUpperCase();
        if (!DIVS.includes(div)) {
          fixtureSummary.outOfScope++;
          continue;
        }
        const row = toFixtureRow(raw);
        if (!row) {
          fixtureSummary.invalid++;
          continue;
        }
        fixtureSummary.parsed++;
        const home = resolveTeam(row.homeTeam, div, "fixture");
        const away = resolveTeam(row.awayTeam, div, "fixture");
        const fdId = fdKeyFor("fd", div, row.kickoffUtc, home.normalized, away.normalized);
        const bKey = bridgeKey(row.kickoffUtc.slice(0, 10), home.normalized, away.normalized);
        const canonical = getCanonicalBySourceId(div);

        if (DO_FIXTURES && payloadConflictKeys.has(fdId)) {
          if (!payloadConflictRecorded.has(fdId)) {
            payloadConflictRecorded.add(fdId);
            recordScheduleEvent({
              source_match_id: fdId,
              fixture_uid: null,
              old_kickoff_utc: catalogRowOf(fdId)?.utc_date ?? null,
              new_kickoff_utc: null,
              outcome: "conflict",
              reason: "payload_time_conflict",
            });
          }
          continue;
        }
        // Baris duplikat payload (waktu identik, kunci sama): hanya
        // penulisan JADWAL yang dibatasi — baris dilewati dari cabang
        // fixture di bawah, tetapi pembacaan odds di akhir iterasi
        // TETAP berjalan dengan anchor yang sudah aman (jangkar hasil
        // baris pertama, lewat peta jembatan), dijaga guard capture
        // idempoten yang ada (revisi lanjutan PR #13 regresi 3).
        let anchorId = fdId;
        if (DO_FIXTURES && !payloadDupeIdx.has(rawIdx)) {
          if (existingFixtureIds.has(fdId)) {
            fixtureSummary.already++;
            // Koreksi kickoff (audit §3): guard otoritas menilai kedua
            // store SEBELUM registerFixtureIdentity dipanggil; koreksi
            // yang ditahan berarti resolver tidak dipanggil sama sekali
            // untuk baris ini.
            const dec = decideScheduleCorrection(fdId, div, raw, row.kickoffUtc, home.teamId, away.teamId);
            recordScheduleEvent(applyScheduleCorrection(fdId, div, row, home.teamId, away.teamId, dec));
          } else if (existingFixtureByKey.has(bKey)) {
            anchorId = existingFixtureByKey.get(bKey) as string;
            fixtureSummary.bridged++;
            // Guard jembatan (audit §3): baris ini menjangkar ke laga
            // katalog yang sudah ada (seringnya sumber lain). Observasi
            // football-data hanya boleh menempel bila jamnya valid ketat
            // DAN persis jam jangkar; selain itu ditahan + tercatat dan
            // resolver dilewati, supaya kickoff kanonik jangkar tidak
            // digerakkan oleh bukti yang belum terverifikasi.
            const strictB = strictFixtureKickoffUtc(raw);
            const anchorRow = catalogRowOf(anchorId);
            if (!strictB.ok) {
              recordScheduleEvent({
                source_match_id: fdId,
                fixture_uid: null,
                old_kickoff_utc: anchorRow?.utc_date ?? null,
                new_kickoff_utc: null,
                outcome: "conflict",
                reason: strictB.reason,
              });
            } else if (anchorRow && anchorRow.utc_date !== strictB.kickoffUtc) {
              recordScheduleEvent({
                source_match_id: fdId,
                fixture_uid: null,
                old_kickoff_utc: anchorRow.utc_date,
                new_kickoff_utc: strictB.kickoffUtc,
                outcome: "conflict",
                reason: "bridged_anchor_mismatch",
              });
            } else {
              // Guard bridge (revisi PR #13 §2): jam katalog yang sama
              // saja TIDAK cukup untuk menulis lewat resolver. Periksa
              // dulu UID alias yang sudah tercatat di KEDUA sisi, status
              // katalog anchor, dan kickoff kanonik yang sudah diketahui:
              //  - alias fd_ dan alias anchor menunjuk UID berbeda →
              //    bridge ambigu (linkAlias akan memindahkan anchor
              //    dari UID lamanya) → tahan.
              //  - kanonik salah satu sisi sudah tahu jam yang berbeda
              //    → CSV yang hanya cocok dengan jam katalog anchor
              //    tidak boleh menurunkan jam kanonik itu → tahan.
              //  - status terminal pada baris katalog anchor → tahan.
              // State kanonik SENGAJA tidak menahan: hasil yang tiba
              // lebih dulu di run yang sama membuat fixture kanonik
              // 'finished', dan menautkan alias anchor ke UID yang
              // identitasnya sudah terbukti (alias fd_ dikenal, jam
              // sama) adalah alur sah D01 — yang ditahan hanya bridge
              // yang ambigu atau yang akan menggerakkan jam kanonik.
              const uidFdB = identityTablesExist(ds) ? getUidForAlias(ds, "football-data", fdId) : null;
              const uidAnchorB = identityTablesExist(ds)
                ? getUidForAlias(ds, sourceOfMatchId(anchorId), anchorId)
                : null;
              let holdBridge: string | null = null;
              if (uidFdB && uidAnchorB && uidFdB !== uidAnchorB) {
                holdBridge = "bridge_uid_conflict";
              } else if (anchorRow && TERMINAL_STATES.has(normalizeMatchStatus(anchorRow.status))) {
                holdBridge = "terminal_status";
              } else {
                for (const u of new Set([uidFdB, uidAnchorB].filter((x): x is string => !!x))) {
                  const fxB = getFixtureByUid(ds, u);
                  if (!fxB) continue;
                  if (fxB.kickoff_utc && fxB.kickoff_utc !== strictB.kickoffUtc) {
                    holdBridge = "bridge_canonical_conflict";
                    break;
                  }
                }
              }
              if (!holdBridge && uidAnchorB && uidFdB !== uidAnchorB) {
                // Anchor SUDAH terbukti di UID-nya tetapi alias fd_
                // belum terikat ke UID itu (revisi lanjutan PR #13
                // regresi 2): registerFixtureIdentity membiarkan
                // resolver memilih UID bebas untuk observasi fd_, lalu
                // menautkan anchor ke UID hasil itu — anchor pindah
                // dari UID terbuktinya dan tidak ada konflik tercatat.
                // Bridge hanya boleh jalan bila resolver PASTI kembali
                // ke UID anchor: fixture anchor harus menjadi kandidat
                // TUNGGAL bagi observasi ini (kompetisi + id kanonik
                // tim + tanggal kickoff — kriteria kandidat resolver
                // yang sama). Kandidat lain yang terlihat resolver,
                // atau anchor yang TIDAK terlihat resolver (mis. id
                // kanonik tim kosong warisan), berarti bukti
                // bertentangan → tahan sebagai bridge_uid_conflict,
                // alias fd_ yang ambigu tetap belum terikat.
                const candRows = ds
                  .prepare(
                    `SELECT fixture_uid FROM canonical_fixtures
                     WHERE competition_id IS ? AND home_cid IS ? AND away_cid IS ?
                       AND kickoff_utc IS NOT NULL AND substr(kickoff_utc, 1, 10) = ?`,
                  )
                  .all(
                    div,
                    cidOf(home.teamId),
                    cidOf(away.teamId),
                    strictB.kickoffUtc.slice(0, 10),
                  ) as unknown as { fixture_uid: string }[];
                if (candRows.length !== 1 || candRows[0].fixture_uid !== uidAnchorB) {
                  holdBridge = "bridge_uid_conflict";
                }
              }
              if (holdBridge) {
                recordScheduleEvent({
                  source_match_id: fdId,
                  fixture_uid: uidFdB ?? uidAnchorB ?? null,
                  old_kickoff_utc: anchorRow?.utc_date ?? null,
                  new_kickoff_utc: strictB.kickoffUtc,
                  outcome: "conflict",
                  reason: holdBridge,
                });
              } else {
                // Kembar katalog: id fd + id katalog (mis. sm_901) satu UID.
                registerFixtureIdentity(fdId, anchorId, div, row, home.teamId, away.teamId);
              }
            }
          } else {
            if (!DRY_RUN) {
              insFixture.run(
                fdId, div,
                canonical?.name ?? FD_DIVISIONS.find((d) => d.code === div)?.name ?? div,
                canonical?.country ?? FD_DIVISIONS.find((d) => d.code === div)?.country ?? null,
                row.kickoffUtc, home.teamId, row.homeTeam, away.teamId, row.awayTeam, nowIso,
              );
            }
            existingFixtureIds.add(fdId);
            existingFixtureByKey.set(bKey, fdId);
            fixtureSummary.inserted++;
            registerFixtureIdentity(fdId, null, div, row, home.teamId, away.teamId);
          }
        } else if (existingFixtureByKey.has(bKey)) {
          anchorId = existingFixtureByKey.get(bKey) as string;
        }

        if (DO_ODDS) {
          const books = preMatchBooks(raw as FdRawRow);
          if (books.length > 0) {
            if (hasPrematchToday.get(anchorId, todayUtc)) {
              totals.prematch_odds_skipped_today++;
            } else {
              const payload = JSON.stringify({
                source: "football-data",
                kind: "pre-match",
                books: books.map((b) => ({
                  bookmaker: b.bookmaker,
                  "1x2": { home: b.h, draw: b.d, away: b.a },
                  ou25:
                    b.ou25Over != null && b.ou25Under != null
                      ? { over: b.ou25Over, under: b.ou25Under }
                      : null,
                })),
              });
              if (!DRY_RUN) {
                const r = insOdds.run(anchorId, nowIso, payload, "fd-prematch");
                if (r.changes > 0) totals.prematch_odds_written++;
                else totals.prematch_odds_skipped_today++;
              } else {
                totals.prematch_odds_written++;
              }
            }
          }
        }
      }
      if (!DRY_RUN) up.prepare("COMMIT").run();
    } catch (e) {
      if (!DRY_RUN) up.prepare("ROLLBACK").run();
      throw e;
    }
    totals.fixtures_inserted = fixtureSummary.inserted;
    totals.fixtures_bridged = fixtureSummary.bridged;
    totals.fixtures_already_present = fixtureSummary.already;
    (totals as Record<string, number>).fixtures_schedule_updated = fixtureSummary.schedule_updated;
    (totals as Record<string, number>).fixtures_schedule_unchanged = fixtureSummary.schedule_unchanged;
    (totals as Record<string, number>).fixtures_schedule_conflict = fixtureSummary.schedule_conflict;
    console.log(
      `[fixtures] parsed=${fixtureSummary.parsed} inserted=${fixtureSummary.inserted} bridged=${fixtureSummary.bridged} ` +
        `already=${fixtureSummary.already} outOfScope=${fixtureSummary.outOfScope} invalid=${fixtureSummary.invalid} ` +
        `scheduleUpdated=${fixtureSummary.schedule_updated} scheduleUnchanged=${fixtureSummary.schedule_unchanged} ` +
        `scheduleConflict=${fixtureSummary.schedule_conflict} ` +
        `prematchOdds=+${totals.prematch_odds_written} (skipToday=${totals.prematch_odds_skipped_today})`,
    );
  }

  // --- Laporan tim tak ter-resolve.
  console.log(`Tim ter-resolve lewat registry pakem: ${registryResolved}`);
  console.log(`Tim tak ter-resolve (baru fd_*): ${unmatched.length}`);
  for (const u of unmatched.slice(0, 40)) {
    console.log(`  - ${u.csv_name} → ${u.team_id} [${u.div}/${u.context}${u.team_row_created ? ", teams row dibuat" : ""}]`);
  }
  if (!DRY_RUN) {
    const reportPath = path.join(process.cwd(), "tasks", "free-import-unmatched.json");
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ generated_at: nowIso, season: SEASON_CODE, count: unmatched.length, teams: unmatched }, null, 2),
    );
    console.log(`Laporan unmatched tertulis: tasks/free-import-unmatched.json`);
  }

  console.log("TALLY " + JSON.stringify({ ...totals, unmatched_teams: unmatched.length, per_division: summaries, fixtures: fixtureSummary }));
  // Item 6: run mencapai titik ini = ingest berhasil.
  if (!DRY_RUN) {
    recordSuccessfulIngest(
      ds,
      INGEST_SOURCE_FOOTBALL_DATA,
      nowIso,
      `results_inserted=${totals.results_inserted} fixtures_inserted=${fixtureSummary.inserted}`,
    );
  }
  ds.close();
  up.close();
}

main().catch((e) => {
  console.error("GAGAL:", e instanceof Error ? e.message : e);
  process.exit(1);
});
