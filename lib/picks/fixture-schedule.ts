export interface FixtureSchedule {
  kickoff_precision: string | null;
  kickoff_utc: string | null;
  stage_or_leg?: string | null;
  sportmonksId?: string;
}

/** UID terpisah dan jam yang berbeda perlu bukti pembeda tambahan. */
export function independentlyScheduled(
  a: FixtureSchedule,
  b: FixtureSchedule,
): boolean {
  if (a.kickoff_precision !== "exact" || b.kickoff_precision !== "exact") return false;
  const kickoffA = Date.parse(a.kickoff_utc ?? "");
  const kickoffB = Date.parse(b.kickoff_utc ?? "");
  if (!Number.isFinite(kickoffA) || !Number.isFinite(kickoffB) || kickoffA === kickoffB) return false;

  const stageA = a.stage_or_leg?.trim().toLowerCase();
  const stageB = b.stage_or_leg?.trim().toLowerCase();
  return Boolean(
    (stageA && stageB && stageA !== stageB) ||
    (a.sportmonksId && b.sportmonksId && a.sportmonksId !== b.sportmonksId),
  );
}
