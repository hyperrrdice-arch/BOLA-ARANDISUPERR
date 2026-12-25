import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { rebuildCanonicalTelemetry } from "../lib/db/canonical-telemetry";

const canon = new Map([
  ["a", "team-a"], ["alias-a", "team-a"], ["b", "team-b"], ["c", "team-c"],
]);

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE team_match_logs (
      log_id TEXT PRIMARY KEY, team_id TEXT, opponent_id TEXT, venue TEXT,
      match_date TEXT, goals_for INTEGER, goals_against INTEGER, source TEXT,
      xg_for REAL, xg_against REAL, xg_source TEXT, details TEXT
    );
    INSERT INTO team_match_logs VALUES
      ('sm-z','a','b','home','2026-12-10T12:00:00Z',3,1,'sportmonks',NULL,NULL,NULL,NULL),
      ('null-b','b','a','away','2026-12-01',0,1,NULL,0.4,1.0,NULL,NULL),
      ('fd','alias-a','b','home','2026-12-10',2,1,'football-data',1.6,0.8,'provider-xg',NULL),
      ('sm-a','a','b','home','2026-12-10',3,1,'sportmonks',NULL,NULL,NULL,NULL),
      ('master','a','b','home','2026-12-10',3,1,'master',9.0,9.0,NULL,NULL),
      ('unknown','other','a','away','2026-12-11',0,0,NULL,NULL,NULL,NULL,NULL),
      ('a-empty','a','c','home','2026-12-12',1,0,'sportmonks',NULL,NULL,NULL,'full'),
      ('a-thin','a','c','home','2026-12-12',1,0,'sportmonks',0.5,NULL,NULL,NULL),
      ('z-full','a','c','home','2026-12-12',1,0,'sportmonks',0.7,NULL,NULL,'full');
  `);
  return db;
}

test("mempertahankan peringkat, pengisian xG, konflik dan urutan legacy", () => {
  const db = fixture();
  try {
    const result = rebuildCanonicalTelemetry(db, canon);
    assert.deepEqual(result, {
      sourceCount: 9,
      canonCount: 3,
      twinsMerged: 5,
      unresolved: 1,
      xgFills: 1,
      winnerBySource: new Map([["sportmonks", 2], ["thestats", 1]]),
      conflicts: [{ key: "2026-12-10|team-a|team-b|home", scores: "3-1×3, 2-1×1" }],
    });
    const rows = db.prepare(`
      SELECT log_id, xg_for, xg_against, xg_source, canonical_match_key, chosen_source,
             xg_filled_from, sources_present, alternates_count, goals_conflict
      FROM team_match_logs_canonical ORDER BY rowid
    `).all().map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      {
        log_id: "sm-a", xg_for: 1.6, xg_against: 0.8, xg_source: "provider-xg",
        canonical_match_key: "2026-12-10|team-a|team-b|home", chosen_source: "sportmonks",
        xg_filled_from: "football-data", sources_present: '["football-data","master","sportmonks"]',
        alternates_count: 3, goals_conflict: 1,
      },
      {
        log_id: "null-b", xg_for: 0.4, xg_against: 1, xg_source: null,
        canonical_match_key: "2026-12-01|team-b|team-a|away", chosen_source: "thestats",
        xg_filled_from: null, sources_present: '["thestats"]', alternates_count: 0, goals_conflict: 0,
      },
      {
        log_id: "z-full", xg_for: 0.7, xg_against: null, xg_source: null,
        canonical_match_key: "2026-12-12|team-a|team-c|home", chosen_source: "sportmonks",
        xg_filled_from: null, sources_present: '["sportmonks"]', alternates_count: 2, goals_conflict: 0,
      },
    ]);
    assert.deepEqual(rebuildCanonicalTelemetry(db, canon), result);
    assert.equal(db.prepare("SELECT count(*) AS n FROM team_match_logs").get()?.n, 9);
    assert.deepEqual(
      db.prepare("PRAGMA index_info(idx_tmlc_team_date)").all().map((row) => row.name),
      ["canonical_team_id", "match_date"],
    );
  } finally {
    db.close();
  }
});

test("rollback publikasi mengembalikan versi lama sesudah tahap rename", () => {
  const db = fixture();
  try {
    db.exec(`
      CREATE TABLE team_match_logs_canonical (old_value TEXT);
      INSERT INTO team_match_logs_canonical VALUES ('previous');
      CREATE INDEX old_telemetry_index ON team_match_logs_canonical (old_value);
      CREATE INDEX idx_tmlc_team_date ON team_match_logs (match_date);
    `);
    assert.throws(() => rebuildCanonicalTelemetry(db, canon), /idx_tmlc_team_date already exists/);
    assert.equal(db.prepare("SELECT old_value FROM team_match_logs_canonical").get()?.old_value, "previous");
    assert.equal(db.prepare("PRAGMA index_info(old_telemetry_index)").get()?.name, "old_value");
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='team_match_logs_canonical_next'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='telemetry_keys'").get(), undefined);
    db.exec("DROP INDEX idx_tmlc_team_date");
    assert.equal(rebuildCanonicalTelemetry(db, canon).canonCount, 3);
  } finally {
    db.close();
  }
});

test("input kosong tetap menghasilkan tabel dan indeks yang sah", () => {
  const db = fixture();
  try {
    db.exec("DELETE FROM team_match_logs");
    assert.equal(rebuildCanonicalTelemetry(db, canon).canonCount, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM team_match_logs_canonical").get()?.n, 0);
    assert.equal(db.prepare("PRAGMA index_info(idx_tmlc_team_date)").get()?.name, "canonical_team_id");
  } finally {
    db.close();
  }
});
