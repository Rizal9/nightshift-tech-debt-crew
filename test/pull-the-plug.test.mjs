import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ROOT } from "../src/crew.mjs";

const runId = "test-pull-the-plug";
const runDir = join(ROOT, "runs", runId);
const env = { ...process.env, RUN_ID: runId, DEMO_INTERVAL_MS: "3000" };
delete env.OMEGA_MODEL_API_KEY;

function startCrew() {
  return spawn(process.execPath, [join(ROOT, "src/night-crew.mjs"), "--demo"], { cwd: ROOT, env, stdio: "ignore" });
}
const logText = () => (existsSync(join(runDir, "log.jsonl")) ? readFileSync(join(runDir, "log.jsonl"), "utf8") : "");
async function waitFor(needle, ms = 30_000) {
  for (const start = Date.now(); Date.now() - start < ms;) {
    if (logText().includes(needle)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never saw ${needle} in log`);
}

test("pull the plug mid-shift, restart, finished work is not repeated", async () => {
  rmSync(runDir, { recursive: true, force: true });
  copyFileSync(join(ROOT, "fixtures/legacy.js.orig"), join(ROOT, "sample/src/legacy.js"));

  const first = startCrew();
  await waitFor('"event":"cycle-done","cycle":1');
  first.kill("SIGKILL");
  await new Promise((r) => first.once("exit", r));

  const second = startCrew();
  const code = await new Promise((r) => second.once("exit", r));
  assert.equal(code, 0);

  const log = logText();
  assert.match(log, /"event":"resume"/);
  assert.equal(log.match(/"agent":"fixer","issueKey":"LOCAL-1"/g).length, 1, "LOCAL-1 fixed exactly once");
  assert.equal(log.match(/"agent":"fixer","issueKey":"LOCAL-2"/g).length, 1, "LOCAL-2 fixed exactly once");
  assert.match(log, /"agent":"gate","issueKey":"LOCAL-2".*"status":"PASS","mergeAllowed":true/);
  assert.ok(existsSync(join(runDir, "morning-report.md")), "morning report written");
  const sample = readFileSync(join(ROOT, "sample/src/legacy.js"), "utf8");
  assert.doesNotMatch(sample, /\bvar\s+/);
  assert.doesNotMatch(sample, /[^=!<>]==(?!=)/);
});
