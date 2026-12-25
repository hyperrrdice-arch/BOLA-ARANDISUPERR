import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { POST } from "../app/api/simulasi/route";
import { getPicksDb } from "../lib/picks/ledger";
import { ensurePublicationSchema } from "../lib/picks/publication";
import { getTheStatsDb, upsertMatch } from "../lib/db/thestats-dataset";
import { combineSlip, evaluateSelection } from "../lib/web/parlay";
import { bacaOdds, bacaRiwayat, buatTiketUji, hasilTiket } from "../lib/web/simulasi";
import type { PilihanPraLaga } from "../lib/web/rekam";

const waktu = "2026-12-25T09:00:00.000Z";
function pilihan(n: number): PilihanPraLaga {
  return {
    pick_uid: `p${n}`, fixture_uid: `f${n}`, match_id: `m${n}`, kickoff_utc: "2026-12-25T10:00:00.000Z",
    home: "A", away: "B", competition_name: "Liga", gate_status: "calibrated", grade: "A",
    market: "1x2", selection: "1", line: "", published_prob: 0.75, probability_basis: "model",
    published_at_utc: waktu, model_prob: 0.75, sources_agree: 1, package_id: n, konflik: null,
  };
}

test("satu edisi per laga, 2–10 laga, hanya setelah terbit dan sebelum kickoff", () => {
  const data = Array.from({ length: 10 }, (_, i) => pilihan(i));
  const tiket = buatTiketUji(data, waktu, 10.5);
  assert.equal(tiket?.gabungan, 0.75 ** 10);
  assert.deepEqual(bacaRiwayat(JSON.stringify([tiket])), [tiket]);
  assert.deepEqual(bacaRiwayat(JSON.stringify([{ ...tiket, gabungan: 1 }])), []);
  assert.deepEqual(bacaRiwayat("rusak"), []);
  assert.equal(buatTiketUji([...data, pilihan(10)], waktu, null), null);
  assert.equal(buatTiketUji([data[0]], waktu, null), null);
  assert.equal(buatTiketUji(data, data[0].kickoff_utc, null), null);
  assert.equal(buatTiketUji(data, "2026-12-25T08:59:59Z", null), null);
  for (const p of [{ fixture_uid: "f0" }, { pick_uid: "p0" }, { published_prob: NaN },
    { published_prob: -1 }, { published_prob: 1.1 }, { published_at_utc: null }, { kickoff_utc: "?" }]) {
    assert.equal(buatTiketUji([data[0], { ...data[1], ...p }], waktu, null), null);
  }
});

test("harga dan hasil tidak mengarang peluang, odds atau pengembalian", () => {
  assert.equal(bacaOdds(" 3,25 "), 3.25);
  assert.equal(bacaOdds("1.01"), 1.01);
  for (const value of ["", "1", "-1", "2x", "2.2.3", "1e8", "Infinity"]) assert.equal(bacaOdds(value), null);
  assert.equal(hasilTiket(["Tepat", "Batal"]), "Tepat");
  assert.equal(hasilTiket(["Tepat", "Menunggu"]), "Menunggu");
  assert.equal(hasilTiket(["Meleset", "Menunggu"]), "Meleset");
  assert.equal(hasilTiket(["Batal", "Batal"]), "Batal");
  assert.equal(hasilTiket(["Periksa", "Tepat"]), "Periksa");
  assert.equal(evaluateSelection([[0.2, 0.9]], "1x2", "2"), null);
  assert.equal(evaluateSelection([[1, -0.1]], "1x2", "2"), null);
  assert.equal(evaluateSelection([[0.4, 0.6]], "1x2", "2"), 0.6);
  assert.equal(combineSlip([{ key: "x", matchId: "a", market: "1x2", selection: "2", prob: NaN, probBasis: "model" }]).combined, null);
});

test("API membaca edisi asli tanpa mengubah ledger dan mengikuti hasil", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bola-simulasi-"));
  const sebelumnya = process.env.DB_DIR;
  process.env.DB_DIR = dir;
  const db = getPicksDb();
  const dataset = getTheStatsDb();
  try {
    ensurePublicationSchema(db);
    const insert = db.prepare(`INSERT INTO picks
      (match_id, fixture_uid, pick_uid, created_utc, kickoff_utc, published_at_utc, model_prob,
       published_prob, source, market, selection, probability_basis, grade, series)
      VALUES (?, ?, ?, ?, ?, ?, 0.75, 0.75, 'live-run', '1x2', '1', 'model', 'A', 'live-run')`);
    const now = new Date().toISOString();
    for (let i = 1; i <= 3; i++) {
      insert.run("m" + i, "f" + i, "p" + i, now,
        new Date(Date.now() + (i === 3 ? -1 : 1) * 3600000).toISOString(), now);
    }
    const kirim = (ids: string[], aksi = "simpan", odds = 2) => POST(new Request("http://localhost/api/simulasi",
      { method: "POST", body: JSON.stringify({ aksi, ids, odds }) }));
    const ids = ["p1", "p2"];
    assert.equal((await kirim(ids, "simpan", 1)).status, 400);
    assert.equal((await kirim(["p1", "p1"])).status, 400);
    assert.equal((await kirim(["p1", "p3"])).status, 409);
    dataset.exec(`CREATE TABLE canonical_fixtures (fixture_uid TEXT PRIMARY KEY, state TEXT,
      kickoff_precision TEXT, kickoff_utc TEXT);
      INSERT INTO canonical_fixtures VALUES ('f1', 'scheduled', 'exact', '2000-01-01T00:00:00Z')`);
    assert.equal((await kirim(ids)).status, 409, "jam kanonik lebih awal dari ledger");
    dataset.exec("UPDATE canonical_fixtures SET state='live', kickoff_utc='2100-01-01T00:00:00Z'");
    assert.equal((await kirim(ids)).status, 409, "sudah live");
    dataset.exec("UPDATE canonical_fixtures SET state='scheduled'");
    const res = await kirim(ids);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).tiket.gabungan, 0.5625);
    assert.equal(db.prepare("SELECT count(*) AS n FROM picks").get()?.n, 3);
    db.prepare("INSERT INTO pick_outcomes VALUES (1, ?, 1, 0, 1)").run(now);
    db.prepare("INSERT INTO pick_voids VALUES (2, 'f2', ?, 'test', 'test')").run(now);
    assert.deepEqual((await (await kirim(ids, "hasil")).json()).hasil, { p1: "Tepat", p2: "Batal" });
    assert.equal((await kirim(ids)).status, 409);
    dataset.exec("INSERT INTO teams (team_id, name) VALUES ('a','A'), ('b','B')");
    const laga = { match_id: "m1", competition_id: "c", season: "s", utc_date: now, status: "finished",
      home_team_id: "a", away_team_id: "b", home_score: 0, away_score: 2 };
    upsertMatch(laga);
    upsertMatch({ ...laga, status: "scheduled", home_score: null, away_score: null });
    upsertMatch({ ...laga, home_score: 4, away_score: null });
    const score = () => dataset.prepare("SELECT status, home_score, away_score FROM matches").get()!;
    assert.deepEqual({ ...score() }, { status: "finished", home_score: 0, away_score: 2 });
    upsertMatch({ ...laga, home_score: 1 });
    assert.equal(score().home_score, 1);
  } finally {
    db.close(); dataset.close();
    if (sebelumnya === undefined) delete process.env.DB_DIR;
    else process.env.DB_DIR = sebelumnya;
    rmSync(dir, { recursive: true, force: true });
  }
});
