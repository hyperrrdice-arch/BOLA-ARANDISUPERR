/**
 * GET /api/pilihan — satu halaman daftar pilihan resmi pra-laga.
 *
 * Temuan #3 verifikasi produksi: halaman /pilihan tidak lagi mengirim
 * seluruh umpan + semua matriks sebagai props. Route ini menjalankan
 * saringan yang sama di server atas SELURUH umpan (pencarian menjangkau
 * hasil di luar halaman pertama) dan mengembalikan ringkasan
 * `batas` kelompok laga utuh mulai dari `offset` (kelompok), plus
 * total terfilter. Matriks tidak pernah ikut di sini.
 *
 * Parameter: kelas=AB|A|ALL, q=<teks>, tanggal=YYYY-MM-DD,
 * offset=<kelompok>, batas=<kelompok per halaman>.
 * Klien berversi mengirim versi=<nilai terakhir> (kosong untuk SSR awal).
 * Jika hasil berubah saat menambah halaman, respons memuat ulang prefiks
 * hingga offset + batas dan menandainya dengan gantiDaftar.
 */
import { createHash } from "node:crypto";
import { jsonResponse } from "@/lib/http-json";
import { daftarPilihanPraLaga } from "@/lib/web/rekam";
import {
  halamanUmpan,
  LAGA_PER_HALAMAN,
  type FilterUmpan,
} from "@/lib/web/pilihan-umpan";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const kelasMentah = searchParams.get("kelas") ?? "AB";
  const kelas: FilterUmpan["kelas"] =
    kelasMentah === "A" || kelasMentah === "ALL" ? kelasMentah : "AB";
  const filter: FilterUmpan = {
    kelas,
    q: searchParams.get("q") ?? "",
    tanggal: searchParams.get("tanggal") ?? "",
  };
  const offsetMentah = Number(searchParams.get("offset"));
  const offset = Number.isFinite(offsetMentah) ? Math.max(0, Math.floor(offsetMentah)) : 0;
  const batasMentah = Math.floor(Number(searchParams.get("batas")) || LAGA_PER_HALAMAN);
  const batas = Math.min(Math.max(batasMentah, 1), 100);

  const umpan = daftarPilihanPraLaga(new Date().toISOString());
  const versiKlien = searchParams.get("versi");
  const paginasi = versiKlien === null ? undefined : {
    versiKlien,
    buatVersi: (isi: string) => createHash("sha256").update(isi).digest("hex"),
  };
  return jsonResponse(req, halamanUmpan(umpan, filter, offset, batas, paginasi), {
    headers: { "Cache-Control": "no-store" },
  });
}
