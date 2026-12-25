import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  FILTER_UMPAN_BAWAAN,
  halamanUmpan,
  keBuilderPick,
  pulihkanDariUmpan,
} from "../lib/web/pilihan-umpan";
import type { PilihanPraLaga } from "../lib/web/rekam";

function pilihan(n: number, patch: Partial<PilihanPraLaga> = {}): PilihanPraLaga {
  return {
    pick_uid: `p${n}`,
    match_id: `sm_${n}`,
    fixture_uid: `f${n}`,
    kickoff_utc: "2026-12-26T17:00:00Z",
    home: `Tim ${n}`,
    away: "Lawan",
    competition_name: "Liga uji",
    gate_status: "pass",
    grade: "A",
    market: "btts",
    selection: "yes",
    line: "",
    published_prob: 0.6276,
    probability_basis: "model",
    published_at_utc: "2026-12-25T12:00:00Z",
    model_prob: 0.62,
    sources_agree: 1,
    package_id: null,
    konflik: null,
    ...patch,
  };
}

const draft = (n: number, pickUid = `p${n}`) => ({
  pickUid,
  kunciSemantik: `f${n}|btts||yes`,
});

test("pulih mempertahankan ID persis dan fallback tunggal dalam urutan draf", () => {
  const hasil = pulihkanDariUmpan([draft(2), draft(1, "edisi-lama"), draft(1), draft(3)], [
    pilihan(1), pilihan(2),
  ]);
  assert.deepEqual(hasil.pilihan.map((p) => p.key), ["p2", "p1"]);
  assert.equal(hasil.hilang, 1);
});

test("pulih menolak ID dengan semantik berbeda dan fallback ambigu", () => {
  const hasil = pulihkanDariUmpan([draft(1, "p2"), draft(3, "edisi-lama")], [
    pilihan(1), pilihan(2), pilihan(3), pilihan(3, { pick_uid: "alias-p3" }),
  ]);
  assert.deepEqual(hasil, { pilihan: [], hilang: 2 });
});

test("pulih menolak konflik edisi walau ID persis", () => {
  const konflik = {
    nilai: [
      {
        pick_uid: "p1", match_id: "sm_1", published_prob: 0.6276,
        package_id: null, published_at_utc: null,
      },
      {
        pick_uid: "p1-baru", match_id: "sm_1", published_prob: 0.7727,
        package_id: null, published_at_utc: null,
      },
    ],
  };
  assert.deepEqual(
    pulihkanDariUmpan([draft(1), draft(2, "lama")], [
      pilihan(1, { konflik }), pilihan(2, { konflik }),
    ]),
    { pilihan: [], hilang: 2 },
  );
});

function halaman(umpan: PilihanPraLaga[], offset: number, versiKlien: string) {
  return halamanUmpan(umpan, FILTER_UMPAN_BAWAAN, offset, 20, {
    versiKlien,
    buatVersi: (isi) => createHash("sha256").update(isi).digest("hex"),
  });
}

test("41 laga tetap lengkap dan unik saat F1 mulai di antara halaman", () => {
  const awal = Array.from({ length: 41 }, (_, i) => pilihan(i + 1));
  const pertama = halaman(awal, 0, "");
  assert.equal(pertama.pilihan.length, 20);
  const terbaru = [...awal.slice(1), pilihan(42)];
  const kedua = halaman(terbaru, 20, pertama.versi!);
  assert.equal(kedua.gantiDaftar, true);
  assert.notEqual(kedua.versi, pertama.versi);
  assert.equal(kedua.pilihan.length, 40);
  const ketiga = halaman(terbaru, 40, kedua.versi!);
  assert.equal(ketiga.gantiDaftar, undefined);
  assert.deepEqual(
    [...kedua.pilihan, ...ketiga.pilihan].map((p) => p.fixtureUid),
    terbaru.map((p) => p.fixture_uid),
  );
});

test("lanjutan SSR tanpa versi mengganti prefiks dan versi lama bisa dikosongkan", () => {
  const awal = Array.from({ length: 41 }, (_, i) => pilihan(i + 1));
  const legacy = halamanUmpan(awal, FILTER_UMPAN_BAWAAN, 20);
  assert.equal(legacy.versi, undefined);
  assert.equal(legacy.pilihan[0]?.key, "p21");
  const lanjutan = halaman(awal, 20, "");
  assert.equal(lanjutan.gantiDaftar, true);
  assert.equal(lanjutan.pilihan.length, 40);
  const kosong = halaman([], 40, lanjutan.versi!);
  assert.equal(kosong.gantiDaftar, true);
  assert.deepEqual(kosong.pilihan, []);
  assert.equal(kosong.totalLaga, 0);
});

test("fallback model yang tersimpan sebagai effective tidak dilabeli kalibrasi lab", () => {
  const p = pilihan(1, { probability_basis: "effective", effective_source: "stated-fallback" });
  assert.equal(keBuilderPick(p).probBasis, "model");
  assert.equal(keBuilderPick({ ...p, effective_source: "lab-band" }).probBasis, "lab");
});
