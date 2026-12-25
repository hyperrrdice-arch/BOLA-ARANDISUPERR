import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { z } from "zod";

const RESULT_PREFIX = "BOLA_JOB_RESULT ";
const resultSchema = z.object({
  job: z.enum(["fdorg", "refresh", "slate", "odds"]),
  status: z.enum(["success", "no_changes", "partial", "waiting_configuration", "failed"]),
  reason: z.string(),
  changes: z.number().int().nonnegative().nullable(),
  evidence: z.record(z.string(), z.json()).optional(),
});
type ScriptResult = z.infer<typeof resultSchema>;

export function printJobResult(result: ScriptResult): void {
  console.log(RESULT_PREFIX + JSON.stringify(result));
}

export async function runJobScript(
  script: string,
  args: string[] = [],
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; results: ScriptResult[] }> {
  const loaderPath = createRequire(import.meta.url).resolve("tsx");
  const child = spawn(process.execPath, ["--import", loaderPath, script, ...args], {
    stdio: ["inherit", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const results: ScriptResult[] = [];
  let forwardedSignal: NodeJS.Signals | null = null;
  const onSigterm = () => {
    forwardedSignal = "SIGTERM";
    child.kill(forwardedSignal);
  };
  const onSigint = () => {
    forwardedSignal = "SIGINT";
    child.kill(forwardedSignal);
  };
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  lines.on("line", (line) => {
    console.log(line);
    if (!line.startsWith(RESULT_PREFIX)) return;
    try {
      const result = resultSchema.safeParse(JSON.parse(line.slice(RESULT_PREFIX.length)));
      if (result.success) results.push(result.data);
    } catch {
      // Tanpa hasil terstruktur yang sah, pemanggil memeriksa bukti SQLite dan exit code.
    }
  });
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode, signal) => resolve({ exitCode, signal: signal ?? forwardedSignal, results }));
    });
  } finally {
    lines.close();
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
  }
}
