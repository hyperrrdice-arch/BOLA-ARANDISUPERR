// ============================================================================
// IMPORT HASIL football-data.org v4 (Item 7, Sprint C Fase 3)
// ----------------------------------------------------------------------------
// Sumber hasil KEDUA untuk kompetisi terpetakan (12 kompetisi papan atas
// v4; 8 terpetakan ke divisi proyek di FDORG_CODE_TO_DIV). Menarik laga
// FINISHED per kompetisi dengan X-Auth-Token, guard <= 9 req/menit +
// hormati HTTP 429, lalu menerapkan precedence/revisi/available_at lewat
// lib/feeds/fdorg-results.ts (mesin identitas D2 repo).
//
// KETAHANAN LARIAN: kegagalan satu kompetisi (mis. jaringan putus) TIDAK
// lagi membunuh seluruh larian — kompetisi itu dicatat gagal, sisanya
// lanjut, dan larian berakhir sebagai SELESAI SEBAGIAN dengan exit 1
// (jujur terbedakan dari sukses penuh). Kegagalan jaringan sesaat di
// dalam satu kompetisi diulang terbatas oleh adapter (maks 2×, backoff).
//
// Env: FOOTBALL_DATA_API_TOKEN (nama yang dikunci brief Sprint C — beda
// dari FOOTBALL_DATA_ORG_TOKEN milik importer fixture fdorg lama, yang
// tidak diubah). Tanpa token: script berhenti dengan pesan jujur
// WAITING_OWNER_TOKEN dan exit 0 (tidak ada fetch yang direka).
// ============================================================================
import { DatabaseSync } from "node:sqlite";
import {
  FDORG_CODE_TO_DIV,
  runFdorgCompetitions,
  type FdorgFetchLike,
} from "../lib/feeds/fdorg-results";
import { recordIngestAttempt } from "../lib/feeds/ingest-freshness";
import { dbPath } from "../lib/db/paths";
import { printJobResult } from "../lib/ops/job-result";

async function main(): Promise<void> {
  const token = process.env.FOOTBALL_DATA_API_TOKEN?.trim();
  if (!token) {
    console.log(
      "[fdorg-results] FOOTBALL_DATA_API_TOKEN belum terpasang — WAITING_OWNER_TOKEN. " +
        "Tidak ada fetch yang dijalankan. (Importer fixture lama memakai FOOTBALL_DATA_ORG_TOKEN; tidak diubah.)",
    );
    printJobResult({ job: "fdorg", status: "waiting_configuration", reason: "FOOTBALL_DATA_API_TOKEN absen", changes: 0 });
    return;
  }
  const args = process.argv.slice(2);
  const option = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const codes = option("codes")?.split(",") ?? Object.keys(FDORG_CODE_TO_DIV);
  if (!codes.every((code) => Object.hasOwn(FDORG_CODE_TO_DIV, code))) throw new Error("Kode kompetisi fdorg tidak dikenal");
  const dateFrom = option("date-from");
  const dateTo = option("date-to");
  const validDate = (date: string) => /^\d{4}-\d\d-\d\d$/.test(date) &&
    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  if ((dateFrom || dateTo) && (!dateFrom || !dateTo || !validDate(dateFrom) || !validDate(dateTo) || dateFrom > dateTo)) {
    throw new Error("Rentang tanggal fdorg tidak valid");
  }
  const range = dateFrom && dateTo ? { dateFrom, dateTo } : undefined;
  const nowUtc = new Date().toISOString();
  const ds = new DatabaseSync(dbPath("thestats_dataset.db"));
  try {
    recordIngestAttempt(ds, "football-data-org", nowUtc);
    const fetchFn: FdorgFetchLike = (url, init) =>
      globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const result = await runFdorgCompetitions(
      ds,
      fetchFn,
      token,
      codes,
      () => new Date().toISOString(),
      (line) => console.log(line),
      undefined,
      range,
    );
    const totals = result.totals;
    console.log(
      `[fdorg-results] SELESAI applied=${totals.applied} dup=${totals.duplicates} corrected=${totals.corrected} ` +
        `conflict_primary_kept=${totals.conflicts_primary_kept} unmapped_team=${totals.unmapped_team} ` +
        `unmapped_comp=${totals.unmapped_competition} ambiguous=${totals.identity_ambiguous} ` +
        `rows_written=${totals.rows_written} skipped_basis=${result.skipped_basis} skipped_status=${result.skipped_status}`,
    );
    const changes = totals.applied + totals.corrected + totals.rows_written + totals.conflict_revisions_written;
    const unresolved = result.skipped_basis + totals.identity_ambiguous + totals.unmapped_team + totals.unmapped_competition;
    const status = result.failures.length > 0
      ? (result.successful_codes.length > 0 ? "partial" : "failed")
      : unresolved > 0 ? "partial" : changes > 0 ? "success" : "no_changes";
    printJobResult({
      job: "fdorg", status, changes,
      reason: result.failures.length > 0 ? "Kompetisi gagal" : unresolved > 0 ? "Skor atau identitas menunggu verifikasi" : "Hasil provider diperiksa",
      evidence: {
        date_from: range?.dateFrom ?? null, date_to: range?.dateTo ?? null,
        successful_codes: result.successful_codes, failed_codes: result.failures.map((entry) => entry.code),
        first_write_utc: result.first_write_utc, skipped_basis: result.skipped_basis, unresolved,
        ...totals,
      },
    });
    if (result.failures.length > 0) {
      console.log(
        `[fdorg-results] SELESAI SEBAGIAN: ${result.failures.length} kompetisi gagal: ` +
          result.failures.map((f) => `${f.code} (${f.error})`).join("; "),
      );
      process.exitCode = 1;
    }
  } finally {
    ds.close();
  }
}

main().catch((e) => {
  console.error("[fdorg-results] GAGAL:", e instanceof Error ? e.message : e);
  process.exit(1);
});
