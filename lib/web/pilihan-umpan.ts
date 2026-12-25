/**
 * UMPAN PILIHAN — bentuk data bersama halaman /pilihan (temuan #3
 * verifikasi produksi: beban awal).
 *
 * Dulu halaman mengirim SELURUH pilihan resmi + matriks skor SEMUA
 * paket sebagai props serial (±3,5 MB dokumen terukur produksi).
 * Sekarang:
 * - server hanya mengirim ringkasan 20 kelompok laga pertama + total
 *   terfilter (`halamanUmpan`); halaman berikutnya dan pencarian
 *   diambil dari route /api/pilihan yang menjalankan fungsi yang sama
 *   di server atas SELURUH umpan;
 * - matriks TIDAK pernah ikut di sini — diambil lazy per paket lewat
 *   /api/pilihan/matriks hanya saat benar-benar diperlukan builder;
 * - pemulihan draf berjalan di server (`pulihkanDariUmpan` lewat
 *   /api/pilihan/pulih): entri tersimpan divalidasi terhadap umpan
 *   terbaru dengan aturan lib/web/draf.ts yang sama.
 *
 * Fungsi di file ini murni atas baris umpan `PilihanPraLaga` — aman
 * dipakai server (halaman + route) maupun klien (pengelompokan
 * halaman yang terakumulasi).
 */
import { kunciTanggal } from "./format";
import { teksPembanding as formatTeksPembanding } from "./sumber-peluang";
import { lipatTeks } from "./jadwal";
import {
  kunciSemantikPilihan,
  type EntriDraf,
} from "./draf";
import type { PilihanPraLaga } from "./rekam";

/** Satu pilihan resmi dalam bentuk yang dirender builder. */
export interface BuilderPick {
  key: string;
  /** ID provider untuk tautan detail. */
  matchId: string;
  /** UID laga fisik kanonik — kunci kelompok & hitungan laga unik. */
  fixtureUid: string;
  kickoffUtc: string;
  home: string;
  away: string;
  competitionName: string;
  gateStatus: string;
  grade: string;
  market: string;
  selection: string;
  /** Garis pasar ternormalisasi — bagian kunci semantik kejadian. */
  line: string;
  /** Peluang saat terbit (beku K2). */
  prob: number;
  /** "lab" = basis effective (koreksi lab beku); "model" = peluang model beku. */
  probBasis: "lab" | "model";
  /** Basis peluang terbit mentah dari ledger (effective/model/…) untuk label. */
  basisTerbit: string | null;
  /**
   * Label basis menurut aturan B2.2b (proyeksi bersama
   * lib/web/sumber-peluang atas baris edisi resmi yang sama) — aditif
   * opsional; absen pada baris umpan lama tanpa proyeksi.
   */
  labelBasis?: string;
  /** Keterangan basis B2.2b ("Disesuaikan dari uji historis" dsb.). */
  keteranganBasis?: string | null;
  /**
   * Teks pembanding pasar siap tampil (B2.2b): "Pembanding pasar ·
   * [bookmaker] · Tercatat …" / "Model saja" / "…belum terverifikasi";
   * null = tanpa keterangan pembanding. BUKAN raw odds — payload
   * daftar tetap ringkas dan matriks tetap lazy.
   */
  teksPembanding?: string | null;
  /** Waktu terbit pilihan (ISO UTC) — ditampilkan di samping basis. */
  publishedAtUtc: string | null;
  /** Peluang model mentah, referensi. */
  modelProb: number;
  sourcesAgree: number;
  packageId: number | null;
  /**
   * Konflik edisi resmi (brief §4): >1 edisi mengaku resmi dengan angka
   * terbit berbeda. Pilihan ditahan dari gabungan sampai konflik
   * selesai; jejak nilainya ditampilkan, tidak dipilih diam-diam.
   */
  konflik?: { nilai: { prob: number; matchId: string }[] } | null;
}

/** Petakan satu baris umpan resmi ke bentuk builder (tanpa matriks). */
export function keBuilderPick(p: PilihanPraLaga): BuilderPick {
  return {
    key: p.pick_uid,
    matchId: p.match_id,
    fixtureUid: p.fixture_uid,
    kickoffUtc: p.kickoff_utc,
    home: p.home,
    away: p.away,
    competitionName: p.competition_name,
    gateStatus: p.gate_status,
    grade: p.grade,
    market: p.market,
    selection: p.selection,
    line: p.line,
    // Peluang builder = peluang SAAT TERBIT (beku K2). Basisnya memetakan
    // basis terbit: effective → koreksi lab yang dibekukan ("lab"),
    // model → peluang model saat terbit ("model").
    prob: p.published_prob,
    probBasis: p.probability_basis === "effective" && p.effective_source !== "stated-fallback" ? "lab" : "model",
    basisTerbit: p.probability_basis,
    labelBasis: p.sumber?.label_basis,
    keteranganBasis: p.sumber?.keterangan_basis ?? null,
    teksPembanding: p.sumber ? formatTeksPembanding(p.sumber.pembanding) : null,
    publishedAtUtc: p.published_at_utc,
    modelProb: p.model_prob,
    sourcesAgree: p.sources_agree,
    packageId: p.package_id,
    konflik: p.konflik
      ? { nilai: p.konflik.nilai.map((n) => ({ prob: n.published_prob, matchId: n.match_id })) }
      : null,
  };
}

/** Keadaan saring daftar pilihan — semantik sama persis dengan saringan klien lama. */
export interface FilterUmpan {
  /** "AB" = kelas A + B (bawaan), "A" = A saja, "ALL" = semua kelas. */
  kelas: "AB" | "A" | "ALL";
  /** Pencarian teks bebas atas nama tim/kompetisi (lipat aksen). */
  q: string;
  /** Kunci tanggal WIB (YYYY-MM-DD) atau "" untuk semua tanggal. */
  tanggal: string;
}

export const FILTER_UMPAN_BAWAAN: FilterUmpan = { kelas: "AB", q: "", tanggal: "" };

/** Saring umpan: kelas → tanggal → pencarian (menjangkau SELURUH hasil). */
export function saringUmpan(picks: PilihanPraLaga[], f: FilterUmpan): PilihanPraLaga[] {
  const keep = (g: string) =>
    f.kelas === "ALL" ? true : f.kelas === "A" ? g === "A" : g === "A" || g === "B";
  const kueri = lipatTeks(f.q).trim();
  return picks.filter((p) => {
    if (!keep(p.grade)) return false;
    if (f.tanggal && kunciTanggal(p.kickoff_utc) !== f.tanggal) return false;
    if (
      kueri &&
      ![p.home, p.away, p.competition_name].some((n) => lipatTeks(n).includes(kueri))
    )
      return false;
    return true;
  });
}

/**
 * Kelompokkan pilihan per laga fisik: urutan kelompok mengikuti
 * kemunculan pertama di umpan (umpan menaik per sepak mula); di dalam
 * kelompok, peluang terbit tertinggi lebih dulu.
 */
export function kelompokkanPilihan<T extends { fixtureUid: string; prob: number }>(
  picks: T[],
): T[][] {
  const map = new Map<string, T[]>();
  for (const p of picks) {
    const arr = map.get(p.fixtureUid);
    if (arr) arr.push(p);
    else map.set(p.fixtureUid, [p]);
  }
  return [...map.values()].map((g) => [...g].sort((a, b) => b.prob - a.prob));
}

/** Jumlah kelompok laga per halaman daftar (brief §3D.1). */
export const LAGA_PER_HALAMAN = 20;

export interface HalamanUmpan {
  /** Ringkasan pilihan pada halaman ini (kelompok utuh, tanpa matriks). */
  pilihan: BuilderPick[];
  /** Total pilihan atas SELURUH hasil terfilter. */
  totalPilihan: number;
  /** Total kelompok laga atas SELURUH hasil terfilter. */
  totalLaga: number;
  /** Versi hasil terfilter untuk klien yang meminta paginasi berversi. */
  versi?: string;
  /** Ganti daftar terakumulasi dengan hasil ini, termasuk bila kosong. */
  gantiDaftar?: true;
}

/**
 * Satu halaman daftar dari umpan: saring seluruh hasil, kelompokkan,
 * lalu ambil `batasLaga` kelompok utuh mulai dari `offsetLaga`.
 */
export function halamanUmpan(
  umpan: PilihanPraLaga[],
  filter: FilterUmpan,
  offsetLaga: number,
  batasLaga: number = LAGA_PER_HALAMAN,
  paginasi?: { versiKlien: string; buatVersi: (isi: string) => string },
): HalamanUmpan {
  const tersaring = saringUmpan(umpan, filter).map(keBuilderPick);
  const kelompok = kelompokkanPilihan(tersaring);
  const versi = paginasi?.buatVersi(JSON.stringify(kelompok));
  const gantiDaftar = paginasi !== undefined && offsetLaga > 0 && versi !== paginasi.versiKlien;
  const halaman = kelompok.slice(gantiDaftar ? 0 : offsetLaga, offsetLaga + batasLaga);
  return {
    pilihan: halaman.flat(),
    totalPilihan: tersaring.length,
    totalLaga: kelompok.length,
    ...(versi === undefined ? {} : { versi }),
    ...(gantiDaftar ? { gantiDaftar: true } : {}),
  };
}

/**
 * Pemulihan draf di server: entri tersimpan (ID + kunci semantik)
 * divalidasi terhadap umpan terbaru memakai aturan lib/web/draf.ts —
 * yang pulih adalah baris umpan terbaru itu sendiri (snapshot resmi
 * saat terbit), bukan angka dari perangkat.
 */
export function pulihkanDariUmpan(
  entri: EntriDraf[],
  umpan: PilihanPraLaga[],
): { pilihan: BuilderPick[]; hilang: number } {
  const perUid = new Map<string, BuilderPick[]>();
  const perSemantik = new Map<string, BuilderPick[]>();
  function catat(indeks: Map<string, BuilderPick[]>, kunci: string, pilihan: BuilderPick) {
    const baris = indeks.get(kunci);
    if (baris) baris.push(pilihan);
    else indeks.set(kunci, [pilihan]);
  }
  const semantik = (p: BuilderPick) =>
    kunciSemantikPilihan(p.fixtureUid, p.market, p.line, p.selection);
  for (const baris of umpan) {
    const p = keBuilderPick(baris);
    catat(perUid, p.key, p);
    catat(perSemantik, semantik(p), p);
  }

  const pilihan: BuilderPick[] = [];
  const sudah = new Set<string>();
  let hilang = 0;
  for (const e of entri) {
    const kunci = e.kunciSemantik;
    if (sudah.has(kunci)) continue;
    const edisi = perSemantik.get(kunci) ?? [];
    const persis = perUid.get(e.pickUid);
    const kandidat = persis ?? edisi;
    const p = kandidat.length === 1 ? kandidat[0] : undefined;
    // ID yang masih ada wajib menunjuk kejadian yang sama. Fallback
    // semantik hanya berlaku bila ada satu pilihan dan ID-nya juga unik.
    if (!p || semantik(p) !== kunci || perUid.get(p.key)?.length !== 1 ||
        edisi.some((baris) => baris.konflik || baris.prob !== p.prob)) {
      hilang++;
      continue;
    }
    sudah.add(kunci);
    pilihan.push(p);
  }
  return { pilihan, hilang };
}
