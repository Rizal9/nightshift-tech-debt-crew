# Tech Debt Night Crew

An unattended agent crew for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift)
(WeMakeDevs × Sonar × Future AGI, 17–23 Dec 2026). Built with **Tirion**,
run on **Omega** (`@future-agi/omega-core`).

## The chore

Every dev team has a SonarQube tech-debt queue nobody wants to touch. The
night crew works it while you sleep:

1. **Scout** (tool) reads open SonarQube issues — SonarQube Cloud when
   `SONAR_TOKEN` + `SONAR_PROJECT_KEY` are set, a local fixture otherwise.
2. **Triage** (Omega agent) ranks them; only mechanical, behaviour-preserving
   fixes are safe overnight. Anything needing judgement is skipped for a human.
3. **Fixer** (tool) hands the fix to Tirion headless (`tirion --prompt`,
   `USE_TIRION=1`), or applies the same narrow tested transform locally.
4. **Gate** (tool) checks the SonarQube quality gate (local gate offline).
   **Nothing merges unless the gate is green.**
5. **Reporter** (Omega agent) writes the morning report — short, specific,
   honest about what was skipped and why.

Every Omega superstep is checkpointed to `runs/<run-id>/checkpoint.json`
with a timestamped `log.jsonl`. Kill the process mid-job, rerun the same
command, and the crew resumes from the last saved step — finished fixes are
never repeated (pull-the-plug test, covered by `npm test`).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Run it

Requires Node.js ≥ 22.18.

```sh
npm install
npm run demo        # 2 fast cycles, keyless echo model, local fixture
npm test            # pull-the-plug test: SIGKILL mid-shift, resume, no repeats
npm run reset-demo  # restore the sample's tech debt
```

With a real model — any OpenAI-compatible endpoint (free local Ollama, or a
hosted gateway). No paid key is required:

```sh
OMEGA_MODEL_BASE_URL=https://api.cql.ca/v1 \
OMEGA_MODEL=DeepSeek-V4.1-Flash-1214 \
OMEGA_MODEL_API_KEY=... \
node src/night-crew.mjs --hours 6
```

The real night shift (≥ 6 unattended hours, heartbeat log in `runs/`):

```sh
node src/night-crew.mjs --hours 6
```

## Tools used

- **Tirion** (Sonar) — main build tool; also invoked headless by the fixer.
  Model via a custom OpenAI-compatible provider profile.
- **Omega** (Future AGI) — `@future-agi/omega-core`, `@future-agi/omega-sdk`
  and `@future-agi/omega-memory` from npm (never the `@omega` scope).
  Two agents work together: **Triage** picks the safe fix, **Reporter**
  writes the morning report. Progress is checkpointed to disk after every
  superstep, so a restarted process resumes from its last saved step, and
  every step lands in the timestamped `runs/<run-id>/log.jsonl`.
  Cookbook 39 (crash-safe workflow) and 41 (nightly scheduled agent) from
  github.com/future-agi/omega were the references.
- **SonarQube Cloud** — issue source + quality gate (free for public repos).
- Muse (Meta AI) assisted with scaffolding and verification; Tirion wrote
  the architecture doc and is the fixer engine in the loop.

## License

MIT
