"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { jamWibOnly, pct, tanggalWib } from "../../lib/web/format";
import { MAKS_LAGA, MAKS_TIKET, bacaOdds, bacaRiwayat, hasilTiket, type HasilUji, type TiketUji } from "../../lib/web/simulasi";

const KUNCI = "bola.simulasi.v1";

function riwayat() {
  try { return localStorage.getItem(KUNCI); } catch { return null; }
}

function ikuti(perbarui: () => void) {
  window.addEventListener("storage", perbarui);
  window.addEventListener(KUNCI, perbarui);
  return () => {
    window.removeEventListener("storage", perbarui);
    window.removeEventListener(KUNCI, perbarui);
  };
}

function catat(tiket: TiketUji[]) {
  localStorage.setItem(KUNCI, JSON.stringify(tiket));
  window.dispatchEvent(new Event(KUNCI));
}

async function periksa(body: object) {
  const res = await fetch("/api/simulasi", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(res.status === 409
    ? "Laga atau edisi berubah. Muat ulang dan pilih lagi."
    : "Data belum bisa diperiksa. Coba lagi.");
  return res.json();
}

const harga = (n: number) => n.toLocaleString("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 6 });

export function SimulasiParlay({ ids, unik, peluang }: {
  ids: string[]; unik: number; peluang: number | null;
}) {
  const [input, setInput] = useState("");
  const [pesan, setPesan] = useState("");
  const [sibuk, setSibuk] = useState(false);
  const odds = bacaOdds(input);
  const salah = !!input.trim() && odds === null;
  if (ids.length < 2 || ids.length > MAKS_LAGA || ids.length !== unik || peluang === null) {
    return <p className="mt-3 text-[13px] text-mid-gray">
      Untuk menyimpan simulasi parlay, pilih 2–10 laga aktif dengan satu pilihan per laga.
    </p>;
  }

  async function simpan() {
    setSibuk(true);
    setPesan("");
    try {
      const { tiket }: { tiket: TiketUji } = await periksa({ aksi: "simpan", ids, odds });
      const semua = bacaRiwayat(riwayat());
      if (semua.some((t) => t.kaki.length === ids.length && t.kaki.every((p) => ids.includes(p.id)))) {
        setPesan("Kombinasi ini sudah ada di riwayat.");
      } else if (semua.length >= MAKS_TIKET) {
        setPesan("Riwayat penuh. Hapus salah satu simulasi dahulu.");
      } else {
        try {
          catat([tiket, ...semua]);
          setPesan("Tersimpan. Cek hasil di Riwayat simulasi.");
        } catch {
          setPesan("Penyimpanan perangkat tidak tersedia.");
        }
      }
    } catch (e) {
      setPesan(e instanceof Error && e.message.startsWith("Laga") ? e.message : "Gagal memeriksa pilihan. Coba lagi.");
    } finally {
      setSibuk(false);
    }
  }

  return (
    <section className="mt-5 border-t border-hairline pt-4 text-[13px] text-mid-gray" aria-label="Simulasi parlay">
      <h3 className="mb-1 text-base font-semibold text-ink">Simulasi parlay</h3>
      <p>Tanpa uang asli. Tiket uji tersimpan di perangkat ini dan terpisah dari FIX-4.</p>
      <label className="mt-3 block">
        Odds desimal total (opsional)
        <input className="mt-1 min-h-[44px] w-full rounded-md border border-hairline bg-surface px-3 text-base text-ink"
          placeholder="Contoh 3,25" inputMode="decimal" value={input} maxLength={15}
          aria-invalid={salah} onChange={(e) => { setInput(e.target.value); setPesan(""); }} />
      </label>
      {salah && <p className="mt-2 text-brick">Gunakan angka di atas 1, maksimal 6 desimal.</p>}
      {odds !== null && <p className="mt-2 tabular-nums">
        Peluang impas {pct(1 / odds, 3)}. Estimasi gabungan {pct(peluang, 3)} dengan asumsi laga independen.
      </p>}
      <button type="button" disabled={sibuk || salah} onClick={simpan}
        className="mt-3 min-h-[44px] w-full rounded-md bg-accent px-3 font-semibold text-kertas disabled:opacity-50">
        {sibuk ? "Memeriksa laga…" : "Simpan tiket uji"}
      </button>
      <p className="mt-1 text-ink" role="status">{pesan}</p>
    </section>
  );
}

export function RiwayatSimulasi() {
  const raw = useSyncExternalStore(ikuti, riwayat, () => null);
  const daftar = useMemo(() => bacaRiwayat(raw), [raw]);
  const [status, setStatus] = useState<Record<string, HasilUji> | null>(null);
  const [gagal, setGagal] = useState(false);
  const [ulang, setUlang] = useState(0);
  useEffect(() => {
    if (!daftar.length) return;
    let batal = false;
    const ids = [...new Set(daftar.flatMap((t) => t.kaki.map((p) => p.id)))];
    periksa({ aksi: "hasil", ids }).then(({ hasil }) => {
      if (!batal) { setStatus(hasil); setGagal(false); }
    }).catch(() => { if (!batal) setGagal(true); });
    return () => { batal = true; };
  }, [daftar, ulang]);
  if (!daftar.length) return null;
  return (
    <section className="mb-6 rounded-xl border border-hairline bg-surface px-4 py-3 text-sm" aria-label="Riwayat simulasi">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h2 className="text-base font-semibold text-ink">Riwayat simulasi ({daftar.length})</h2>
        <button type="button" className="min-h-[44px] text-accent-deep" onClick={() => {
          setStatus(null); setGagal(false); setUlang((n) => n + 1);
        }}>Cek hasil</button>
      </div>
      {gagal && <p role="alert" className="mb-2 text-brick">Hasil belum bisa dimuat. Coba lagi.</p>}
      {daftar.map((t) => {
        const hasil = t.kaki.map((p) => status?.[p.id] ?? "Periksa");
        const label = gagal ? "Belum diperiksa" : status ? hasilTiket(hasil) : "Memeriksa…";
        return (
          <details key={t.waktu} className="border-t border-hairline py-1 text-mid-gray">
            <summary className="cursor-pointer py-3">
              {tanggalWib(t.waktu)}, {jamWibOnly(t.waktu)} WIB · {t.kaki.length} laga · <strong className="text-ink">{label}</strong>
            </summary>
            <p>Estimasi awal {pct(t.gabungan, 3)}{t.odds !== null && ` · Odds input ${harga(t.odds)} · Impas ${pct(1 / t.odds, 3)}`}</p>
            <ul className="my-2">
              {t.kaki.map((p, i) => <li key={p.id} className="border-t border-hairline/50 py-2">
                <p className="font-medium text-ink">{p.laga} · {status && !gagal ? hasil[i] : "—"}</p>
                <p>{p.pilihan} · {pct(p.peluang, 2)} · {tanggalWib(p.mulai)}, {jamWibOnly(p.mulai)} WIB</p>
              </li>)}
            </ul>
            {hasil.includes("Batal") && <p>Laga batal dikeluarkan. Odds awal tidak dihitung ulang.</p>}
            {label === "Periksa" && <p>Ada edisi yang tidak bisa dicocokkan. Hasil tiket ditahan.</p>}
            <button type="button" className="min-h-[44px] text-brick" onClick={() => {
              if (window.confirm("Hapus tiket uji dari perangkat ini?")) {
                try { catat(bacaRiwayat(riwayat()).filter((x) => x.waktu !== t.waktu)); }
                catch { window.alert("Tiket tidak bisa dihapus dari perangkat ini."); }
              }
            }}>Hapus simulasi</button>
          </details>
        );
      })}
    </section>
  );
}
