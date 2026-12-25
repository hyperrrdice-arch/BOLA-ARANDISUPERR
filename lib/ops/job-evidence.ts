import { DatabaseSync } from "node:sqlite";
import { dbPath } from "../db/paths";
import { getFixtureByUid, getUidForMatchId, identityTablesExist, normalizeMatchStatus } from "../identity/fixture-resolver";
import { readExistingFix4Decision } from "../picks/fix4-tickets";
import { FREE_REFRESH_LAST_SUCCESS_KEY } from "../picks/packages";
import { resumePublication, type FixtureStateNow, type IntentRow } from "../picks/publication";

export function readDb<T>(name: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath(name), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function refreshMarker(): string | null {
  return readDb("analysis_snapshots.db", (db) => {
    if (!hasTable(db, "meta")) return null;
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(FREE_REFRESH_LAST_SUCCESS_KEY);
    return row ? new Date(String(row.value)).toISOString() : null;
  });
}

export function lastIngest(source: "football-data-org" | "football-data"): string | null {
  return readDb("thestats_dataset.db", (db) => {
    if (!hasTable(db, "ingest_status")) return null;
    const stamp = db.prepare("SELECT last_successful_ingest_utc FROM ingest_status WHERE source = ?")
      .get(source)?.last_successful_ingest_utc;
    return typeof stamp === "string" ? new Date(stamp).toISOString() : null;
  });
}

export function oddsEvidence(fromUtc: string, untilUtc: string): {
  rows: number; last_captured_utc: string | null; newest_first_observed_utc: string | null;
} {
  return readDb("market_snapshots.db", (db) => {
    if (!hasTable(db, "market_snapshots")) return { rows: 0, last_captured_utc: null, newest_first_observed_utc: null };
    const row = db.prepare(
      `SELECT COUNT(*) AS rows, MAX(captured_at) AS captured, MAX(first_observed) AS observed
       FROM market_snapshots WHERE source = 'api-football' AND captured_at >= ? AND captured_at < ?`,
    ).get(fromUtc, untilUtc)!;
    return {
      rows: Number(row.rows),
      last_captured_utc: typeof row.captured === "string" ? row.captured : null,
      newest_first_observed_utc: typeof row.observed === "string" ? row.observed : null,
    };
  });
}

export function fix4Decision(dateWib: string) {
  return readDb("picks.db", (db) => {
    const decision = readExistingFix4Decision(db, dateWib);
    if (!decision) return null;
    const row = db.prepare("SELECT policy_version, created_utc FROM fix4_daily_decisions WHERE date_wib = ?")
      .get(dateWib)!;
    return {
      date_wib: dateWib,
      decision: decision.status,
      decision_utc: decision.decision_ts,
      created_utc: String(row.created_utc),
      ticket_uid: decision.ticket_uid,
      policy_version: String(row.policy_version),
    };
  });
}

type IntentAction = "committed" | "rejected_cutoff" | "held_history" | "held_offline" | "failed";
type IntentResult = {
  operation_key: string;
  match_id: string;
  status: IntentAction;
  reason: string;
  package_id: number | null;
  picks_written: number;
};

function fixtureState(intent: IntentRow, nowUtc: string): FixtureStateNow {
  if (Date.parse(intent.kickoff_utc) <= Date.parse(nowUtc)) {
    return { status: "scheduled", kickoff_utc: new Date(intent.kickoff_utc).toISOString() };
  }
  const up = readDb("upcoming_fixtures.db", (db) =>
    db.prepare("SELECT status, utc_date FROM upcoming_fixtures WHERE match_id = ?").get(intent.source_match_id),
  );
  const ds = readDb("thestats_dataset.db", (db) => {
    const row = db.prepare("SELECT status, utc_date FROM matches WHERE match_id = ?").get(intent.source_match_id);
    const uid = identityTablesExist(db) ? getUidForMatchId(db, intent.source_match_id) : null;
    if (intent.fixture_uid && uid && uid !== intent.fixture_uid) {
      throw new Error("Identitas fixture berubah");
    }
    return {
      row,
      canonical: uid ? getFixtureByUid(db, uid) : null,
    };
  });
  if (!up && !ds.row && !ds.canonical) throw new Error("Status fixture belum dapat diverifikasi");

  const states = [up?.status, ds.row?.status, ds.canonical?.state]
    .filter((value): value is string => typeof value === "string")
    .map(normalizeMatchStatus);
  if (states.length === 0) throw new Error("Status fixture kosong");
  // Gunakan batas kickoff paling awal dari bukti yang masih terkait dengan intent.
  const kickoffUtc = [intent.kickoff_utc, up?.utc_date, ds.row?.utc_date, ds.canonical?.kickoff_utc]
    .filter((value): value is string => typeof value === "string")
    .map((value) => new Date(value).toISOString()).sort()[0];
  return { status: states.find((state) => state !== "scheduled") ?? "scheduled", kickoff_utc: kickoffUtc };
}

export function reconcilePublications(offline: boolean, unknownUntilUtc: string | null): IntentResult[] {
  const pending = readDb("picks.db", (db) =>
    hasTable(db, "publication_intents")
      ? db.prepare(
        `SELECT * FROM publication_intents WHERE state IN ('intent','package_written','failed')
         ORDER BY created_utc, operation_key`,
      ).all() as unknown as IntentRow[]
      : [],
  );
  const now = () => new Date().toISOString();
  return pending.map((intent) => {
    const common = { operation_key: intent.operation_key, match_id: intent.source_match_id, package_id: intent.package_id, picks_written: 0 };
    if (intent.state === "failed") {
      return { ...common, status: "failed", reason: intent.detail ?? "Penyebab intent gagal perlu diperiksa" };
    }
    if (offline) return { ...common, status: "held_offline", reason: "Audit offline" };
    if (unknownUntilUtc && intent.created_utc < unknownUntilUtc && Date.parse(intent.kickoff_utc) > Date.now()) {
      return { ...common, status: "held_history", reason: "Intent mungkin sudah selesai di host sebelum pemulihan" };
    }
    try {
      const result = resumePublication(intent.operation_key, { now, fixture_state: () => fixtureState(intent, now()) });
      return {
        ...common,
        package_id: result.package_id,
        picks_written: result.status === "published" ? result.pick_ids.length : 0,
        status: result.status === "published" || result.status === "already_committed" ? "committed" : result.status,
        reason: result.reason ?? result.status,
      };
    } catch (error) {
      return { ...common, status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  });
}
