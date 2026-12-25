import type { PilihanPraLaga } from "./rekam";
import { labelPilihan } from "./format";

export type HasilUji = "Tepat" | "Meleset" | "Batal" | "Menunggu" | "Periksa";
export type KakiUji = {
  id: string;
  laga: string;
  pilihan: string;
  mulai: string;
  terbit: string;
  peluang: number;
};
export type TiketUji = {
  waktu: string;
  kaki: KakiUji[];
  odds: number | null;
  gabungan: number;
};

export const MAKS_TIKET = 10;
export const MAKS_LAGA = 10;

// Harga total dari pengguna, termasuk pengembalian modal. Hindari parseFloat("2x").
export function bacaOdds(input: string): number | null {
  const value = input.trim().replace(",", ".");
  if (!/^\d{1,8}(\.\d{1,6})?$/.test(value)) return null;
  const n = Number(value);
  return n > 1 ? n : null;
}

export function buatTiketUji(
  pilihan: PilihanPraLaga[], waktu: string, odds: number | null,
): TiketUji | null {
  const now = Date.parse(waktu);
  if (!Number.isFinite(now) || pilihan.length < 2 || pilihan.length > MAKS_LAGA ||
      (odds !== null && (!Number.isFinite(odds) || odds <= 1 || odds >= 1e8))) return null;
  const ids = new Set<string>();
  const laga = new Set<string>();
  const kaki: KakiUji[] = [];
  for (const p of pilihan) {
    const published = p.published_at_utc;
    if (p.konflik || !p.pick_uid || !p.fixture_uid || !published ||
        !(Date.parse(published) <= now && now < Date.parse(p.kickoff_utc)) ||
        !Number.isFinite(p.published_prob) || p.published_prob < 0 || p.published_prob > 1 ||
        ids.has(p.pick_uid) || laga.has(p.fixture_uid)) return null;
    ids.add(p.pick_uid);
    laga.add(p.fixture_uid);
    kaki.push({
      id: p.pick_uid, laga: `${p.home} vs ${p.away}`,
      pilihan: labelPilihan(p.market, p.selection, p.home, p.away),
      mulai: p.kickoff_utc, terbit: published, peluang: p.published_prob,
    });
  }
  return { waktu, kaki, odds, gabungan: kaki.reduce((a, p) => a * p.peluang, 1) };
}

export function hasilTiket(hasil: HasilUji[]): HasilUji {
  if (!hasil.length || hasil.includes("Periksa")) return "Periksa";
  if (hasil.includes("Meleset")) return "Meleset";
  if (hasil.includes("Menunggu")) return "Menunggu";
  return hasil.every((h) => h === "Batal") ? "Batal" : "Tepat";
}

// Riwayat hanya ada di perangkat. Jangan percayai angka atau struktur dari localStorage.
export function bacaRiwayat(raw: string | null): TiketUji[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data.filter((t: TiketUji) => t && Number.isFinite(Date.parse(t.waktu)) &&
      (t.odds === null || (Number.isFinite(t.odds) && t.odds > 1 && t.odds < 1e8)) &&
      Array.isArray(t.kaki) && t.kaki.length >= 2 && t.kaki.length <= MAKS_LAGA &&
      t.kaki.every((p) => p && typeof p.id === "string" && !!p.id && p.id.length <= 256 &&
        typeof p.laga === "string" && typeof p.pilihan === "string" &&
        Date.parse(p.terbit) <= Date.parse(t.waktu) && Date.parse(t.waktu) < Date.parse(p.mulai) &&
        Number.isFinite(p.peluang) && p.peluang >= 0 && p.peluang <= 1) &&
      new Set(t.kaki.map((p) => p.id)).size === t.kaki.length &&
      t.gabungan === t.kaki.reduce((a, p) => a * p.peluang, 1)
    ).slice(0, MAKS_TIKET);
  } catch {
    return [];
  }
}
