import type { DatabaseSync, SQLInputValue } from "node:sqlite";

const SOURCE_PRIORITY = new Map([
  ["sportmonks", 0],
  ["football-data", 1],
  ["thestats", 2],
  ["master", 3],
]);

const XG_COLS = [
  "xg_for", "xg_against", "npxg_for", "npxg_against",
  "first_half_xg_for", "second_half_xg_for", "first_half_xg_against", "second_half_xg_against",
];

const EXTRA_COLS = [
  ["canonical_team_id", "TEXT"],
  ["canonical_opponent_id", "TEXT"],
  ["canonical_match_key", "TEXT"],
  ["chosen_source", "TEXT"],
  ["sources_present", "TEXT"],
  ["alternates_count", "INTEGER"],
  ["goals_conflict", "INTEGER"],
  ["xg_filled_from", "TEXT"],
];

type Row = Record<string, SQLInputValue | undefined> & {
  log_id: string;
  source: string | null;
  goals_for: number;
  goals_against: number;
};
type RankedRow = {
  row: Row;
  source: string;
  priority: number;
  hasXg: boolean;
  filled: number;
};

function prefer(candidate: RankedRow, incumbent: RankedRow | undefined): boolean {
  if (!incumbent) return true;
  const order = candidate.priority - incumbent.priority
    || Number(incumbent.hasXg) - Number(candidate.hasXg)
    || incumbent.filled - candidate.filled;
  return order < 0 || (order === 0 && candidate.row.log_id < incumbent.row.log_id);
}

export function rebuildCanonicalTelemetry(db: DatabaseSync, canon: ReadonlyMap<string, string>) {
  // Dedicated connection. Keep grouping and sorting spillable to disk.
  db.exec("PRAGMA temp_store=FILE");
  db.exec("BEGIN IMMEDIATE");
  try {
    const cols = db.prepare("PRAGMA table_info(team_match_logs)").all().map((column) => String(column.name));
    const quote = (identifier: string) => '"' + identifier.replaceAll('"', '""') + '"';
    db.exec(`
      CREATE TEMP TABLE telemetry_keys (source_rowid INTEGER PRIMARY KEY, match_key TEXT NOT NULL);
      CREATE TABLE team_match_logs_canonical_next (
        ${cols.map(quote).join(", ")},
        ${EXTRA_COLS.map(([name, type]) => `${quote(name)} ${type}`).join(", ")}
      );
    `);
    const addKey = db.prepare("INSERT INTO temp.telemetry_keys VALUES (?, ?)");
    const input = db.prepare(
      "SELECT CAST(rowid AS TEXT) AS ordinal, team_id, opponent_id, match_date, venue FROM team_match_logs ORDER BY rowid",
    );
    let sourceCount = 0;
    let unresolved = 0;
    for (const row of input.iterate()) {
      sourceCount += 1;
      const ct = canon.get(row.team_id as string);
      const co = canon.get(row.opponent_id as string);
      if (!ct || !co) {
        unresolved += 1;
        continue;
      }
      const key = `${(row.match_date as string).slice(0, 10)}|${ct}|${co}|${row.venue}`;
      addKey.run(row.ordinal, key);
    }
    db.exec("CREATE INDEX temp.telemetry_keys_by_match ON telemetry_keys (match_key)");

    // Match the legacy insertion order and conflict-report order by retaining
    // the first source row for each key. No full source rows enter the sorter.
    const keys = db.prepare(
      "SELECT match_key FROM temp.telemetry_keys GROUP BY match_key ORDER BY MIN(source_rowid)",
    );
    const members = db.prepare(`
      SELECT logs.* FROM temp.telemetry_keys AS keys
      CROSS JOIN team_match_logs AS logs ON logs.rowid = keys.source_rowid
      WHERE keys.match_key = ? ORDER BY keys.source_rowid
    `);
    const outputCols = [...cols, ...EXTRA_COLS.map(([name]) => name)];
    const insert = db.prepare(`
      INSERT INTO team_match_logs_canonical_next (${outputCols.map(quote).join(", ")})
      VALUES (${outputCols.map(() => "?").join(", ")})
    `);

    let canonCount = 0;
    let twinsMerged = 0;
    let xgFills = 0;
    const conflicts: { key: string; scores: string }[] = [];
    const winnerBySource = new Map<string, number>();
    for (const { match_key } of keys.iterate()) {
      const key = match_key as string;
      let winner: RankedRow | undefined;
      let donor: RankedRow | undefined;
      let memberCount = 0;
      const sources = new Set<string>();
      const scores = new Map<string, number>();
      let firstScore: string | undefined;
      let conflict = false;
      for (const record of members.iterate(key)) {
        const row = record as Row;
        const source = row.source ?? "thestats";
        const candidate = {
          row,
          source,
          priority: SOURCE_PRIORITY.get(source) ?? 9,
          hasXg: row.xg_for != null,
          filled: cols.reduce((count, col) => count + Number(row[col] != null), 0),
        };
        if (prefer(candidate, winner)) winner = candidate;
        if (candidate.hasXg && prefer(candidate, donor)) donor = candidate;
        memberCount += 1;
        sources.add(source);
        const score = `${row.goals_for}-${row.goals_against}`;
        firstScore ??= score;
        conflict ||= score !== firstScore;
        if (conflicts.length < 25) scores.set(score, (scores.get(score) ?? 0) + 1);
      }
      if (!winner) throw new Error(`Telemetri kanonik kehilangan grup ${key}`);

      const chosen = winner.source;
      const row = winner.row;
      let xgFilledFrom: string | null = null;
      if (!winner.hasXg && donor) {
        for (const col of XG_COLS) row[col] = donor.row[col];
        row.xg_source ??= donor.row.xg_source ?? donor.source;
        xgFilledFrom = donor.source;
        xgFills += 1;
      }
      if (conflict && conflicts.length < 25) {
        conflicts.push({ key, scores: [...scores].map(([score, count]) => `${score}×${count}`).join(", ") });
      }
      twinsMerged += memberCount - 1;
      winnerBySource.set(chosen, (winnerBySource.get(chosen) ?? 0) + 1);
      const [, ct, co] = key.split("|");
      insert.run(
        ...cols.map((col) => row[col] ?? null),
        ct, co, key, chosen, JSON.stringify([...sources].sort()),
        memberCount - 1, Number(conflict), xgFilledFrom,
      );
      canonCount += 1;
    }

    const stored = db.prepare("SELECT count(*) AS n FROM team_match_logs_canonical_next").get()?.n;
    if (stored !== canonCount || canonCount + twinsMerged + unresolved !== sourceCount) {
      throw new Error("Jumlah baris telemetri kanonik tidak cocok");
    }
    db.exec(`
      DROP TABLE temp.telemetry_keys;
      DROP TABLE IF EXISTS team_match_logs_canonical;
      ALTER TABLE team_match_logs_canonical_next RENAME TO team_match_logs_canonical;
      CREATE INDEX idx_tmlc_team_date ON team_match_logs_canonical (canonical_team_id, match_date);
      COMMIT;
    `);
    return { sourceCount, canonCount, twinsMerged, unresolved, xgFills, winnerBySource, conflicts };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
