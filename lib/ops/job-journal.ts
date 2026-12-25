import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WIB_OFFSET_MS = 7 * HOUR_MS;
export const SLATE_HOURS = 72;
export const SLOT_MS = 60_000;

const schedules = {
  fdorg: { source: "football-data-org", times: ["03:00"] },
  refresh: { source: "football-data", times: ["04:21", "16:21"] },
  odds: { source: "api-football", times: ["09:00", "18:00"] },
  fix4: { source: "fix4", times: ["14:10"] },
} as const;
export const jobNames = ["fdorg", "refresh", "odds", "fix4"] as const;
export type JobName = (typeof jobNames)[number];

const utc = z.iso.datetime({ precision: 3 });
const statuses = [
  "running", "success", "no_changes", "partial", "waiting_configuration",
  "missed", "failed", "unknown",
] as const;
const attemptSchema = z.object({
  trigger: z.enum(["startup", "schedule", "reconciliation"]),
  started_utc: utc,
  ended_utc: utc.optional(),
  status: z.enum(statuses),
  reason: z.string(),
  changes: z.number().int().nonnegative().nullable(),
  evidence: z.record(z.string(), z.json()).optional(),
});
const slotSchema = z.object({
  job: z.enum(jobNames),
  scope: z.string(),
  slot_wib: z.string(),
  scheduled_utc: utc,
});
const entrySchema = slotSchema.extend({ attempts: z.array(attemptSchema).min(1) });
const gapSchema = z.object({ snapshot_utc: utc, unknown_until_utc: utc });
const journalSchema = z.object({
  version: z.literal(1),
  coverage_started_utc: utc,
  history_gaps: z.array(gapSchema),
  slots: z.record(z.string(), entrySchema),
  last_startup: z.record(z.string(), z.json()).optional(),
});

export type JobSlot = z.infer<typeof slotSchema>;
export type JobAttempt = z.infer<typeof attemptSchema>;
export type JobStatus = JobAttempt["status"];
export type JobOutcome = Pick<JobAttempt, "status" | "reason" | "changes" | "evidence">;
export type JobJournal = z.infer<typeof journalSchema>;

export function canonicalUtc(text: string): string {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(text)) {
    throw new Error("Gunakan waktu UTC ISO, misalnya 2026-12-25T00:00:00Z");
  }
  const iso = new Date(text).toISOString();
  if (iso.slice(0, 19) !== text.slice(0, 19)) throw new Error("Tanggal UTC tidak valid");
  return iso;
}

export function wibDate(nowMs: number): string {
  return new Date(nowMs + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

function daySlots(job: JobName, date: string): JobSlot[] {
  return schedules[job].times.map((time) => ({
    job,
    scope: schedules[job].source,
    slot_wib: `${date}T${time}+07:00`,
    scheduled_utc: new Date(`${date}T${time}:00+07:00`).toISOString(),
  }));
}

export function latestSlot(job: JobName, nowMs: number): JobSlot {
  const today = daySlots(job, wibDate(nowMs)).filter((slot) => Date.parse(slot.scheduled_utc) <= nowMs);
  return today.at(-1) ?? daySlots(job, wibDate(nowMs - DAY_MS)).at(-1)!;
}

export function activeSlot(job: JobName, nowMs: number): JobSlot | null {
  const slot = latestSlot(job, nowMs);
  return nowMs < Date.parse(slot.scheduled_utc) + SLOT_MS ? slot : null;
}

export function elapsedSlots(job: JobName, fromMs: number, nowMs: number): JobSlot[] {
  const slots: JobSlot[] = [];
  for (let day = fromMs; wibDate(day) <= wibDate(nowMs); day += DAY_MS) {
    for (const slot of daySlots(job, wibDate(day))) {
      const at = Date.parse(slot.scheduled_utc);
      if (at >= fromMs && at + SLOT_MS <= nowMs) slots.push(slot);
    }
  }
  return slots;
}

export function slotKey(slot: JobSlot): string {
  return `${slot.job}|${slot.slot_wib}|${slot.scope}`;
}

export function statusFor(journal: JobJournal, slot: JobSlot): JobStatus | undefined {
  return journal.slots[slotKey(slot)]?.attempts.at(-1)?.status;
}

export function appendAttempt(journal: JobJournal, slot: JobSlot, attempt: JobAttempt): void {
  const entry = (journal.slots[slotKey(slot)] ??= { ...slot, attempts: [] });
  entry.attempts.push(attempt);
}

export function recordGap(journal: JobJournal, snapshotUtc: string, stoppedUtc: string): void {
  // Use the earliest upper bound already recorded for this snapshot on routine restarts.
  if (snapshotUtc < stoppedUtc && !journal.history_gaps.some((gap) => gap.snapshot_utc === snapshotUtc)) {
    journal.history_gaps.push({ snapshot_utc: snapshotUtc, unknown_until_utc: stoppedUtc });
  }
}

export function publicationHoldUntil(journal: JobJournal, nowUtc: string): string | null {
  const lastGap = journal.history_gaps.map((gap) => gap.unknown_until_utc).sort().at(-1);
  if (!lastGap) return null;
  const expires = new Date(Date.parse(lastGap) + SLATE_HOURS * HOUR_MS).toISOString();
  return expires > nowUtc ? expires : null;
}

export function unknownSlot(journal: JobJournal, slot: JobSlot): boolean {
  const utc = slot.scheduled_utc;
  return Date.parse(utc) + SLOT_MS <= Date.parse(journal.coverage_started_utc) || journal.history_gaps.some((gap) =>
    Date.parse(utc) + SLOT_MS > Date.parse(gap.snapshot_utc) && utc < gap.unknown_until_utc,
  );
}

export function loadJournal(stateDir: string, nowUtc: string): JobJournal {
  let contents: string;
  try {
    contents = fs.readFileSync(path.join(stateDir, "jobs.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { version: 1, coverage_started_utc: nowUtc, history_gaps: [], slots: {} };
  }
  const journal = journalSchema.parse(JSON.parse(contents));
  for (const [key, slot] of Object.entries(journal.slots)) {
    const normalSlot = activeSlot(slot.job, Date.parse(slot.scheduled_utc));
    if (!normalSlot || normalSlot.scheduled_utc !== slot.scheduled_utc ||
        slotKey(normalSlot) !== slotKey(slot) || key !== slotKey(slot)) {
      throw new Error(`Identitas slot jurnal tidak valid: ${key}`);
    }
  }
  if (journal.coverage_started_utc > nowUtc || journal.history_gaps.some((gap) =>
    gap.snapshot_utc >= gap.unknown_until_utc || gap.unknown_until_utc > nowUtc,
  ) || Object.values(journal.slots).some((entry) =>
    entry.attempts.some((attempt) => attempt.started_utc > nowUtc ||
      (attempt.ended_utc !== undefined &&
        (attempt.ended_utc < attempt.started_utc || attempt.ended_utc > nowUtc))),
  )) throw new Error("Jurnal memuat waktu yang tidak konsisten dengan jam sistem");
  return journal;
}

/** Pemanggil memegang flock yang sama selama baca, eksekusi job, dan simpan. */
export function writeStateJson(stateDir: string, fileName: string, data: unknown): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = path.join(stateDir, fileName);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
    const dir = fs.openSync(stateDir, "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
