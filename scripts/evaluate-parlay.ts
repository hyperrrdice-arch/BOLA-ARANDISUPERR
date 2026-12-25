/** Replay offline atas salinan SQLite yang sudah di-checkpoint. Hasil JSON ke stdout. */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { independentlyScheduled, type FixtureSchedule } from "../lib/picks/fixture-schedule.ts";

const DAY = 86_400_000;
const MAX_QUOTE_AGE = 12 * 3_600_000;
const FIX4_SIZE = 4;
const FIX4_MIN_PROBABILITY = 0.72;
const KNOWN_FIX4_POLICY = "fix4-2026-11-25";

interface Options {
  from: string;
  to: string;
  asOf: string;
  bookmaker?: string;
  feedLeagues?: ReadonlySet<string>;
}

interface TicketRow {
  ticket_uid: string;
  date_wib: string;
  decision_ts: string;
  created_utc: string;
  expected_hit_prob: number | null;
  policy_version: string;
}

interface LegRow {
  position: number;
  pick_id: number;
  ledger_id: number | null;
  match_id: string;
  market: string;
  selection: string;
  published_prob: number;
  fixture_uid: string | null;
  competition_canonical_id: string | null;
  kickoff_utc: string | null;
  kickoff_at_issue_utc: string | null;
  pick_created_utc: string | null;
  pick_published_utc: string | null;
  line: string | null;
  decision_at_utc: string | null;
  odds_bookmaker: string | null;
  odds_period: string | null;
  odds_line: string | null;
  odds_decimal: number | null;
  odds_captured_utc: string | null;
  hit: number | null;
  resolved_utc: string | null;
  voided_utc: string | null;
  void_reason: string | null;
}

interface DayDecision {
  date_wib: string;
  status: string;
  decision_ts: string;
  created_utc: string;
  ticket_uid: string | null;
  reason: string | null;
}

interface Quote {
  bookmaker: string;
  decimal: number;
  available_at_utc: string;
  source: string;
  snapshot_id: number | null;
}

type LegStatus = "hit" | "miss" | "void" | "pending" | "invalid";

function instant(value: string | null): number {
  return typeof value === "string" && /T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

function cutoff(date: string): number {
  const ms = instant(`${date}T07:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new Error(`Tanggal WIB tidak valid: ${date}`);
  }
  return ms;
}

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map((r) => r.name));
}

function openSnapshot(file: string): DatabaseSync {
  const absolute = resolve(file);
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = `${absolute}${suffix}`;
    if (existsSync(sidecar) && statSync(sidecar).size > 0) {
      throw new Error(`Butuh snapshot standalone yang sudah di-checkpoint: ${file}`);
    }
  }
  const url = pathToFileURL(absolute);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url.href, { readOnly: true });
}

function prepareLedger(db: DatabaseSync) {
  const picks = columns(db, "picks");
  if (!picks.has("id")) throw new Error("Skema picks.db tidak ditemukan");
  const outcomes = columns(db, "pick_outcomes");
  const voids = columns(db, "pick_voids");
  const pick = (name: string) => picks.has(name) ? `p.${name}` : "NULL";
  const hasOutcomes = outcomes.has("pick_id") && outcomes.has("hit") && outcomes.has("resolved_utc");
  const hasVoids = voids.has("pick_id") && voids.has("voided_utc") && voids.has("reason");
  const fields = `p.id AS ledger_id, ${pick("created_utc")} AS pick_created_utc,
    ${pick("published_at_utc")} AS pick_published_utc,
    ${["fixture_uid", "competition_canonical_id", "kickoff_utc", "kickoff_at_issue_utc", "line", "decision_at_utc",
      "odds_bookmaker", "odds_period", "odds_line", "odds_decimal", "odds_captured_utc"].map((name) => `${pick(name)} AS ${name}`).join(", ")},
    ${hasOutcomes ? "o.hit, o.resolved_utc" : "NULL AS hit, NULL AS resolved_utc"},
    ${hasVoids ? "v.voided_utc, v.reason AS void_reason" : "NULL AS voided_utc, NULL AS void_reason"}`;
  const joins = `${hasOutcomes ? "LEFT JOIN pick_outcomes o ON o.pick_id = p.id" : ""}
    ${hasVoids ? "LEFT JOIN pick_voids v ON v.pick_id = p.id" : ""}`;
  return { picks, fields, joins };
}

function readPairLookup(dataset?: DatabaseSync): StatementSync | undefined {
  if (!dataset) return undefined;
  const schema = columns(dataset, "canonical_fixtures");
  if (!["fixture_uid", "competition_id", "home_cid", "away_cid", "created_at"].every((name) => schema.has(name))) {
    throw new Error("Skema canonical_fixtures yang diperlukan tidak ditemukan");
  }
  const fields = ["kickoff_utc", "kickoff_precision", "stage_or_leg"]
    .map((key) => schema.has(key) ? key : `NULL AS ${key}`);
  const aliases = columns(dataset, "fixture_aliases");
  const provider = ["source", "source_match_id", "fixture_uid", "first_seen_utc"].every((key) => aliases.has(key))
    ? `(SELECT CASE WHEN count(*) = 1 THEN min(source_match_id) END FROM fixture_aliases a
         WHERE a.fixture_uid = c.fixture_uid AND a.source = 'sportmonks' AND a.source_match_id GLOB 'sm_[0-9]*'
           AND julianday(a.first_seen_utc) <= julianday(?2))`
    : "NULL";
  return dataset.prepare(`SELECT competition_id, home_cid, away_cid, created_at, ${fields.join(", ")},
    ${provider} AS sportmonksId FROM canonical_fixtures c WHERE c.fixture_uid = ?1 AND ?2 IS NOT NULL`);
}

function pairKey(lookup: StatementSync | undefined, leg: LegRow, cutoffMs: number) {
  if (!lookup || !leg.fixture_uid || !Number.isFinite(cutoffMs)) return null;
  const row = lookup.get({ "?1": leg.fixture_uid, "?2": new Date(cutoffMs).toISOString() }) as (FixtureSchedule & {
    competition_id: string | null; home_cid: string | null; away_cid: string | null; created_at: string;
  }) | undefined;
  if (!row?.competition_id || !row.home_cid || !row.away_cid || row.home_cid === row.away_cid ||
      row.competition_id !== leg.competition_canonical_id || !(instant(row.created_at) <= cutoffMs)) return null;
  if (!/^sm_\d+$/.test(row.sportmonksId ?? "")) delete row.sportmonksId;
  return { pair: JSON.stringify([row.competition_id, ...[row.home_cid, row.away_cid].sort()]), schedule: row };
}

function kickoffOf(leg: LegRow): number {
  const ledger = instant(leg.kickoff_utc);
  const issued = instant(leg.kickoff_at_issue_utc);
  if (!Number.isFinite(issued)) return ledger;
  return Number.isFinite(ledger) ? Math.min(issued, ledger) : issued;
}

function reconstruct(ledger: ReturnType<typeof prepareLedger>, db: DatabaseSync, options: Options, pairLookup?: StatementSync) {
  if (!pairLookup || !options.feedLeagues?.size) return null;
  if (!["created_utc", "published_prob", "pick_uid", "fixture_uid", "duplicate_of", "kickoff_utc",
    "kickoff_at_issue_utc", "published_at_utc", "decision_at_utc", "competition_canonical_id", "input_snapshot_id"].every((name) => ledger.picks.has(name))) return null;
  return db.prepare(`SELECT 0 AS position, p.id AS pick_id, p.match_id, p.market, p.selection,
    p.published_prob, ${ledger.fields}
    FROM picks p ${ledger.joins}
    WHERE p.pick_uid IS NOT NULL AND p.fixture_uid IS NOT NULL AND p.published_prob BETWEEN ? AND 1
      AND p.input_snapshot_id IS NOT NULL AND p.duplicate_of IS NULL
      ${ledger.picks.has("source") ? "AND p.source = 'live-run'" : ""}
      AND julianday(p.kickoff_at_issue_utc) > julianday(?) AND julianday(p.kickoff_at_issue_utc) <= julianday(?)
      AND julianday(p.published_at_utc) <= julianday(?) AND julianday(p.decision_at_utc) <= julianday(?)
      AND julianday(p.created_utc) <= julianday(?)
    ORDER BY p.published_prob DESC, p.match_id ASC, p.id ASC`);
}

function reconstructedLegs(query: StatementSync, at: number, options: Options): LegRow[] {
  const start = new Date(at).toISOString();
  const end = new Date(at + DAY).toISOString();
  const candidates = query.iterate(FIX4_MIN_PROBABILITY, start, end, start, start, start) as unknown as Iterable<LegRow>;
  const seenIds = new Set<string>();
  const seenUids = new Set<string>();
  const legs: LegRow[] = [];
  for (const leg of candidates) {
    if (!options.feedLeagues?.has(leg.competition_canonical_id ?? "")) continue;
    if (!leg.fixture_uid || !(instant(leg.pick_published_utc) <= at) || !(instant(leg.pick_created_utc) <= at) ||
      !(instant(leg.decision_at_utc) <= instant(leg.pick_published_utc)) || !(kickoffOf(leg) > at)) continue;
    if (instant(leg.voided_utc) <= at) continue;
    if (seenIds.has(leg.match_id) || seenUids.has(leg.fixture_uid)) continue;
    seenIds.add(leg.match_id);
    seenUids.add(leg.fixture_uid);
    legs.push({ ...leg, position: legs.length + 1 });
    if (legs.length === FIX4_SIZE) break;
  }
  return legs;
}

function marketKey(leg: LegRow) {
  if (leg.market === "1x2") {
    const keys: Record<string, string> = { "1": "home", x: "draw", "2": "away" };
    const key = Object.hasOwn(keys, leg.selection) ? keys[leg.selection] : undefined;
    return key ? { market: "1x2", line: null, key } : null;
  }
  const lines: Record<string, number> = { ou15: 1.5, ou25: 2.5, ou35: 3.5 };
  const line = Object.hasOwn(lines, leg.market) ? lines[leg.market] : undefined;
  if (line === undefined || !["over", "under"].includes(leg.selection)) return null;
  return { market: "ou", line, key: leg.selection };
}

function validPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 1;
}

function legQuotes(leg: LegRow, at: number, history?: StatementSync): Map<string, Quote> {
  const quotes = new Map<string, Quote>();
  const kickoff = kickoffOf(leg);
  if (!(at < kickoff)) return quotes;
  const available = (time: number) => time <= at && at - time <= MAX_QUOTE_AGE;
  const add = (bookmaker: string, quote: Quote) => {
    const key = bookmaker.trim().toLowerCase();
    if (key && !quotes.has(key)) quotes.set(key, quote);
  };
  const line = leg.line?.trim() || "";
  const offerLine = leg.odds_line?.trim() || "";
  const matchingLine = line === offerLine || (line !== "" && offerLine !== "" && Number(line) === Number(offerLine));
  const key = marketKey(leg);
  const correctLine = !key || (key.line === null ? line === "" : line !== "" && Number(line) === key.line);
  const recordedAt = instant(leg.odds_captured_utc);
  const issuedAt = instant(leg.decision_at_utc);
  if (leg.odds_bookmaker && leg.odds_period === "prematch" && validPrice(leg.odds_decimal) &&
    matchingLine && correctLine && available(recordedAt) && recordedAt <= issuedAt &&
    issuedAt <= at && leg.odds_captured_utc) {
    add(leg.odds_bookmaker, { bookmaker: leg.odds_bookmaker, decimal: leg.odds_decimal,
      available_at_utc: leg.odds_captured_utc, source: "picks", snapshot_id: null });
  }
  if (history && key && (line === "" || correctLine)) {
    const rows = history.all(leg.match_id, key.market, key.line) as unknown as {
      id: number; source: string; bookmaker: string; first_observed: string; captured_at: string; odds_raw_json: string;
    }[];
    for (const row of rows) {
      const first = instant(row.first_observed);
      const captured = instant(row.captured_at);
      if (!available(first) || !(first <= captured && captured <= at)) continue;
      try {
        const value: unknown = (JSON.parse(row.odds_raw_json) as Record<string, unknown>)[key.key];
        if (validPrice(value)) add(row.bookmaker, { bookmaker: row.bookmaker, decimal: value,
          available_at_utc: row.captured_at, source: row.source, snapshot_id: row.id });
      } catch {
        // JSON rusak tidak menjadi harga yang dapat diverifikasi.
      }
    }
  }
  return quotes;
}

function legStatus(row: LegRow, asOf: number): LegStatus {
  if (row.ledger_id === null) return "invalid";
  if (instant(row.voided_utc) <= asOf) return "void";
  const resolved = instant(row.resolved_utc);
  if (!(resolved <= asOf)) return "pending";
  if (!(resolved >= kickoffOf(row)) || (row.hit !== 0 && row.hit !== 1)) return "invalid";
  return row.hit === 1 ? "hit" : "miss";
}

function scoreTicket(ticket: TicketRow, rows: LegRow[], mode: "stored" | "reconstructed", asOf: number,
  history: StatementSync | undefined, pairLookup: StatementSync | undefined, bookmaker?: string) {
  const at = instant(ticket.decision_ts);
  const published = instant(ticket.created_utc);
  const reasons: string[] = [];
  const expectedSize = ticket.policy_version === KNOWN_FIX4_POLICY || mode === "reconstructed" ? FIX4_SIZE : rows.length;
  if (!rows.length || rows.length !== expectedSize || rows.some((l, index) => l.position !== index + 1)) reasons.push("leg_count_or_positions");
  if (rows.some((row) => !Number.isFinite(row.published_prob) || row.published_prob < 0 || row.published_prob > 1)) reasons.push("invalid_frozen_probability");
  if (!(at <= published && published <= asOf) || rows.some((l) => !(published < kickoffOf(l)) ||
    !(instant(l.pick_created_utc) <= at) || (l.pick_published_utc !== null && !(instant(l.pick_published_utc) <= at)))) {
    reasons.push("publication_timing_unproven");
  }
  const uids = rows.flatMap((row) => row.fixture_uid ? [row.fixture_uid] : []);
  if (new Set(rows.map((row) => row.match_id)).size !== rows.length || new Set(uids).size !== uids.length) reasons.push("duplicate_fixture");
  const pairs = rows.flatMap((row) => pairKey(pairLookup, row, at) ?? []);
  if (mode === "reconstructed" && pairs.length !== rows.length) reasons.push("identity_unproven");
  if (pairs.some((a, i) => pairs.slice(0, i).some((b) =>
    a.pair === b.pair && !independentlyScheduled(a.schedule, b.schedule)))) {
    reasons.push("possible_duplicate_team_pair");
  }
  const states = rows.map((row) => legStatus(row, asOf));
  if (states.includes("invalid")) reasons.push("ledger_evidence_invalid");
  const status = reasons.length ? "invalid" : states.includes("miss") ? "loss" :
    states.includes("void") ? "void" : states.includes("pending") ? "pending" : "win";
  const quotes = rows.map((row) => legQuotes(row, at, history));
  const commonBooks = [...(quotes[0]?.keys() ?? [])].filter((name) => quotes.every((map) => map.has(name))).sort();
  const chosenBook = bookmaker ? commonBooks.find((name) => name === bookmaker.trim().toLowerCase()) : commonBooks[0];
  const product = chosenBook ? quotes.reduce((total, map) => total * (map.get(chosenBook)?.decimal ?? Number.NaN), 1) : null;
  const price = status !== "invalid" && validPrice(product) ? product : null;
  const model = ticket.expected_hit_prob;
  return {
    ticket_uid: ticket.ticket_uid, date_wib: ticket.date_wib, mode, decision_ts: ticket.decision_ts,
    created_utc: ticket.created_utc, policy_version: ticket.policy_version, status, reasons,
    expected_hit_prob: typeof model === "number" && Number.isFinite(model) && model >= 0 && model <= 1 ? model : null,
    bookmaker: price === null ? null : chosenBook,
    price_decimal: price, break_even_hit_rate: price === null ? null : 1 / price,
    net_units: price === null ? null : status === "win" ? price - 1 : status === "loss" ? -1 : status === "void" ? 0 : null,
    legs: rows.map((row, index) => ({ position: row.position, pick_id: row.pick_id, fixture_uid: row.fixture_uid,
      match_id: row.match_id, market: row.market, selection: row.selection, published_prob: row.published_prob,
      status: states[index], resolved_utc: ["hit", "miss"].includes(states[index]) ? row.resolved_utc : null,
      void_reason: states[index] === "void" ? row.void_reason : null,
      prices: bookmaker ? [quotes[index].get(bookmaker.trim().toLowerCase())].filter(Boolean) : [...quotes[index].values()],
      ticket_quote: price !== null && chosenBook ? quotes[index].get(chosenBook) ?? null : null })),
  };
}

function evaluate(db: DatabaseSync, options: Options, market?: DatabaseSync, dataset?: DatabaseSync) {
  const from = cutoff(options.from);
  const to = cutoff(options.to);
  const asOf = instant(options.asOf);
  if (from > to || !(to <= asOf)) throw new Error("Butuh --from <= --to dan cutoff akhir <= --as-of");
  const ledger = prepareLedger(db);
  const pairLookup = readPairLookup(dataset);
  const hasTickets = columns(db, "fix4_tickets").has("ticket_uid");
  const hasLegs = columns(db, "fix4_ticket_legs").has("ticket_uid");
  const hasDecisions = columns(db, "fix4_daily_decisions").has("date_wib");
  const stored = hasTickets ? db.prepare(`SELECT ticket_uid, date_wib, decision_ts, created_utc, expected_hit_prob, policy_version
    FROM fix4_tickets WHERE date_wib BETWEEN ? AND ? ORDER BY date_wib`).all(options.from, options.to) as unknown as TicketRow[] : [];
  const decisions = hasDecisions ? db.prepare(`SELECT date_wib, status, decision_ts, created_utc, ticket_uid, reason
    FROM fix4_daily_decisions WHERE date_wib BETWEEN ? AND ? ORDER BY date_wib`).all(options.from, options.to) as unknown as DayDecision[] : [];
  const storedLegs = hasLegs ? db.prepare(`SELECT l.position, l.pick_id, l.match_id, l.market, l.selection,
    l.published_prob, ${ledger.fields} FROM fix4_ticket_legs l LEFT JOIN picks p ON p.id = l.pick_id
    AND p.match_id = l.match_id AND p.market = l.market AND p.selection = l.selection
    ${ledger.joins} WHERE l.ticket_uid = ? ORDER BY l.position`) : undefined;
  const history = market && columns(market, "market_snapshots").has("fixture_id") ? market.prepare(`SELECT id, source,
    bookmaker, first_observed, captured_at, odds_raw_json FROM market_snapshots
    WHERE fixture_id = ? AND market = ? AND line IS ? ORDER BY julianday(captured_at) DESC, revision DESC, id DESC`) : undefined;
  // Adanya tiket atau keputusan publikasi menahan rekonstruksi. Celah arsip tetap terlihat.
  const visibleDecisions = decisions.filter((row) => instant(row.created_utc) <= asOf);
  const visibleTickets = stored.filter((ticket) => !(instant(ticket.created_utc) > asOf));
  const official = visibleTickets.length > 0 || visibleDecisions.some((day) => day.status === "PUBLISHED");
  const fallback = official ? null : reconstruct(ledger, db, options, pairLookup);
  const tickets = visibleTickets.map((ticket) =>
    scoreTicket(ticket, (storedLegs?.all(ticket.ticket_uid) ?? []) as unknown as LegRow[],
      "stored", asOf, history, pairLookup, options.bookmaker));
  const knownDays = new Set([...visibleDecisions.map((day) => day.date_wib), ...tickets.map((ticket) => ticket.date_wib)]);
  const reconstructionDays: { date_wib: string; outcome: string; selected_legs: number }[] = [];
  const usedReconstructedFixtures = new Set<string>();
  if (fallback) {
    for (let at = from; at <= to; at += DAY) {
      const iso = new Date(at).toISOString();
      const date = iso.slice(0, 10);
      if (knownDays.has(date)) continue;
      const legs = reconstructedLegs(fallback, at, options);
      if (legs.length < FIX4_SIZE) {
        reconstructionDays.push({ date_wib: date, outcome: "insufficient_eligible_evidence", selected_legs: legs.length });
        continue;
      }
      const uids = legs.map((leg) => leg.fixture_uid ?? leg.match_id);
      if (uids.some((uid) => usedReconstructedFixtures.has(uid))) {
        reconstructionDays.push({ date_wib: date, outcome: "fixture_previously_reconstructed", selected_legs: legs.length });
        continue;
      }
      const ticket = scoreTicket({ ticket_uid: `reconstructed-${date}`, date_wib: date, decision_ts: iso, created_utc: iso,
        expected_hit_prob: legs.reduce((p, leg) => p * leg.published_prob, 1), policy_version: "offline-ledger-v1" },
        legs, "reconstructed", asOf, history, pairLookup, options.bookmaker);
      tickets.push(ticket);
      if (ticket.status !== "invalid") for (const uid of uids) usedReconstructedFixtures.add(uid);
      reconstructionDays.push({ date_wib: date, outcome: ticket.status === "invalid" ? "evidence_rejected" : "reconstructed", selected_legs: legs.length });
    }
  }
  const allLegs = tickets.flatMap((ticket) => ticket.legs);
  const settled = tickets.filter((ticket) => ticket.status === "win" || ticket.status === "loss");
  const priced = settled.filter((ticket) => ticket.price_decimal !== null);
  const baseline = settled.filter((ticket) => ticket.expected_hit_prob !== null);
  const net = priced.length ? priced.reduce((sum, ticket) => sum + (ticket.net_units ?? 0), 0) : null;
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const hits = settled.filter((ticket) => ticket.status === "win").length;
  const validLegs = tickets.filter((ticket) => ticket.status !== "invalid").flatMap((ticket) => ticket.legs);
  const legHits = validLegs.filter((leg) => leg.status === "hit").length;
  const legMisses = validLegs.filter((leg) => leg.status === "miss").length;
  return {
    from_wib: options.from, to_wib: options.to, as_of_utc: new Date(asOf).toISOString(),
    mode: official ? "stored" : fallback ? "reconstructed" : "no_replay_evidence",
    requested_days: (to - from) / DAY + 1, recorded_days: knownDays.size,
    days_without_stored_evidence: (to - from) / DAY + 1 - knownDays.size,
    decisions: visibleDecisions, reconstruction_days: reconstructionDays,
    published_decisions_without_ticket: visibleDecisions.filter((day) => day.status === "PUBLISHED" &&
      !tickets.some((ticket) => ticket.mode === "stored" && ticket.ticket_uid === day.ticket_uid)).map((day) => day.date_wib),
    summary: {
      tickets: tickets.length, wins: hits, losses: settled.length - hits,
      pending: tickets.filter((ticket) => ticket.status === "pending").length,
      void: tickets.filter((ticket) => ticket.status === "void").length,
      invalid: tickets.filter((ticket) => ticket.status === "invalid").length,
      legs: allLegs.length, leg_hits: legHits, leg_misses: legMisses,
      leg_pending: validLegs.filter((leg) => leg.status === "pending").length,
      leg_void: validLegs.filter((leg) => leg.status === "void").length,
      legs_on_invalid_tickets: allLegs.length - validLegs.length,
      settled_tickets: settled.length, ticket_hit_rate: settled.length ? hits / settled.length : null,
      priced_settled_tickets: priced.length, unpriced_settled_tickets: settled.length - priced.length,
      stake_units: priced.length, net_units: net, roi_units: net === null ? null : net / priced.length,
      baseline_sample: baseline.length,
      brier_independence: mean(baseline.map((ticket) => ((ticket.expected_hit_prob as number) - Number(ticket.status === "win")) ** 2)),
      baseline_mean_independence_prob: mean(baseline.flatMap((ticket) => ticket.expected_hit_prob ?? [])),
      observed_hit_rate_on_baseline_sample: mean(baseline.map((ticket) => Number(ticket.status === "win"))),
      mean_ticket_break_even_on_priced_sample: mean(priced.flatMap((ticket) => ticket.break_even_hit_rate ?? [])),
      observed_hit_rate_on_priced_sample: mean(priced.map((ticket) => Number(ticket.status === "win"))),
    },
    limits: [
      "Replay arsip memakai leg beku. Hari tanpa catatan dan abstain dibedakan. Rekonstruksi memakai kebijakan offline yang eksplisit, yakni cutoff 14.00 WIB, minimal 72%, empat laga dan liga berfeed dari daftar input. Kandidat perlu input_snapshot_id saat terbit. Identitas diperiksa secara retrospektif dan celah periode dengan publikasi resmi tetap dicatat.",
      "Grading memakai outcome/void yang masih tersimpan dan diketahui saat as-of. Ledger outcome dapat ditimpa saat koreksi, sehingga revisi terdahulu tidak dapat dipulihkan dari salinan ini.",
      "Harga indikatif menggabungkan quote satu bookmaker dengan usia maksimal 12 jam pada cutoff. Riwayat market_snapshots mendukung 1X2 dan total 1,5/2,5/3,5; pasar lain memerlukan harga beku dari pick. Tanpa pilihan bookmaker, urutan nama dipakai.",
      "Satu unit per tiket settled dengan harga lengkap. Miss mengunci loss. Jika tanpa miss dan ada void, tiket dikeluarkan dari penyebut ROI. Harga gabungan dan ROI bersifat simulasi, tanpa bukti eksekusi atau aturan void bandar.",
      "Rata-rata titik impas merangkum per tiket; ROI dihitung langsung dari payout. Baseline probabilitas mengasumsikan independensi. Cakupan dan ukuran sampel membatasi interpretasi.",
    ],
    tickets,
  };
}

const usage = `Pakai dari root repo dengan Node 22.18+:
  node scripts/evaluate-parlay.ts --picks /path/salinan/picks.db --from YYYY-MM-DD --to YYYY-MM-DD --as-of ISO-UTC
    [--market /path/market_snapshots.db] [--bookmaker NAMA]
    [--dataset /path/thestats_dataset.db --feed-leagues LIGA1,LIGA2]
Tanggal --from/--to inklusif dalam WIB. --as-of membatasi bukti grading.
Untuk rekonstruksi tanpa arsip tiket, berikan --dataset dan ID liga kanonik dengan cakupan hasil terverifikasi pada periode itu.
Gunakan salinan SQLite standalone dari generasi yang sama. JSON ditulis ke stdout.`;

function main() {
  const { values } = parseArgs({ options: {
    picks: { type: "string" }, from: { type: "string" }, to: { type: "string" }, "as-of": { type: "string" },
    market: { type: "string" }, dataset: { type: "string" }, bookmaker: { type: "string" },
    "feed-leagues": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.picks || !values.from || !values.to || !values["as-of"]) throw new Error(usage);
  const db = openSnapshot(values.picks);
  let market: DatabaseSync | undefined;
  let dataset: DatabaseSync | undefined;
  try {
    if (values.market) market = openSnapshot(values.market);
    if (values.dataset) dataset = openSnapshot(values.dataset);
    const options = { from: values.from, to: values.to, asOf: values["as-of"], bookmaker: values.bookmaker?.trim(),
      feedLeagues: new Set(values["feed-leagues"]?.split(",").map((value) => value.trim()).filter(Boolean)) };
    console.log(JSON.stringify(evaluate(db, options, market, dataset), null, 2));
  } finally {
    dataset?.close();
    market?.close();
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
