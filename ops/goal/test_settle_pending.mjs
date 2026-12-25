import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { consumeSettlement } from "./settle-pending.mjs";

function makeTempState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bola-goal-settle-"));
}

test("no marker is a silent no-op without calling resolver", () => {
  const dir = makeTempState();
  let called = 0;
  const res = consumeSettlement({
    stateDir: dir,
    runResolver: () => {
      called++;
      return { exitCode: 0, signal: null };
    },
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, "no_marker");
  assert.equal(called, 0);
});

test("valid marker runs resolver once, writes backup.request, and clears marker", () => {
  const dir = makeTempState();
  const marker = path.join(dir, "goal-settlement.request");
  fs.writeFileSync(
    marker,
    JSON.stringify({ version: 1, request_id: "r1", source: "goal", matches_added: 5, graded: 2, attempts: 0 }),
  );
  const res = consumeSettlement({
    stateDir: dir,
    runResolver: () => ({ exitCode: 0, signal: null }),
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, "settled");
  assert.equal(fs.existsSync(marker), false);
  const backup = JSON.parse(fs.readFileSync(path.join(dir, "backup.request"), "utf8"));
  assert.equal(backup.job, "goal_settlement");
  assert.equal(backup.request_id, "r1");
});

test("failed resolver keeps marker with incremented attempts until exhausted", () => {
  const dir = makeTempState();
  const marker = path.join(dir, "goal-settlement.request");
  fs.writeFileSync(
    marker,
    JSON.stringify({ version: 1, request_id: "r2", source: "goal", matches_added: 1, graded: 0, attempts: 0 }),
  );
  const first = consumeSettlement({
    stateDir: dir,
    maxAttempts: 2,
    runResolver: () => ({ exitCode: 1, signal: null }),
  });
  assert.equal(first.exitCode, 1);
  assert.equal(first.status, "retry_pending");
  assert.equal(first.attempts, 1);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(path.join(dir, "backup.request")), false);

  const second = consumeSettlement({
    stateDir: dir,
    maxAttempts: 2,
    runResolver: () => ({ exitCode: 1, signal: null }),
  });
  assert.equal(second.exitCode, 1);
  assert.equal(second.status, "exhausted");
  assert.equal(second.attempts, 2);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(path.join(dir, "goal-settlement.failed")), true);
});

test("corrupt marker is quarantined without running resolver", () => {
  const dir = makeTempState();
  const marker = path.join(dir, "goal-settlement.request");
  fs.writeFileSync(marker, "{bad json");
  let called = 0;
  const res = consumeSettlement({
    stateDir: dir,
    runResolver: () => {
      called++;
      return { exitCode: 0, signal: null };
    },
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.status, "quarantined");
  assert.equal(called, 0);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(path.join(dir, "goal-settlement.failed")), true);
});
