/**
 * BUILD CANONICAL TELEMETRY — melebur team_match_logs per sumber menjadi
 * SATU baris resmi per tim per pertandingan (tabel baru
 * team_match_logs_canonical di thestats_dataset.db), bagian acuan pakem
 * (perintah owner 2026-11-05, fase 4).
 *
 * Kunci kanonik pertandingan: (tanggal kalender, tim kanonik, lawan
 * kanonik, venue) — identitas tim lewat data/team-canonical.json, jadi
 * baris TheStats (source NULL, id tm_) dan baris Sportmonks (id numerik)
 * untuk pertandingan nyata yang sama jatuh ke kunci yang sama. Inilah
 * dobel-hitung yang dulu menggelembungkan form Fenerbahçe.
 *
 * Pemenang per kunci (urutan prioritas sumber):
 *   sportmonks > football-data > thestats (NULL) > master
 * lalu baris dengan xG terisi didahulukan, lalu kelengkapan kolom.
 * Bila pemenang tidak punya xG tapi kembarannya punya, kolom xG diisi
 * dari kembaran terbaik dan ditandai xg_filled_from (asal tercatat).
 * Bila skor antar kembaran TIDAK sama, baris ditandai goals_conflict=1
 * (dipilih tetap per prioritas; daftar contoh di laporan).
 *
 * Tabel asal TIDAK diubah — tabel kanonik adalah lapisan resmi yang
 * dibangun ulang reproduksibel dari tabel asal + registry.
 *
 * Pakai: npx tsx scripts/build-canonical-telemetry.ts
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { rebuildCanonicalTelemetry } from "../lib/db/canonical-telemetry";
import { dbPath } from "../lib/db/paths";

const ROOT = process.cwd();
const DB_PATH = dbPath("thestats_dataset.db");
const REPORT = path.join(ROOT, "tasks/telemetry-canonical-report.md");

function main() {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, "data/team-canonical.json"), "utf8")) as {
    teams: { canonical_id: string; members: { team_id: string }[] }[];
  };
  const canon = new Map<string, string>();
  for (const t of reg.teams) for (const m of t.members) canon.set(m.team_id, t.canonical_id);

  const db = new DatabaseSync(DB_PATH);
  const result = (() => {
    try {
      return rebuildCanonicalTelemetry(db, canon);
    } finally {
      db.close();
    }
  })();
  const { sourceCount, canonCount, twinsMerged, unresolved, xgFills, winnerBySource, conflicts } = result;

  const lines: string[] = [];
  lines.push("# Telemetri Kanonik — Laporan Build (Fase 4)");
  lines.push("");
  lines.push(`Dibangun: ${new Date().toISOString()}`);
  lines.push("");
  lines.push("## Angka");
  lines.push("");
  lines.push(`- Baris asal team_match_logs: **${sourceCount}** (tidak diubah)`);
  lines.push(`- Baris kanonik team_match_logs_canonical: **${canonCount}**`);
  lines.push(`- Baris kembar dilebur: **${twinsMerged}**`);
  lines.push(`- Baris tak ter-resolusi ke registry: **${unresolved}**`);
  lines.push(`- Isi xG dari kembaran (pemenang tak punya xG): **${xgFills}** baris`);
  lines.push(`- Pemenang per sumber: ${[...winnerBySource.entries()].map(([s, n]) => `${s}=${n}`).join(", ")}`);
  lines.push("");
  lines.push("## Contoh konflik skor antar sumber (goals_conflict=1)");
  lines.push("");
  for (const c of conflicts) lines.push(`- \`${c.key}\` — skor tercatat: ${c.scores}`);
  lines.push("");
  lines.push("Prioritas sumber: sportmonks > football-data > thestats (NULL) > master; di dalam sumber yang sama: xG terisi dulu, lalu kolom terlengkap. Konflik skor tetap dipilih per prioritas dan DITANDAI, tidak disembunyikan.");
  lines.push("");
  fs.writeFileSync(REPORT, lines.join("\n"));
  console.log(`asal=${sourceCount} kanonik=${canonCount} kembar-dilebur=${twinsMerged} xg-diisi=${xgFills} tak-teresolusi=${unresolved}`);
  console.log(`pemenang: ${[...winnerBySource.entries()].map(([s, n]) => `${s}=${n}`).join(", ")}`);
  console.log(`tertulis: tabel team_match_logs_canonical + ${REPORT}`);
}

main();
