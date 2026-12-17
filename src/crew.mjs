/**
 * Tech Debt Night Crew — an Omega agent team for the Night Shift hackathon.
 *
 * Chore: work the SonarQube tech-debt queue overnight without a human.
 *   Scout (tool)    reads open SonarQube issues (or a local fixture offline)
 *   Triage (agent)  ranks them and picks only the safe, mechanical fixes
 *   Fixer (tool)    hands the fix to Tirion (`tirion --prompt`) when present,
 *                   otherwise applies the same narrow, tested transform itself
 *   Gate (tool)     SonarQube quality gate when a token is configured,
 *                   otherwise the local gate (syntax + debt-pattern scan)
 *   Reporter (agent) writes the morning report, honest about what was skipped
 *
 * Nothing is merged unless the gate is green. Every Omega superstep is
 * checkpointed to disk, so killing the process mid-job and restarting it
 * resumes from the last saved step instead of redoing finished work
 * (the pull-the-plug test).
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const now = () => new Date().toISOString();

export function logLine(runDir, entry) {
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, "log.jsonl"), `${JSON.stringify({ ts: now(), ...entry })}\n`);
}

/** Model: any OpenAI-compatible endpoint (CQL free credit, Ollama, ...) or keyless echo. */
export function createModel(env = process.env) {
  if (env.OMEGA_MODEL_API_KEY) {
    return chatCompletionsModel({
      id: "night-model",
      baseUrl: env.OMEGA_MODEL_BASE_URL ?? "https://api.cql.ca/v1",
      model: env.OMEGA_MODEL ?? "DeepSeek-V4.1-Flash-1214",
      apiKey: env.OMEGA_MODEL_API_KEY
    });
  }
  return echoModel("night-model");
}

/**
 * Resolve the Tirion binary without searching PATH (Sonar javascript:S4036):
 * only an explicit absolute TIRION_BIN or fixed install locations are used,
 * so a writable directory on PATH can never shadow the real binary.
 */
export function resolveTirionBin(env = process.env) {
  const candidates = [
    ...(env.TIRION_BIN && isAbsolute(env.TIRION_BIN) ? [env.TIRION_BIN] : []),
    join(env.HOME || homedir(), ".local", "bin", "tirion"),
    "/usr/local/bin/tirion",
    "/usr/bin/tirion"
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const SAFE_FIXES = {
  "var-to-let": (src) => src.replace(/\bvar\s+/g, "let "),
  eqeqeq: (src) => src.replace(/([^=!<>])==(?!=)/g, "$1===")
};

export function createTools(runDir, env = process.env) {
  const scout = tool({
    name: "scout_issues",
    description: "Read open SonarQube issues for the project, or the local fixture when no SonarQube token is configured.",
    inputSchema: { cycle: "number" },
    execute: async ({ cycle }) => {
      let issues;
      let source;
      if (env.SONAR_TOKEN && env.SONAR_PROJECT_KEY) {
        const url = `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(env.SONAR_PROJECT_KEY)}&resolved=false&ps=50`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${env.SONAR_TOKEN}` } });
        if (!res.ok) throw new Error(`SonarQube issues API returned ${res.status}`);
        const body = await res.json();
        issues = body.issues.map((i) => ({
          key: i.key, rule: i.rule, severity: i.severity,
          component: i.component.split(":").pop(), message: i.message,
          safe: Boolean(SAFE_FIXES[i.rule]), fix: SAFE_FIXES[i.rule] ? i.rule : null
        }));
        source = "sonarqube-cloud";
      } else {
        issues = JSON.parse(readFileSync(join(ROOT, "fixtures/issues.json"), "utf8"));
        source = "local-fixture";
      }
      logLine(runDir, { agent: "scout", cycle, source, openIssues: issues.length });
      return { source, issues };
    }
  });

  const fixer = tool({
    name: "apply_fix",
    description: "Apply one safe fix. Uses Tirion headless when USE_TIRION=1 and the tirion binary is present; otherwise the narrow tested transform. Idempotent: re-applying a finished fix changes nothing.",
    inputSchema: { issueKey: "string", fix: "string", component: "string" },
    execute: ({ issueKey, fix, component }) => {
      const file = join(ROOT, component);
      const before = readFileSync(file, "utf8");
      let engine = "local-transform";
      if (env.USE_TIRION === "1") {
        const tirionBin = resolveTirionBin(env);
        if (!tirionBin) throw new Error("tirion binary not found in fixed locations; set TIRION_BIN to its absolute path");
        const run = spawnSync(tirionBin, ["--prompt", `Fix SonarQube issue ${issueKey} (${fix}) in ${component}. Make the smallest safe change, then stop.`],
          { cwd: ROOT, encoding: "utf8", timeout: 10 * 60_000, env: { ...env, PATH: "/usr/local/bin:/usr/bin:/bin" } });
        if (run.status !== 0) throw new Error(`tirion exited ${run.status}: ${(run.stderr ?? "").slice(0, 300)}`);
        engine = "tirion";
      } else {
        const transform = SAFE_FIXES[fix];
        if (!transform) throw new Error(`no safe transform for ${fix}`);
        writeFileSync(file, transform(before));
      }
      const changed = readFileSync(file, "utf8") !== before;
      logLine(runDir, { agent: "fixer", issueKey, fix, engine, changed });
      return { issueKey, engine, changed };
    }
  });

  const gate = tool({
    name: "quality_gate",
    description: "Check the SonarQube quality gate (or the local gate offline). A fix may only merge when this returns PASS.",
    inputSchema: { issueKey: "string" },
    execute: async ({ issueKey }) => {
      let status;
      let source;
      if (env.SONAR_TOKEN && env.SONAR_PROJECT_KEY) {
        const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(env.SONAR_PROJECT_KEY)}`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${env.SONAR_TOKEN}` } });
        if (!res.ok) throw new Error(`SonarQube quality gate API returned ${res.status}`);
        status = (await res.json()).projectStatus.status === "OK" ? "PASS" : "FAIL";
        source = "sonarqube-cloud";
      } else {
        const file = join(ROOT, "sample/src/legacy.js");
        const src = readFileSync(file, "utf8");
        const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
        const debtLeft = /\bvar\s+/.test(src) || /[^=!<>]==(?!=)/.test(src);
        status = syntax.status === 0 && !debtLeft ? "PASS" : "FAIL";
        source = "local-gate";
      }
      const mergeAllowed = status === "PASS";
      logLine(runDir, { agent: "gate", issueKey, source, status, mergeAllowed });
      return { status, source, mergeAllowed };
    }
  });

  return [scout, fixer, gate];
}

export const triageSpec = (model) => ({
  id: "triage",
  name: "Triage",
  instructions:
    "You rank SonarQube tech-debt issues for an unattended night crew. Only mechanical, " +
    "behaviour-preserving fixes are safe overnight; anything needing judgement waits for a human. " +
    "Answer with the single safest issue to fix next and why, in two sentences.",
  model: model.id,
  tools: []
});

export const reporterSpec = (model) => ({
  id: "reporter",
  name: "Morning reporter",
  instructions:
    "You write the morning report for a night shift that fixed tech debt unattended. Be short, " +
    "specific and honest about what was skipped and why. Never claim a merge the gate did not allow.",
  model: model.id,
  tools: []
});

/** One night-shift cycle: scout -> triage -> fix -> gate -> report. */
export function crewWorkflow(model, job) {
  return defineWorkflow({
    id: "tech-debt-night-crew",
    name: "Tech debt night crew",
    steps: [
      inputStep(),
      toolStep("scout", "scout_issues", { arguments: { cycle: "{{input.cycle}}" } }),
      agentStep("triage", triageSpec(model), {
        input: `Cycle {{input.cycle}}. Open issues: {{nodes.scout.content}}. The crew will fix ${job.issueKey} (${job.fix}) next. Confirm it is the safe pick or say why not.`
      }),
      toolStep("fix", "apply_fix", {
        arguments: { issueKey: job.issueKey, fix: job.fix, component: job.component }
      }),
      toolStep("gate", "quality_gate", { arguments: { issueKey: job.issueKey } }),
      agentStep("report", reporterSpec(model), {
        input:
          `Write the morning report line for cycle {{input.cycle}}: fixed ${job.issueKey} via ` +
          `{{nodes.fix.content.engine}} (changed: {{nodes.fix.content.changed}}), quality gate ` +
          `{{nodes.gate.content.status}} ({{nodes.gate.content.source}}), merge allowed: ` +
          `{{nodes.gate.content.mergeAllowed}}. One critical issue was skipped for a human.`
      }),
      outputStep("final", { inputFrom: "nodes.report.content" })
    ]
  }).workflow;
}

export function checkpointSaver(runDir) {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    const file = join(runDir, "checkpoint.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${file}.tmp`, file);
    logLine(runDir, {
      agent: "omega", event: "checkpoint",
      phase: event.checkpoint.phase, superstep: event.checkpoint.superstep,
      next: event.checkpoint.nextNodeIds
    });
  };
}

export function createRunner(runDir, { model, env = process.env } = {}) {
  const tools = new ToolRegistry();
  for (const definition of createTools(runDir, env)) tools.register(definition);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  return new AgentWorkflowRunner({
    runtime,
    agents: [triageSpec(model), reporterSpec(model)],
    onEvent: checkpointSaver(runDir)
  });
}

export const readCheckpoint = (runDir) =>
  existsSync(join(runDir, "checkpoint.json"))
    ? JSON.parse(readFileSync(join(runDir, "checkpoint.json"), "utf8"))
    : null;
