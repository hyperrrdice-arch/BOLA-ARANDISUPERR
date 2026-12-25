import { tujuanKembaliDariDetail } from "@/lib/web/jadwal";

/** Hanya bangun ulang URL relatif dari parameter yang dipakai layar asal. */
export function kembaliKeDaftar(asal: string | null, kembali: string | null) {
  if (asal === "pilihan") return { href: "/pilihan", label: "Kembali ke pilihan" };
  if (asal !== "hasil") return tujuanKembaliDariDetail(asal, kembali);

  const awal = new URLSearchParams(kembali ?? "");
  const filter = new URLSearchParams();
  for (const key of ["pasar", "kelas", "liga", "dari", "sampai", "tz", "tab", "tiket"]) {
    const value = awal.get(key);
    if (value) filter.set(key, value.slice(0, 120));
  }
  return {
    href: filter.size ? `/bukti?${filter}` : "/bukti",
    label: "Kembali ke hasil",
  };
}
