import { jsonResponse } from "@/lib/http-json";
import { daftarPilihanPraLaga, hasilPilihanUji, idKonflikIdentitas, jadwalUjiAktif } from "@/lib/web/rekam";
import { MAKS_LAGA, MAKS_TIKET, buatTiketUji } from "@/lib/web/simulasi";

// Verifikasi dengan jam server dan edisi resmi. Kedua operasi hanya membaca ledger.
export async function POST(req: Request) {
  const jawab = (body: unknown, status = 200) =>
    jsonResponse(req, body, { status, headers: { "Cache-Control": "no-store" } });
  const body = await req.json().catch(() => null);
  const ids: unknown = body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAKS_LAGA * MAKS_TIKET ||
      ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 256) ||
      new Set(ids).size !== ids.length) return jawab({ error: "ID pilihan tidak valid." }, 400);
  if (body.aksi === "hasil") {
    const hasil = hasilPilihanUji(ids);
    return hasil ? jawab({ hasil }) : jawab({ error: "Rekam hasil belum tersedia." }, 503);
  }
  if (body.aksi !== "simpan" || ids.length < 2 || ids.length > MAKS_LAGA ||
      !(body.odds === null || (Number.isFinite(body.odds) && body.odds > 1 && body.odds < 1e8))) {
    return jawab({ error: "Periksa jumlah laga dan odds desimal." }, 400);
  }
  const umpan = daftarPilihanPraLaga(new Date().toISOString());
  const konflik = idKonflikIdentitas();
  const pilihan = umpan.filter((p) => ids.includes(p.pick_uid) && !konflik.has(p.match_id));
  const hasil = hasilPilihanUji(ids);
  const now = new Date();
  const tiket = pilihan.length === ids.length && hasil && ids.every((id) => hasil[id] === "Menunggu")
    && jadwalUjiAktif(pilihan, now.getTime())
    ? buatTiketUji(pilihan, now.toISOString(), body.odds) : null;
  return tiket ? jawab({ tiket }) : jawab({
    error: "Periksa ulang pilihan. Laga sudah mulai, edisi berubah, atau identitas belum pasti.",
  }, 409);
}
