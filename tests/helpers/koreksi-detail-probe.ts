/**
 * KOREKSI-DETAIL PROBE — subprocess pembaca Detail untuk suite koreksi
 * kickoff (revisi PR #13 butir 3). Dijalankan dengan cwd = root env
 * fixture; memanggil getMatchDetail asli (lib/web/data.ts) untuk satu
 * match_id (id yang tertera pada kartu Analisa/Jadwal — "href" kartu),
 * lalu mencetak satu baris "PROBE_JSON " berisi apakah analisis ketemu
 * dan paket mana yang terbaca. Probe tidak menilai apa pun — assertion
 * hidup di suite pemanggil.
 *
 * Pakai: tsx tests/helpers/koreksi-detail-probe.ts '<match_id>'
 */
import { getMatchDetail } from "../../lib/web/data";

function main(): void {
  const matchId = process.argv[2] ?? "";
  const d = getMatchDetail(matchId);
  console.log(
    `PROBE_JSON ${JSON.stringify(
      d
        ? { found: true, pkg_id: d.pkg.id, pkg_match_id: d.pkg.match_id }
        : { found: false, pkg_id: null, pkg_match_id: null },
    )}`,
  );
}

main();
