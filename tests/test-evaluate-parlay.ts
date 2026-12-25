import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/evaluate-parlay.ts", import.meta.url));
const at = (day: number, hour: string) => `2026-12-${String(day).padStart(2, "0")}T${hour}:00.000Z`;

function fixture(directory: string, official: boolean) {
  const picks = join(directory, "picks #fixture.db");
  const market = join(directory, "market_snapshots.db");
  const dataset = join(directory, "thestats_dataset.db");
  const db = new DatabaseSync(picks);
  const odds = new DatabaseSync(market);
  const identity = new DatabaseSync(dataset);
  try {
    db.exec(`CREATE TABLE picks (id INTEGER PRIMARY KEY, created_utc TEXT, match_id TEXT,
      fixture_uid TEXT, competition_canonical_id TEXT, kickoff_utc TEXT, kickoff_at_issue_utc TEXT,
      market TEXT, selection TEXT, line TEXT, published_prob REAL, published_at_utc TEXT,
      decision_at_utc TEXT, odds_bookmaker TEXT, odds_period TEXT, odds_line TEXT, odds_decimal REAL,
      odds_captured_utc TEXT, duplicate_of INTEGER, pick_uid TEXT, input_snapshot_id TEXT);
      CREATE TABLE pick_outcomes (pick_id INTEGER PRIMARY KEY, hit INTEGER, resolved_utc TEXT);
      CREATE TABLE pick_voids (pick_id INTEGER PRIMARY KEY, voided_utc TEXT, reason TEXT);
      CREATE TABLE fix4_tickets (ticket_uid TEXT PRIMARY KEY, date_wib TEXT, decision_ts TEXT, created_utc TEXT,
        expected_hit_prob REAL, policy_version TEXT);
      CREATE TABLE fix4_ticket_legs (ticket_uid TEXT, position INTEGER, pick_id INTEGER, match_id TEXT,
        market TEXT, selection TEXT, published_prob REAL);
      CREATE TABLE fix4_daily_decisions (date_wib TEXT, status TEXT, decision_ts TEXT, created_utc TEXT,
        ticket_uid TEXT, reason TEXT);`);
    odds.exec(`CREATE TABLE market_snapshots (id INTEGER PRIMARY KEY, fixture_id TEXT, source TEXT,
      bookmaker TEXT, market TEXT, line REAL, odds_raw_json TEXT, first_observed TEXT, captured_at TEXT, revision INTEGER);`);
    identity.exec(`CREATE TABLE canonical_fixtures (fixture_uid TEXT PRIMARY KEY, competition_id TEXT,
      home_cid TEXT, away_cid TEXT, created_at TEXT);`);
    const addPick = db.prepare("INSERT INTO picks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const addOutcome = db.prepare("INSERT INTO pick_outcomes VALUES (?, ?, ?)");
    const addFixture = identity.prepare("INSERT OR IGNORE INTO canonical_fixtures VALUES (?, ?, ?, ?, ?)");
    const addMarket = odds.prepare("INSERT INTO market_snapshots VALUES (?, ?, 'api-football', ?, '1x2', NULL, ?, ?, ?, ?)");
    const addTicket = db.prepare("INSERT INTO fix4_tickets VALUES (?, ?, ?, ?, ?, ?)");
    const addLeg = db.prepare("INSERT INTO fix4_ticket_legs VALUES (?, ?, ?, ?, ?, ?, ?)");
    const addDecision = db.prepare("INSERT INTO fix4_daily_decisions VALUES (?, ?, ?, ?, ?, ?)");
    const add = (day: number, leg: number, settings: { late?: boolean; uid?: string; hit?: number; pair?: string;
      resolved?: string; price?: number | null; probability?: number; migrated?: boolean } = {}) => {
      const id = 10 * day + leg;
      const uid = settings.uid ?? `fx${id}`;
      const timestamp = at(day, settings.late ? "07:01" : "06:00");
      const price = settings.price === undefined ? 2 : settings.price;
      addPick.run(id, timestamp, `m${id}`, uid, "liga", at(day, "10:00"), at(day, "10:00"),
        "1x2", "1", "", settings.probability ?? 0.85, timestamp, timestamp, "Book", "prematch", "",
        price, at(day, "05:00"), null, `pk${id}`, settings.migrated ? null : `input${id}`);
      addFixture.run(uid, "liga", `home${settings.pair ?? id}`, `away${settings.pair ?? id}`, at(1, "00:00"));
      if (settings.resolved !== "none") addOutcome.run(id, settings.hit ?? 1, settings.resolved ?? at(day, "12:00"));
      return id;
    };
    if (official) {
      for (const day of [1, 2, 3, 4, 7]) {
        const date = at(day, "07:00").slice(0, 10);
        addTicket.run(`t${day}`, date, at(day, "07:00"), at(day, "07:10"), 0.75 ** 4, "fix4-2026-11-25");
        addDecision.run(date, "PUBLISHED", at(day, "07:00"), at(day, "07:10"), `t${day}`, null);
        for (const leg of [1, 2, 3, 4]) {
          const id = add(day, leg, { price: day === 1 && leg === 1 ? null : 2,
            resolved: day === 4 && leg === 1 ? at(10, "12:00") : day === 2 && leg === 4 ? "none" : undefined,
            hit: day === 2 && leg === 1 ? 0 : 1, uid: day === 7 && leg === 2 ? "fx71" : undefined });
          addLeg.run(`t${day}`, leg, id, `m${id}`, "1x2", "1", 0.75);
        }
      }
      db.prepare("INSERT INTO pick_voids VALUES (31, ?, 'provider_cancelled')").run(at(3, "11:00"));
      addDecision.run(at(5, "07:00").slice(0, 10), "ABSTAIN", at(5, "07:00"), at(5, "07:10"), null, "insufficient_candidates");
      for (const leg of [1, 2, 3, 4]) add(6, leg);
      addMarket.run(1, "m11", "Book", '{"home":2}', at(1, "06:40"), at(1, "06:40"), 1);
      addMarket.run(2, "m11", "Book", '{"home":8}', at(1, "06:40"), at(1, "07:05"), 2);
      addMarket.run(3, "m11", "Book", '{"home":9}', at(1, "10:01"), at(1, "10:01"), 3);
      addMarket.run(4, "m11", "Other", '{"home":10}', at(1, "06:50"), at(1, "06:50"), 1);
      addMarket.run(5, "m11", "Stale", '{"home":3}', "2026-11-30T18:00:00Z", at(1, "06:59"), 1);
    } else {
      add(1, 1, { probability: 0.95 });
      add(1, 2, { probability: 0.94, uid: "fx11" });
      add(1, 3, { probability: 0.93, late: true });
      add(1, 4);
      add(1, 5);
      add(1, 6);
      add(1, 7, { migrated: true, probability: 0.99 });
      add(2, 1);
      add(3, 1, { pair: "shared" });
      add(3, 2, { pair: "shared" });
      add(3, 3);
      add(3, 4);
    }
  } finally {
    identity.close();
    odds.close();
    db.close();
  }
  return { picks, market, dataset };
}

function cli(picks: string, market: string, dataset: string, ...extra: string[]) {
  return JSON.parse(execFileSync(process.execPath, [script, "--picks", picks, "--market", market, "--dataset", dataset,
    "--from", "2026-12-01", "--to", "2026-12-07", "--as-of", at(8, "07:00"), "--feed-leagues", "liga", ...extra],
    { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } }));
}

function fixtureDirectory() {
  return mkdtempSync(join(fileURLToPath(new URL("..", import.meta.url)), ".parlay-test-"));
}

test("memutar tiket tersimpan, menjaga harga cutoff dan mengukur settlement", () => {
  const directory = fixtureDirectory();
  try {
    const { picks, market, dataset } = fixture(directory, true);
    const names = readdirSync(directory);
    const bytes = names.map((name) => readFileSync(join(directory, name)));
    const report = cli(picks, market, dataset);
    assert.equal(report.mode, "stored");
    assert.equal(report.requested_days, 7);
    assert.equal(report.days_without_stored_evidence, 1);
    assert.equal(report.decisions.at(-2).status, "ABSTAIN");
    assert.deepEqual(report.tickets.map((ticket: { status: string }) => ticket.status), ["win", "loss", "void", "pending", "invalid"]);
    assert.equal(report.tickets[0].legs[0].published_prob, 0.75);
    assert.equal(report.tickets[0].legs[0].ticket_quote.snapshot_id, 1);
    assert.equal(report.tickets[0].legs[0].prices.some((quote: { bookmaker: string }) => quote.bookmaker === "Stale"), false);
    assert.equal(report.tickets[0].price_decimal, 16);
    assert.equal(report.tickets[0].break_even_hit_rate, 1 / 16);
    assert.equal(report.tickets[3].legs[0].resolved_utc, null);
    assert.equal(report.summary.priced_settled_tickets, 2);
    assert.equal(report.summary.legs, 20);
    const q = 0.75 ** 4;
    assert.equal(report.summary.brier_independence, ((1 - q) ** 2 + q ** 2) / 2);
    assert.equal(report.summary.net_units, 14);
    assert.equal(report.summary.roi_units, 7);
    const other = cli(picks, market, dataset, "--bookmaker", "Other");
    assert.equal(other.summary.net_units, null);
    assert.equal(other.summary.roi_units, null);
    assert.equal(other.summary.ticket_hit_rate, 0.5);
    assert.deepEqual(readdirSync(directory), names);
    names.forEach((name, index) => assert.deepEqual(readFileSync(join(directory, name)), bytes[index]));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rekonstruksi memakai cutoff, UID unik dan menahan pasangan meragukan", () => {
  const directory = fixtureDirectory();
  try {
    const { picks, market, dataset } = fixture(directory, false);
    const report = cli(picks, market, dataset);
    assert.equal(report.mode, "reconstructed");
    assert.deepEqual(report.tickets[0].legs.map((leg: { pick_id: number }) => leg.pick_id), [11, 14, 15, 16]);
    assert.equal(report.reconstruction_days[1].outcome, "insufficient_eligible_evidence");
    assert.equal(report.reconstruction_days[2].outcome, "evidence_rejected");
    assert.deepEqual(report.tickets[1].reasons, ["possible_duplicate_team_pair"]);
    assert.equal(report.summary.settled_tickets, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pasangan tim yang bertemu lagi di tahap berbeda bukan laga duplikat", () => {
  const directory = fixtureDirectory();
  try {
    const { picks, market, dataset } = fixture(directory, true);
    const identity = new DatabaseSync(dataset);
    identity.exec(`ALTER TABLE canonical_fixtures ADD COLUMN kickoff_precision TEXT DEFAULT 'exact';
      ALTER TABLE canonical_fixtures ADD COLUMN kickoff_utc TEXT;
      ALTER TABLE canonical_fixtures ADD COLUMN stage_or_leg TEXT;
      UPDATE canonical_fixtures SET home_cid='same', away_cid='pair', stage_or_leg='leg 1',
        kickoff_utc='2026-12-01T10:00:00Z' WHERE fixture_uid IN ('fx11','fx12');
      UPDATE canonical_fixtures SET kickoff_utc='2026-12-01T16:00:00Z' WHERE fixture_uid='fx12'`);
    identity.close();
    assert.equal(cli(picks, market, dataset).tickets[0].status, "invalid");
    const proof = new DatabaseSync(dataset);
    proof.exec("UPDATE canonical_fixtures SET stage_or_leg='leg 2' WHERE fixture_uid='fx12'");
    proof.close();
    assert.equal(cli(picks, market, dataset).tickets[0].status, "win");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("menolak membuka DB dengan WAL yang belum kosong", () => {
  const directory = fixtureDirectory();
  const picks = join(directory, "picks.db");
  const db = new DatabaseSync(picks);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE picks (id INTEGER PRIMARY KEY);");
    const result = spawnSync(process.execPath, [script, "--picks", picks, "--from", "2026-12-01", "--to", "2026-12-07",
      "--as-of", at(8, "07:00")], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /snapshot standalone/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
