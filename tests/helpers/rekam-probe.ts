/**
 * REKAM PROBE (K7) — dijalankan sebagai subprocess dengan cwd = sandbox.
 *
 * Memanggil lapisan baca rekam sebenarnya (lib/web/rekam.ts) terhadap DB
 * fixture K7 pada jam beku NOW dan mencetak satu baris "PROBE_JSON ":
 *  - utama/pasar/lain/meleset/kosong: ambilRekam per filter (statistik +
 *    baris ringkas),
 *  - sql: agregat SQL mentah untuk spot-check filter utama,
 *  - tiketA/tiketB/tiketHantu: ambilDetailTiket,
 *  - praLaga: daftarPilihanPraLaga.
 * Probe tidak menilai apa pun; suite yang menilai.
 */
import { DatabaseSync } from "node:sqlite";
import {
  ambilDetailTiket,
  ambilRekam,
  ambilRingkasanRekam,
  daftarPilihanPraLaga,
  kelompokkanTabRekam,
  parseFilterRekam,
} from "../../lib/web/rekam";
import { dbPath } from "../../lib/db/paths";
import { getOfficialPicks } from "../../lib/web/data";

export const NOW = "2026-11-21T12:00:00.000Z";

function ringkas(data: ReturnType<typeof ambilRekam>) {
  const s = data.stats;
  return {
    issued: s.issued,
    settled: s.settled,
    hits: s.hits,
    misses: s.misses,
    hit_ratio: s.hit_ratio,
    empty: s.empty,
    due: s.due,
    coverage: s.coverage,
    coverage_ratio: s.coverage_ratio,
    voids: s.voids,
    not_started: s.not_started,
    awaiting_window: s.awaiting_window,
    overdue_pending: s.overdue_pending,
    overdue_by_reason: s.overdue_by_reason,
    prob_slice: s.prob_slice,
    laga_dinilai_unik: data.laga_dinilai_unik,
    diperbarui_utc: data.diperbarui_utc,
    baris: data.baris.map((b) => ({
      pick_id: b.pick_id,
      match_id: b.match_id,
      keadaan: b.keadaan,
      alasan_jatuh_tempo: b.alasan_jatuh_tempo,
      published_display: b.published_display,
      probability_basis: b.probability_basis,
    })),
    tiket_stats: data.tiket_stats,
    tiket_uids: data.tiket.map((t) => t.slip_uid),
    opsi_liga: data.opsi_liga,
    opsi_pasar: data.opsi_pasar,
  };
}

function auditCohort(): void {
  const now = "2026-11-27T00:00:00.000Z";
  const tanggal = { dari: "2026-11-26", sampai: "2026-11-26", liga: "sm:17" };
  const filters = [
    parseFilterRekam(tanggal),
    parseFilterRekam({ ...tanggal, pasar: "1x2", kelas: "A" }),
    parseFilterRekam({ ...tanggal, tz: "UTC" }),
    parseFilterRekam({ liga: "sm:17" }),
  ];
  // Baca jalur ringkas dan umpan lebih dulu agar keduanya melihat skema
  // lama sebelum pembaca tiket dari ambilRekam menjalankan migrasi.
  const summaries = filters.map((filter) => ambilRingkasanRekam(filter, now));
  const official = getOfficialPicks("sm_k7_d1", "fx_k7_dup").map((p) => p.pick_uid);
  const feed = daftarPilihanPraLaga(NOW).map((p) => ({
    pick_uid: p.pick_uid,
    konflik: p.konflik !== null,
  }));
  const counts = filters.map((filter, index) => {
    const summary = summaries[index];
    const data = ambilRekam(filter, now);
    const tab = kelompokkanTabRekam(data.baris);
    return {
      summary: [summary.stats.hits, summary.stats.settled, summary.laga_dinilai_unik],
      full: [data.stats.hits, data.stats.settled, data.laga_dinilai_unik],
      tab: [data.baris.filter((b) => b.keadaan === "tepat").length, tab.hitungan.dinilai, tab.dinilai.length],
      ids: data.baris.map((b) => b.match_id).sort(),
    };
  });
  console.log(`PROBE_JSON ${JSON.stringify({ counts, official, feed })}`);
}

function main(): void {
  const utama = ambilRekam(parseFilterRekam({ liga: "comp_k7_rekam" }), NOW);
  const pasar = ambilRekam(
    parseFilterRekam({ liga: "comp_k7_rekam", pasar: "1x2" }),
    NOW,
  );
  const lain = ambilRekam(parseFilterRekam({ liga: "comp_k7_lain" }), NOW);
  const meleset = ambilRekam(parseFilterRekam({ liga: "comp_k7_meleset" }), NOW);
  const kosong = ambilRekam(parseFilterRekam({ liga: "comp_tidak_ada" }), NOW);

  // Spot-check SQL mentah pada filter utama (sampel yang sama).
  const db = new DatabaseSync(dbPath("picks.db"), {
    readOnly: true,
  });
  const sql = db
    .prepare(
      `SELECT COUNT(*) AS issued,
              SUM(CASE WHEN o.hit IS NOT NULL AND v.pick_id IS NULL THEN 1 ELSE 0 END) AS settled,
              SUM(CASE WHEN o.hit = 1 AND v.pick_id IS NULL THEN 1 ELSE 0 END) AS hits,
              AVG(CASE WHEN o.hit IS NOT NULL AND v.pick_id IS NULL
                        AND p.published_prob IS NOT NULL THEN p.published_prob END) AS avg_prob,
              SUM(CASE WHEN o.hit IS NOT NULL AND v.pick_id IS NULL
                        AND p.published_prob IS NULL THEN 1 ELSE 0 END) AS legacy
       FROM picks p
       LEFT JOIN pick_outcomes o ON o.pick_id = p.id
       LEFT JOIN pick_voids v ON v.pick_id = p.id
       WHERE p.source = 'live-run' AND p.competition_canonical_id = 'comp_k7_rekam'`,
    )
    .get() as Record<string, unknown>;
  db.close();

  const uidA = utama.tiket.find((t) => t.edition_key === "k7-edisi-a")?.slip_uid;
  const uidB = utama.tiket.find((t) => t.edition_key === "k7-edisi-b")?.slip_uid;
  const tiketA = uidA ? ambilDetailTiket(uidA) : null;
  const tiketB = uidB ? ambilDetailTiket(uidB) : null;
  const tiketHantu = ambilDetailTiket("sl_tidak_ada");

  const out = {
    utama: ringkas(utama),
    pasar: ringkas(pasar),
    lain: ringkas(lain),
    meleset: ringkas(meleset),
    kosong: ringkas(kosong),
    sql: {
      issued: sql.issued,
      settled: sql.settled,
      hits: sql.hits,
      avg_prob: sql.avg_prob,
      legacy: sql.legacy,
    },
    tiketA: tiketA
      ? {
          state: tiketA.slip.state,
          has_missed_leg: tiketA.slip.has_missed_leg,
          combined_prob: tiketA.slip.combined_prob,
          legs: tiketA.legs.map((l) => ({ state: l.state, home: l.home, frozen_prob: l.frozen_prob })),
        }
      : null,
    tiketB: tiketB
      ? {
          state: tiketB.slip.state,
          has_missed_leg: tiketB.slip.has_missed_leg,
          combined_prob: tiketB.slip.combined_prob,
          legs: tiketB.legs.map((l) => ({ state: l.state, home: l.home, frozen_prob: l.frozen_prob })),
        }
      : null,
    tiketHantu,
    praLaga: daftarPilihanPraLaga(NOW).map((p) => ({
      pick_uid: p.pick_uid,
      fixture_uid: p.fixture_uid,
      published_prob: p.published_prob,
    })),
  };
  console.log(`PROBE_JSON ${JSON.stringify(out)}`);
}

if (process.argv[2] === "audit-cohort") auditCohort();
else main();
