/**
 * FREE REFRESH — ritme mode bebas (pengganti jalur Sportmonks setelah
 * langganan dibatalkan 9 Nov 2026). Tanpa token apa pun:
 *   1. import-free-feed.ts  — hasil + odds closing + telemetri fd +
 *      fixture + odds pra-laga dari football-data.co.uk
 *   2. build-team-canonical.ts — registry tim acuan pakem dibangun ulang
 *      (tim fd_ baru dari langkah 1 langsung terdaftar resmi)
 *   3. build-fixture-links.ts — tautan fixture kembar katalog diperbarui
 *   4. calibrate-ratings.ts — refit rating dari store lokal (offline)
 *   5. fit-global-offsets.ts — offset piala ditanam SETELAH calibrate
 *      (calibrate menulis ulang file rating tanpa blok cupOffsets)
 *   6. build-canonical-telemetry.ts — tabel form kanonik dibangun ulang
 *      supaya saji membaca data resmi terbaru
 *   7. pick-slate.ts --hours=72 — slate pick dari store lokal (offline)
 *   8. resolve-pick-outcomes.ts — skor final lokal (hasil fd yang baru
 *      diimpor di langkah 1 termasuk) ditulis ke ledger pick; tanpa langkah
 *      ini pick menumpuk tak pernah dinilai (regresi 7–16 Nov 2026: rantai
 *      lama memanggilnya, rantai bebas awal tidak).
 *   9. MARKER refresh sukses (B2.2a) — sesudah langkah 8 sukses, cap
 *      ISO UTC ditulis ke `analysis_snapshots.db.meta` key
 *      `free_refresh_last_success_utc` lewat `catatRefreshSukses`
 *      (upsert atomik + monoton). Kegagalan langkah data mana pun →
 *      marker lama utuh; kegagalan menulis marker dilaporkan parsial
 *      dan tetap menjalankan checkpoint.
 *  10. wal-checkpoint.ts — PRAGMA wal_checkpoint(PASSIVE) atas
 *      thestats_dataset.db (evaluasi WAL A4): triplet dicatat ke log;
 *      langkah ini TIDAK PERNAH menggagalkan rantai (selalu exit 0).
 *
 * Setiap langkah berjalan di proses terpisah; ringkasan satu
 * baris per langkah (nama + exit code + durasi); exit non-nol bila ada
 * langkah yang gagal (rantai berhenti di langkah itu).
 *
 * Pakai: npx tsx scripts/free-refresh.ts
 */
import { printJobResult, runJobScript } from "../lib/ops/job-result";
import { reconcilePublications } from "../lib/ops/job-evidence";
import type { JobOutcome } from "../lib/ops/job-journal";
import { catatRefreshSukses } from "../lib/picks/packages";

interface Step {
  name: string;
  script: string;
  scriptArgs: string[];
}

const STEPS: Step[] = [
  { name: "import-free-feed", script: "scripts/import-free-feed.ts", scriptArgs: [] },
  { name: "build-team-canonical", script: "scripts/build-team-canonical.ts", scriptArgs: [] },
  { name: "build-fixture-links", script: "scripts/build-fixture-links.ts", scriptArgs: [] },
  { name: "calibrate-ratings", script: "scripts/calibrate-ratings.ts", scriptArgs: [] },
  { name: "fit-global-offsets", script: "scripts/fit-global-offsets.ts", scriptArgs: [] },
  { name: "build-canonical-telemetry", script: "scripts/build-canonical-telemetry.ts", scriptArgs: [] },
  // pick-slate mem-parse "--hours <n>" (bentuk spasi), bukan "--hours=<n>".
  { name: "pick-slate", script: "scripts/pick-slate.ts", scriptArgs: ["--hours", "72"] },
  // Penilai ledger: jalan terakhir, sesudah impor hasil + slate, supaya
  // hasil yang baru tiba di langkah 1 langsung menilai pick yang menunggu.
  { name: "resolve-pick-outcomes", script: "scripts/resolve-pick-outcomes.ts", scriptArgs: [] },
  // Penutup: checkpoint WAL PASSIVE (langkah 9) — skripnya sendiri
  // menjamin exit 0, jadi rantai tidak pernah putus di sini.
  { name: "wal-checkpoint", script: "scripts/wal-checkpoint.ts", scriptArgs: [] },
];

async function main() {
  const options = process.argv.slice(2);
  const seasonArgs = options.filter((arg) => arg.startsWith("--season="));
  const publicationArgs = options.filter((arg) =>
    arg.startsWith("--hold-publication-until=") || arg === "--hold-publication",
  );
  if (seasonArgs.some((arg) => !/^--season=\d{4}$/.test(arg))) throw new Error("Kode musim refresh tidak valid");
  const steps = STEPS.flatMap((step) => {
    if (step.name === "import-free-feed" && seasonArgs.length > 0) {
      // Ambil hasil musim sebelumnya sebelum fixture musim saat ini.
      return seasonArgs.map((arg, index) => index < seasonArgs.length - 1
        ? { ...step, name: `import-free-feed-${arg.slice(-4)}`, scriptArgs: [arg, "--results"] }
        : { ...step, scriptArgs: [arg] });
    }
    if (step.name === "pick-slate") return { ...step, scriptArgs: [...step.scriptArgs, ...publicationArgs] };
    return step;
  });

  const stepsUtc: Record<string, string> = {};
  let changes: number | null = null;
  let markerUtc: string | null = null;
  let failure: string | null = null;
  let publications: ReturnType<typeof reconcilePublications> | null = null;
  let slateEvidence: JobOutcome['evidence'];
  for (const step of steps) {
    const stepArgs = [...step.scriptArgs];
    if (step.name === "pick-slate" && options.includes("--recover-publications")) {
      const unknownUntil = options.find((arg) => arg.startsWith("--unknown-history-until="))?.split("=")[1];
      publications = reconcilePublications(false, unknownUntil ?? null);
      if (publications.some((result) => result.status === "failed" || result.status === "held_history")) {
        stepArgs.push("--hold-publication");
      }
    }
    const t0 = Date.now();
    const res = await runJobScript(step.script, stepArgs);
    if (res.signal) throw new Error(`Langkah ${step.name} terputus oleh ${res.signal}`);
    const finishedUtc = new Date().toISOString();
    console.log(`[free-refresh] ${step.name}: exit=${res.exitCode ?? "null"} durasi=${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const slate = res.results.find((entry) => entry.job === "slate");
    if (slate) {
      changes = slate.changes;
      slateEvidence = slate.evidence;
    }
    if (res.exitCode !== 0) {
      failure = step.name;
      // Wal dapat gagal hanya bila proses/skrip tidak dapat dijalankan.
      if (step.name !== "pick-slate") break;
      // Skor yang sudah terimpor tetap dapat menilai pilihan ketika publikasi parsial.
      continue;
    }
    stepsUtc[step.name] = finishedUtc;
    if (step.name === "resolve-pick-outcomes") {
      if (failure) break;
      try {
        const moved = catatRefreshSukses(finishedUtc);
        markerUtc = finishedUtc;
        console.log(`[free-refresh] marker refresh sukses: ${markerUtc}` +
          (moved ? "" : " (tidak digeser — cap tersimpan lebih baru)"));
      } catch (error) {
        console.error("[free-refresh] MARKER GAGAL DITULIS:", error);
        failure = "marker";
      }
    }
  }

  if (failure) {
    console.log(`[free-refresh] SELESAI DENGAN KEGAGALAN di langkah ${failure}.`);
    process.exitCode = 1;
  } else {
    console.log("[free-refresh] SELESAI: semua langkah sukses (mode bebas, tanpa Sportmonks).");
  }
  printJobResult({
    job: "refresh",
    status: failure ? (Object.keys(stepsUtc).length > 0 ? "partial" : "failed") : changes ? "success" : "no_changes",
    reason: failure ? `Langkah gagal: ${failure}` : "Rantai refresh selesai; hitungan perubahan slate dicatat",
    changes,
    evidence: {
      steps_utc: stepsUtc, marker_utc: markerUtc, seasons: seasonArgs.map((arg) => arg.slice(-4)),
      publications, slate: slateEvidence ?? null,
    },
  });
}

main().catch((error) => {
  console.error("[free-refresh] GAGAL:", error);
  process.exitCode = 1;
});
