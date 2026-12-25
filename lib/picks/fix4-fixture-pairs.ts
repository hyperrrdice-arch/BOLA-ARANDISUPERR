import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dbPath } from "../db/paths";
import { canonicalIdForTeamId, loadCanonicalTeams } from "../quant/team-identity";

export function openFix4EvidenceDb(fileName: string): DatabaseSync | null {
  try {
    const file = dbPath(fileName);
    return fs.existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : null;
  } catch {
    return null;
  }
}

export function fix4PairKey(
  competition: string | null,
  home: string | null,
  away: string | null,
): string | null {
  return competition && home && away && home !== away
    ? JSON.stringify([competition, home, away])
    : null;
}

interface PairRow {
  id: number;
  match_id: string;
  package_id: number | null;
  competition_canonical_id: string | null;
}

/** Kenali pasangan baris tanpa identitas tim dari dataset kanonik. */
export function loadFix4FallbackPairs(rows: PairRow[]): Map<number, string> {
  const pairs = new Map<number, string>();
  if (rows.length === 0) return pairs;
  const teams = loadCanonicalTeams();
  if (!Array.isArray(teams) || teams.length === 0) return pairs;

  // Nama paket hanya dipakai bila cocok persis dengan satu entri registri.
  const byName = new Map<string, string | null>();
  for (const team of teams) {
    for (const name of [team.name, ...team.aliases]) {
      const previous = byName.get(name);
      byName.set(name, previous === undefined || previous === team.canonical_id ? team.canonical_id : null);
    }
  }
  const teamByName = (name: unknown) => typeof name === "string" ? byName.get(name) ?? null : null;
  const teamBySource = (id: string | null, name: string | null) =>
    (id ? canonicalIdForTeamId(id) : null) ?? teamByName(name);

  const catalog = openFix4EvidenceDb("upcoming_fixtures.db");
  const packages = openFix4EvidenceDb("analysis_snapshots.db");
  try {
    const findCatalog = catalog &&
      catalog.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'upcoming_fixtures'").get()
      ? catalog.prepare(
          `SELECT home_team_id, home_team_name, away_team_id, away_team_name
           FROM upcoming_fixtures WHERE match_id = ?`,
        )
      : undefined;
    const findPackage = packages &&
      packages.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'packages'").get()
      ? packages.prepare("SELECT payload_json FROM packages WHERE id = ? AND match_id = ?")
      : undefined;

    for (const row of rows) {
      const entry = findCatalog?.get(row.match_id) as {
        home_team_id: string | null;
        home_team_name: string | null;
        away_team_id: string | null;
        away_team_name: string | null;
      } | undefined;
      let home = entry ? teamBySource(entry.home_team_id, entry.home_team_name) : null;
      let away = entry ? teamBySource(entry.away_team_id, entry.away_team_name) : null;
      if ((!home || !away) && row.package_id !== null) {
        const pkg = findPackage?.get(row.package_id, row.match_id) as { payload_json: string } | undefined;
        if (pkg) {
          try {
            const payload = JSON.parse(pkg.payload_json) as {
              fixture?: { home?: unknown; away?: unknown };
              home?: unknown;
              away?: unknown;
            } | null;
            const fixture = payload?.fixture ?? payload;
            home ??= teamByName(fixture?.home);
            away ??= teamByName(fixture?.away);
          } catch {
            // Paket lama yang tak terbaca tidak memberi bukti identitas.
          }
        }
      }
      const key = fix4PairKey(row.competition_canonical_id, home, away);
      if (key) pairs.set(row.id, key);
    }
  } finally {
    catalog?.close();
    packages?.close();
  }
  return pairs;
}
