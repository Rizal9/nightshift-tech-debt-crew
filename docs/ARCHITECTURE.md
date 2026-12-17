# Tech Debt Night Crew — Architecture

The Night Shift team is an unattended overnight tech-debt crew built on
`@future-agi/omega-core`. The code lives in `src/crew.mjs` (workflow, agents,
tools, checkpointing) and `src/night-crew.mjs` (the driver loop that runs cycles).

## The Chore

Work the SonarQube tech-debt queue overnight without a human: rank open issues,
fix only safe mechanical ones, gate them, and write an honest morning report.
Anything that needs judgement is skipped for a human.

Input comes from one of two places (both in `scout_issues`):

- **SonarQube Cloud** when `SONAR_TOKEN` and `SONAR_PROJECT_KEY` are set: open
  issues are fetched from `sonarcloud.io/api/issues/search`, and each is marked
  `safe` only when its rule is in the local `SAFE_FIXES` map (`var-to-let`,
  `eqeqeq`).
- **Local fixture** otherwise: `fixtures/issues.json` is read instead.

The driver (`src/night-crew.mjs`) filters the fixture to issues with `safe: true`
and not already in `state.done`. Non-safe issues are recorded in `state.skipped`.
It runs cycles until the queue is empty or `--hours` elapses (default 6h, or 0
with `--demo`), sleeping `CYCLE_INTERVAL_MS` (default 15 min) or
`DEMO_INTERVAL_MS` (default 500 ms in demo) between cycles. While time remains
outside demo mode it emits heartbeat log lines.

## The Two Omega Agents

Both agents use the same model (`createModel()`): `chatCompletionsModel` when
`OMEGA_MODEL_API_KEY` is set (base URL `OMEGA_MODEL_BASE_URL`, default
`https://api.cql.ca/v1`; model `OMEGA_MODEL`), otherwise the keyless `echoModel`.
Each has `tools: []`.

1. **Triage** (`triageSpec`) — ranks issues for an unattended crew. Its prompt
   says only mechanical, behaviour-preserving fixes are safe overnight and asks
   for the single safest issue next and why, in two sentences.
2. **Morning reporter** (`reporterSpec`) — writes the short morning report line.
   Its instructions say to be honest about what was skipped and never claim a
   merge the gate did not allow.

Both are registered on the `AgentWorkflowRunner` by `createRunner`.

## The Three Tools

Registered in a `ToolRegistry` by `createRunner`, created by `createTools`:

1. **`scout_issues`** (Scout) — reads open issues from SonarQube Cloud or the
   local fixture, returns `{ source, issues }`, and logs the count.
2. **`apply_fix`** (Fixer) — applies one fix to a component file. Its
   description notes it is idempotent: re-applying a finished fix changes
   nothing. Returns `{ issueKey, engine, changed }`.
3. **`quality_gate`** (Gate) — checks the SonarQube quality gate when a token
   and project key exist, else the local gate. Returns
   `{ status, source, mergeAllowed }` where `mergeAllowed` is true only when
   `status === "PASS"`.

## The Workflow

`crewWorkflow(model, job)` defines workflow `tech-debt-night-crew` with steps:
`inputStep` → `scout` (`scout_issues`) → `triage` (agent) → `fix` (`apply_fix`)
→ `gate` (`quality_gate`) → `report` (agent) → `outputStep`. The triage and
report agents receive node outputs via `{{nodes.*.content}}` template
references.

## Checkpoint / Resume and the Pull-the-Plug Test

Resume state has two layers in `runs/<run-id>/`:

- **`state.json`** (driver) — `startedAt`, `cycle`, `done`, `skipped`,
  `reports`, `currentJob`. Written atomically (`.tmp` + `rename`) before each
  cycle and after it completes, so finished issue keys are persisted before the
  next cycle starts.
- **`checkpoint.json`** (Omega runner) — `checkpointSaver` listens for
  `workflow.checkpointed` events and writes the `workflowRunId` and checkpoint
  atomically after every superstep, also logging phase, superstep and next node
  ids to `log.jsonl`.

Killing the process mid-job and rerunning the same command resumes instead of
redoing work: the driver reads `checkpoint.json`, and when its phase is not
`"finished"` and `state.currentJob` equals the job's key, it calls
`runner.resume(...)` with the saved checkpoint and input. Otherwise it calls
`runner.run(...)` for the next queue item. Done issues are never re-queued, and
the fix transforms are idempotent. That is the pull-the-plug test.

## Quality Gate Blocks Merges

The gate is the only authority on merging. `quality_gate` returns
`mergeAllowed = status === "PASS"` and logs every decision to `log.jsonl`.

- **SonarQube Cloud** (token + project key): `PASS` only when
  `projectStatus.status === "OK"`.
- **Local gate**: runs `node --check` on `sample/src/legacy.js` and scans it for
  remaining debt patterns (`var ` declarations or non-strict `==`). `PASS` only
  if syntax is valid and no debt remains.

The workflow never performs a merge step; the reporter is instructed never to
claim a merge the gate did not allow, and the morning report states that
nothing merges unless the quality gate is green.

## Headless Tirion for Fixes (`USE_TIRION=1`)

`apply_fix` has two engines:

- When `USE_TIRION=1`, it spawns the Tirion binary headless via
  `spawnSync("tirion", ["--prompt", ...], { cwd: ROOT, timeout: 10 min })`,
  prompting it to fix the SonarQube issue with the smallest safe change and then
  stop. A non-zero exit throws with truncated stderr; `engine` is recorded as
  `"tirion"`.
- Otherwise it runs the narrow in-repo `SAFE_FIXES` transform
  (`var-to-let` or `eqeqeq`) and records `engine: "local-transform"`.
  Unknown fixes throw.

## Outputs

Each run directory holds `log.jsonl`, `state.json`, `checkpoint.json`, and the
driver's `morning-report.md` summarizing fixed issues, skipped issues and each
cycle's result.
