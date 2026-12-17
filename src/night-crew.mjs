#!/usr/bin/env node
/**
 * Night crew driver. Runs unattended cycles until the safe queue is empty
 * or --hours elapses, checkpointing after every step.
 *
 *   node src/night-crew.mjs --demo            # 2 fast cycles, keyless echo model
 *   node src/night-crew.mjs --hours 6         # the real night shift
 *   OMEGA_MODEL_API_KEY=... node src/night-crew.mjs --hours 6
 *
 * Pull the plug any time (Ctrl-C, kill, crash): rerun the same command and
 * the crew resumes from runs/<run-id>/checkpoint.json + state.json. Finished
 * fixes are never repeated — the transforms are idempotent and done issue
 * keys are persisted before the next cycle starts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, createModel, createRunner, crewWorkflow, logLine, now, readCheckpoint } from "./crew.mjs";

const args = process.argv.slice(2);
const demo = args.includes("--demo");
const hours = Number(args[args.indexOf("--hours") + 1] ?? (demo ? 0 : 6));
const intervalMs = demo ? Number(process.env.DEMO_INTERVAL_MS ?? 500) : Number(process.env.CYCLE_INTERVAL_MS ?? 15 * 60_000);
const runId = process.env.RUN_ID ?? (demo ? "demo" : now().slice(0, 13).replace("T", "-"));
const runDir = join(ROOT, "runs", runId);
mkdirSync(runDir, { recursive: true });

const stateFile = join(runDir, "state.json");
const state = existsSync(stateFile)
  ? JSON.parse(readFileSync(stateFile, "utf8"))
  : { startedAt: now(), cycle: 0, done: [], skipped: [], reports: [] };
const saveState = () => {
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${stateFile}.tmp`, stateFile);
};

const issues = JSON.parse(readFileSync(join(ROOT, "fixtures/issues.json"), "utf8"));
const queue = issues.filter((i) => i.safe && !state.done.includes(i.key));
state.skipped = issues.filter((i) => !i.safe).map((i) => i.key);

const model = createModel();
// Persist the deadline so a resume after a crash/restart does not restart
// the full shift clock and push the finish time back on every restart.
if (!state.deadlineAt) {
  state.deadlineAt = new Date(Date.now() + hours * 3600_000).toISOString();
  saveState();
}
const deadline = Date.parse(state.deadlineAt);
logLine(runDir, { agent: "driver", event: state.cycle ? "resume" : "start", runId, cycle: state.cycle, queued: queue.map((i) => i.key) });
console.log(`night crew ${runId}: ${queue.length} safe fix(es) queued, model=${model.id}, run dir runs/${runId}`);

for (const job of queue) {
  state.cycle += 1;
  saveState();
  const runner = createRunner(runDir, { model });
  const saved = readCheckpoint(runDir);
  const interrupted = saved && saved.checkpoint?.phase !== "finished" && state.currentJob === job.key;
  state.currentJob = job.key;
  saveState();
  const result = interrupted
    ? await runner.resume(crewWorkflow(model, { ...job, issueKey: job.key }), { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint })
    : await runner.run(crewWorkflow(model, { ...job, issueKey: job.key }), { input: { cycle: state.cycle } });
  state.currentJob = null;
  state.done.push(job.issueKey ?? job.key);
  state.reports.push({ cycle: state.cycle, issue: job.key, status: result.status, report: String(result.output ?? "").slice(0, 500) });
  saveState();
  logLine(runDir, { agent: "driver", event: "cycle-done", cycle: state.cycle, issue: job.key, status: result.status });
  console.log(`cycle ${state.cycle}: ${job.key} ${result.status}`);
  if (Date.now() >= deadline) break;
  await new Promise((r) => setTimeout(r, intervalMs));
}

// Remaining unattended time: heartbeat so the 6-hour log is honest, re-scouting each interval.
while (!demo && Date.now() < deadline) {
  logLine(runDir, { agent: "driver", event: "heartbeat", done: state.done, skipped: state.skipped });
  await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
}

const report = [
  `# Morning report — ${runId}`,
  ``,
  `Shift started ${state.startedAt}, finished ${now()}.`,
  `Fixed unattended: ${state.done.join(", ") || "nothing"}.`,
  `Skipped for a human: ${state.skipped.join(", ") || "nothing"} (needs judgement, not a mechanical fix).`,
  `Nothing merges unless the quality gate is green; see log.jsonl for every gate decision.`,
  ``,
  ...state.reports.map((r) => `- cycle ${r.cycle} ${r.issue} (${r.status}): ${r.report}`)
].join("\n");
writeFileSync(join(runDir, "morning-report.md"), `${report}\n`);
logLine(runDir, { agent: "driver", event: "shift-complete", done: state.done });
console.log(report);
