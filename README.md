# opencode-orca

Three-layer orchestration for OpenCode: a human-facing main session, one hidden coordinator
per mission, and native worker subagents.

The main session is where you talk. It decides per request whether to answer, plan, do a
small job itself, or hand a mission to a coordinator. A mission coordinator plans and
dispatches workers without ever talking to you. Workers report to the coordinator, not to
the main chat, so their completions stay out of the human inbox. The main session is woken
only by a human-only decision, a stalled or failed mission notice, or the mission's final
report.

## Architecture

- **Main session — agent `orca`.** Visible primary agent beside Build and Plan. It may read,
  run shell checks, use the `orca` skill, ask a question, and make small edits itself. It
  cannot launch subagents and cannot call `orca_dispatch`; it may call `orca_verify` only for
  a legacy run rooted at its own session.
  - do it yourself only when all are true: one objective, at most three files, understood
    without investigation, finishable in this turn;
  - otherwise delegate with `orca_delegate` and a self-contained brief;
  - answer and plan-only requests stay in the main session.
- **Mission coordinator — hidden agent `orca-coordinator`.** Created by the plugin behind
  `orca_delegate`, one per mission. It has no human, no `question` tool, and no edit
  permission. It plans, dispatches every ready piece in parallel waves, resolves in-scope
  worker decisions, verifies every run, sends fixes back, and escalates only genuinely
  human-owned questions. Decisions, stalled or failed notices, and the final report are what
  reach the main session.
- **Workers — `orca-builder`, `orca-general`, `orca-reviewer`, `orca-researcher`.** Native
  subagent children of the coordinator. Their contract is unchanged; their parent is now
  the coordinator. Reviewer and researcher stay read-only. A worker's only contact is its
  parent.
- **Inspection.** The desktop GUI Run panel is disabled in this build. Use OpenCode's
  native subagent view to inspect children, and `orca_status` in Code Mode for a compact
  read of the missions and runs the current session may see. The `orca.state` RPC remains
  available for desktop tooling.

There are seven Orca tools:

- `orca_delegate` — main only; creates the coordinator session for one mission and returns
  `{ missionID, coordinatorSessionID }` immediately.
- `orca_resume` — main only; `orca_resume({ missionID, note })` prompts the coordinator and
  revives a stalled mission.
- `orca_dispatch` — coordinator only, bound to a live mission; each call spawns one parallel
  wave and creates one run. A larger ready set is split into further calls of at most
  `maxOrders`.
- `orca_verify` — coordinator only for mission runs, one run at a time with `runID`; the main
  agent may use it only for a legacy run rooted at its own session. Run-scoped verification
  against the baseline, with path attribution and acceptance checks, failing closed on
  incomplete evidence.
- `orca_escalate` — coordinator only; `kind: 'decision'` with at most five options, or
  exactly one `kind: 'final'`, the tool route into the main session.
- `orca_answer` — main only; resumes a waiting coordinator once with the human's answer.
- `orca_status` — Code Mode read; discovered with `search('orca_status')`, then called as
  `tools.orca.status({})` with no input. The main session sees its missions and legacy runs;
  the coordinator sees its own runs. It never starts, resumes, or steers a worker.

## Status

The current release candidate has the three-layer mission flow implemented and unit-tested:
the seven tools above, the hidden coordinator agent, coordinator-bound dispatch and verify,
escalation, resume and answer, stall nudging, and mission-aware status. The existing ledger,
diagnostics, doctor, and read-only trust machinery are retained.

What has and has not been run:

- Provider-backed **end-to-end validation of the mission flow has not been run yet**. The
  unit suite exercises the pieces; nothing here has yet watched a real model turn delegate,
  dispatch, escalate, answer, and finish across the provider boundary.
- The local `v0.1.0` tag marks the Foreman release after the Kimi K3.1 Pro gate at
  `1c9ee8d`, and the local `v0.2.0` tag marks the Foreman→Orca rename. Neither tag is on
  `origin` (it currently has no tags), and `package.json` is still `0.1.0`.
- `bun run check` is now typecheck plus the full test suite. It no longer builds the GUI
  bundle or asserts a `dist` artifact.
- The GUI source and its tests remain, but the `./gui-experimental` export and the `dist`
  entry are removed from `package.json`, and the Run panel is disabled in this build.
  `bun run build:gui` remains an opt-in script. Re-enabling the GUI means restoring the
  export in `package.json` and running `bun run build:gui`.

Other implemented pieces:

- Durable ledger (`ctx.storage`) with stages, child index, root-scoped queues, startup
  reconciliation, and stale-verdict handling.
- Session tracker for subagent reports, execution resume/failure, and pre-bind buffering.
- `orca.state` RPC plus `changed` events.
- Opt-in diagnostics with bounded in-memory retention, a closed event/data allowlist, hashed
  session IDs, and a filtered `diagnosticsExport` RPC. Off unless `diagnostics.enabled` is
  exactly `true`.
- `doctor` RPC: bounded, no-model health checks for storage, agents, tools, skill, VCS, and
  linked worktrees.
- Bounded per-root run context in `instructions.entry`: one entry per root, capped at 8 runs
  and 1800 characters, actionable runs first, with an honest overflow pointer. Old
  `orca.run.*` entries are migrated on the first change or state access and removed in full.

Known limitations:

- Provider-backed mission end-to-end validation is still outstanding, as above.
- The GUI Run panel is disabled; its source is not a supported inspection surface in this
  build.
- Ignored-file mutations are outside VCS fingerprint coverage.
- The `prune`/update race is dormant because `prune` has no production caller; fix it
  before enabling prune.
- A run's model-visible context is a bounded digest, not the full ledger: settled runs
  beyond the run/character cap are omitted from `instructions.entry` and remain available
  through `orca.state`. The digest says more runs exist rather than printing a unique total
  it cannot know without unbounded id tracking.
- Diagnostics are intentionally in-memory only per plugin context; export before a server
  restart if you need to keep the events.
- Final chat reports are point-in-time snapshots; the RPC shows when a verdict has gone
  stale.

### Usage and cost

Orca records usage and cost per order, not just per mission. An order stores the host's
five-part breakdown — `input` (excluding cached input), `output`, `reasoning`, `cacheRead`,
and `cacheWrite` — plus the host-reported USD `cost`, while the `tokens` total is kept. A
legacy total-only record has no breakdown, so `usage` is unknown; unknown is never shown as
`0`, and stored values never regress when a later report is lower.

`orca_status` exposes this on every order as `usage`, `cost`, and `costSource` (`"host"` or
`"estimated"`). Runs, missions, and the summary aggregate `usage` and `cost` with `known`
and `unknown` counts (`cost` also counts `estimated`), so a partial total is marked rather
than passed off as complete. The summary also keeps `tokens` with its own known/unknown
counts.

Cost follows the host where it can. A non-zero host cost wins; an all-zero breakdown with a
host `0` is a real zero. When the host reports `0` (or nothing) for spent tokens — observed
for the `opencode-go` subscription provider — Orca estimates from the rates the host already
exposes through its own model catalog (`model.list`; no network fetch by the plugin), labels
the result `estimated`, and leaves cost unknown when a needed rate is missing. Reasoning
tokens use the output rate, and context tiers use the model's base rate.

The mission final delivered to the main session carries a plugin-computed worker usage line
and a labelled coordinator line from one bounded session read. Unknowns are explicit:

```
Usage (2 workers, 1 unknown, partial): input 1k · output 0 · cost $0.05 partial
Coordinator: input 2k · output 1k · cache read 4k · cost $0.25
```

Reasoning is folded into the line's `output` figure; `cache read` and `cache write` appear
only when non-zero.

## Install from a checkout

Orca is installed from a local checkout rather than a registry version. Clone the
repository (or use an existing clone), then install dependencies in that checkout:

```bash
git clone https://github.com/wukrit/opencode-orca.git
cd opencode-orca
bun install
```

The GUI build is opt-in and not needed for the normal three-layer flow:

```bash
bun run build:gui
```

Add the plugin to `opencode.json` using that checkout's absolute path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-orca",
      "options": {
        // Diagnostics are off unless this is exactly true. Omitting them is the same as false.
        "diagnostics": { "enabled": false }
      }
    }
  ]
}
```

A bare `"plugins": ["/absolute/path/to/opencode-orca"]` entry also works when you need no
options. Then select **Orca** in the agent picker (or set `default_agent: "orca"`).

For a local development plugin, enable diagnostics explicitly. `level` is the minimum
retained level (`debug`, `info`, `warn`, or `error`; default `info`): use `info` for
lifecycle outcomes or `debug` for the most detail. `console` mirrors each accepted event as
one `[orca-diag]` JSON line:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-orca",
      "options": {
        "diagnostics": {
          "enabled": true,
          "level": "debug",
          "console": true,
          "maxEvents": 2000
        }
      }
    }
  ]
}
```

`maxEvents` defaults to 1000 and clamps to the hard cap of 5000. The other implemented
options are `maxOrders` (default 8), `defaultChecks`, `defaultAgent` (default
`orca-general`), and `reviewerAgent` (default `orca-reviewer`). A dispatch with more orders
than `maxOrders` is rejected, so a larger ready set is sent in further batches at that
limit; Orca never raises or bypasses the option itself.

Orca registers a custom `defaultAgent`/`reviewerAgent` alias only when that id does not
already exist. A custom `reviewerAgent` counts as read-only only when Orca created the
alias; a canonical or pre-existing agent named there keeps its own contract, so empty-file
orders fail closed unless the agent is a registered read-only one.

### Update or install on another computer

The `package` value is a filesystem path, not a git ref or version pin, so each computer
needs its own checkout at the path you name. To update an existing checkout:

```bash
git -C /absolute/path/to/opencode-orca pull --ff-only
(cd /absolute/path/to/opencode-orca && bun install)
```

A clone made before the 2026-12-02 one-time history rewrite shares no history with the
current `master`, so `pull --ff-only` fails there. In that clone, fetch and move `master` to
the rewritten head instead; this discards local commits on `master`, so check `git status`
first:

```bash
git -C /absolute/path/to/opencode-orca fetch origin
git -C /absolute/path/to/opencode-orca reset --hard origin/master
```

Then continue with the pull commands above. A fresh clone needs none of this.

Then restart the OpenCode server or desktop that loaded the plugin. To hold a fixed
revision instead of following the checkout, clone a second copy, check out the commit or
tag you want there, and point `package` at that clone; updating means changing that path or
checking out a newer revision and reloading. Do not point `package` at a git URL or a
version number.

## Use

Ask Orca for an answer, a plan, or work. Route by deliverable:

- An **answer** or **plan only** stays in the main session from the conversation and reads.
- **Do it yourself** only when all are true: one objective, at most three files, understood
  without investigation, finishable in this turn. Otherwise delegate with `orca_delegate`.
  A one- to three-file edit, config tweak, doc fix, command or check, or quick git operation
  fits only when those conditions hold. The main session runs the relevant check and tells
  you what it ran.
- **Delegate a mission** for everything else: multi-part or parallelizable work,
  long-running work, investigation across many files, independent review or verification,
  or work that would bury the chat in tool noise. The main session calls `orca_delegate`
  with a self-contained brief: objective, constraints, decisions already made, acceptance,
  and any authority you granted — commit, push, delete, install, or external send. If none
  was granted, it says so and does not infer it. One mission per independent objective;
  several missions may run in parallel.

Each dispatch call spawns one parallel wave and creates one run. The coordinator splits a
larger ready set into further calls of at most `maxOrders`. Serialization happens only for a
real data dependency or overlapping write scope. Workers run in the background and report
to the coordinator. The coordinator resolves in-scope questions itself and resumes the same
child rather than spawning a duplicate.

The main session does not monitor or poll. It stays available for other questions and
direct work. If a mission needs a human decision, the main session restates the question and
numbered options in plain chat without the `[orca]` envelope or ids; when you answer it
passes that chosen option's full text to `orca_answer` and the coordinator resumes. When the
mission finishes, the main session reports the outcome and summary without ids.

To ask about progress, use the main session; only then does it read `orca_status` through
Code Mode with `search('orca_status')`, then `tools.orca.status({})` with no input. Do not
invent a namespace, syntax, or filter. Start or steer workers from the coordinator only;
Code Mode never does either and never runs arbitrary scripts.

Mission and run ids are internal tokens.

## Decisions and worker models

Workers execute the brief. Routine implementation, test, and tool choices are theirs; they
do not ask for permission or re-plan. A worker stops only for a material decision or
ambiguity that would change scope, acceptance, user-visible behavior, data, or needs
authority it does not have, and returns `status: needs-decision` with the question, options,
and a recommendation. The coordinator decides in-scope questions and resumes the same child
with `subagent({ agent, description, prompt, sessionID: childSessionID })`, using the `agent`
and `childSessionID` from the dispatch output and the answer or fix as `prompt`, so no
duplicate child is spawned.

The coordinator escalates only a preference, a scope or priority tradeoff, credentials,
budget, or authorization, with at most five options. The main session restates the question
and numbered options in plain chat without the `[orca]` envelope or ids, and passes the
chosen option's full text to `orca_answer`. If the coordinator goes idle with nothing running
and nothing escalated, the plugin nudges it once, then marks the mission stalled. On a
stalled notice the main session tells the human; if they want it continued it calls
`orca_resume({ missionID, note })`. Delivery is at-least-once, so a crash may repeat a
message; the coordinator still sends its final only once.

To run the roster cheaper or at a lower-reasoning variant, set the model on the worker
agents only:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    // Only the workers you want cheap. The main and coordinator keep their own model.
    "orca-builder": { "model": "provider/model#low" },
    "orca-general": { "model": "provider/model#low" }
  }
}
```

`#low` is only an example: use a variant the model actually advertises. If the model has no
variant, omit the suffix; do not append `#low` blindly. Do not set the top-level `model`, a
provider default, or a hardcoded model in Orca options or per-order `model` fields unless
the user asked for it. A worker without this override inherits the mission model. No model
is hardcoded for the main agent or the coordinator.

## Inspection and the disabled GUI

The desktop GUI **Orca Run** panel is disabled in this build. Its source and tests remain,
and `bun run build:gui` still exists, but the package no longer exports the GUI and no
`dist` artifact is shipped or asserted. To use it again, restore the `./gui-experimental`
export in `package.json` and run `bun run build:gui`.

Until then:

- use OpenCode's native subagent view to inspect a coordinator's worker children;
- use `orca_status` from the main session for a compact mission/run summary, or from a
  coordinator for its own runs;
- use the `orca.state` RPC for desktop tooling that needs the full run view.

## Diagnostics

Diagnostics are opt-in. Unless `diagnostics.enabled` is exactly `true`, every diagnostics
call is a no-op. `level` is the minimum retained level and `console` (default `false`) adds
one console line per accepted event.

Retention is bounded and in memory, per plugin context: a ring of 1000 events by default
(`maxEvents`, hard cap 5000). When it is full, the oldest event is evicted and counted in
`dropped`. Events are never persisted and never uploaded; export before restarting the
server if you need to keep them.

The envelope is closed and versioned (`v: 1`). Data is a small per-event allowlist of
counts, enums, and booleans. Prompts, messages, code, command text or output, file contents,
paths, URLs, environment values, and raw `Error` objects have no field to travel in. Session
IDs are replaced with the first 12 hex characters of their SHA-256 hash
(`rootSessionIDHash`, `childSessionIDHash`); run and order IDs must be internal tokens.

`diagnosticsExport` accepts `runID`, `since` (inclusive epoch milliseconds), `minLevel` (or
the `level` alias), `limit` (default and maximum 1000), and `order` (`"newest"` by default,
or `"oldest"`). The result states `v`, `enabled`, `order`, `events`, `total` before the limit
was applied, `truncated`, and `dropped`. Disabled diagnostics export an empty,
`enabled: false` result. Returned envelopes are copies, so a caller cannot mutate the
buffer.

## Doctor and RPC

The `orca` RPC exposes `state`, `diagnosticsExport`, and `doctor`, plus `changed` events.
`state` returns `{ runs }` views for a root session; `changed` carries `rootSessionID`,
`runID`, and `revision`.

`doctor` is a bounded, no-model health probe. It makes no provider or model call and
returns `{ ok, checks }`, one row per check, each with a closed `name` and, on failure, a
token `code`:

- `storage` — set, get, remove roundtrip
- `storage_scan` — durable scan used by startup reconciliation
- `agents` — `orca`, `orca-coordinator`, and the four roster ids registered
- `tools` — `orca_delegate`, `orca_resume`, `orca_escalate`, and `orca_answer` present
  direct-only; `orca_dispatch` and `orca_verify` present direct-only; and the read-only
  `orca_status` present with Code Mode enabled
- `skill` — the `orca` skill registered and readable
- `vcs` — a provider and readable tree-fingerprint evidence
- `worktree` — a coherent location, and a linked worktree listed in the project inventory

Each check has a 2 s timeout and its own guard, so one failure does not hide the rest. Codes
such as `agent_missing`, `tool_codemode_enabled`, `tool_codemode_disabled`,
`vcs_evidence_unavailable`, `worktree_not_listed`, and `timeout` name the failure without
exposing paths, host values, prompts, or raw errors. A healthy report has `ok: true` with
every check `ok`.

## Develop

Run the local gate before committing:

```bash
bun run check
```

`check` runs the typecheck and all tests. The individual steps remain available:

```bash
bun run typecheck
bun test
```

The GUI build is separate and opt-in:

```bash
bun run build:gui
```

### Host smoke

`scripts/host-smoke.ts` drives the installed `opencode` CLI over raw loopback HTTP. It
creates a disposable git repo under `$ORCA_SMOKE_ROOT`, else `$TMPDIR/opencode` (use a roomy
`TMPDIR` such as `/var/tmp` when `/tmp` is small), writes a project `opencode.json` that
points at this source worktree and enables diagnostics (`info`, a 2000-event bounded buffer,
console off), starts `opencode serve` with all four XDG roots inside the scratch directory
on `127.0.0.1` and an ephemeral port, and stops the server in a `finally`.

Data isolation is enforced before anything is created or spawned:

- `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` all resolve
  inside the scratch directory; inherited real values and `OPENCODE_DB` overrides are
  stripped from the child environment.
- A hard preflight rejects a scratch root that is equal to, inside, or symlinked into a real
  OpenCode directory. It runs before `mkdir`/`mkdtemp` and again before every child.
- Each run starts from a fresh scratch database. Before any prompt, an unscoped
  `/api/session` listing must return zero sessions, so no pre-existing database or session
  can leak in.
- For provider-backed scenarios only, the harness reads the active `opencode-go` credential
  row from the real database strictly read-only, writes it to a `0600` temporary file, and
  imports it with `opencode auth import --standalone` into the scratch database. The
  temporary file is removed immediately; no other credential is copied.
- On success the scratch database is deleted. On failure or signal it is scrubbed (every
  credential row deleted with `secure_delete`, checkpointed, vacuumed, and byte-checked) and
  retained; `failure.json` records its path. The retained `server.log` is redacted and the
  announced password is never printed.

```bash
bun run smoke:host -- --scenario doctor
bun run smoke:host -- --scenario mission
bun run smoke:host -- --scenario decision
```

`doctor` makes no provider call. `mission` spends one provider prompt: the main `orca`
session delegates a two-order mission through `orca_delegate`, and the plugin-created
coordinator dispatches it. The scenario checks that the main session stays isolated from
worker traffic, that the coordinator reports, and that exactly one final delivery reaches
the main session.

`decision` spends exactly two provider prompts, a hard budget. Prompt 1 delegates a mission
whose coordinator dispatches one builder (writing `decision-a.txt`), then escalates one
decision and waits. The harness checks that exactly one decision reaches main, main stays
isolated from worker and coordinator-idle traffic, the first worker completion reaches the
coordinator, and the coordinator is neither nudged nor stalled while the decision is open.
Prompt 2 answers `beta`; the resumed coordinator dispatches a second builder
(`decision-b.txt`), waits for both worker completions, verifies both runs, and escalates one
verified final. The harness checks one answer, two verified runs, both exact files, exactly
two unsolicited main deliveries (decision + final), and zero dropped or truncated
diagnostics. A third harness prompt is impossible: the budget guard throws before sending.

The first order declares `["decision-a.txt","decision-b.txt"]` while its worker writes only
`decision-a.txt`. This is a workaround for sequential runs in one worktree: verification is
whole-tree, so `attribute()` (`src/orca/verify.ts`) would report the later file as
unattributed in the earlier run, or `toView` (`src/orca/types.ts`) would mark the earlier
verdict stale after the later write. The verified-final check (`src/orca/mission.ts`)
requires every run's stored fingerprint to match the current tree, so the earlier run's
scope must cover later files. The mission `needs-decision` state is not exposed by the
`orca.state` RPC or the diagnostics export, so the scenario asserts its observable
consequences instead: one decision delivery, no answer before prompt 2, and no nudge or
stall while it is open.

Every decision run writes `decision-observation.json` with the raw merged-channel deliveries. A
failed run can be re-classified without spending again:

```bash
bun run smoke:host -- --replay /path/to/scratch/decision-observation.json
```

`--replay` reads only that file: no server, credentials, or provider call.

Result on 2026-12-03: isolated `doctor` **passed** 7/7 checks with zero pre-existing
sessions.

Decision scenario result on 2026-12-03: **passed** (exit 0, 15:27:07–15:27:40Z). Isolation
was verified before the run: zero pre-existing sessions and the scratch database; `doctor`
reported healthy 7/7. The scenario used exactly its two-harness-prompt budget in one provider
run with no retry, on `opencode-go/deepseek-v4.1-flash`. It printed:

```
decision: verified (2 runs, 2 builder orders, 2 files)
coordinator worker completions: 2/2, answers=1, nudges=0
main unsolicited deliveries: 2 (decision=1, final=1 verified, worker=0, coordinator-idle=0, stalled=0, failed=0, other=0)
diagnostics: dropped=0, dispatch.ok=2, verify.ok=2
```

`decision-b.txt` contained exactly `choice=beta`. The run added no `Failed to drain Session`
line to the real log.

`canonical` and `worktree` assumed the main session could call `orca_dispatch` directly.
They now exit with an explanatory error before spending anything; use `mission` for the
mission flow.

These scenarios are opt-in and are not part of `bun run check`. Run them on the target host
and read the printed verdict. Provider-backed mission validation on this candidate is
**not yet run**; see [Release readiness](#release-readiness).

## Release readiness

This records the readiness of the current checkout on the development host. It is not a
GitHub CI run and not a complete release sign-off.

### Verified on this checkout

- [x] `bun run check` passes: typecheck and the full test suite.
- [x] Deterministic lifecycle, restart reconciliation, plugin setup, RPC, and view tests
      pass.
- [x] Guardrails prove `orca_dispatch` and `orca_verify` are registered `codemode: false`
      and coordinator-bound, the main agent cannot launch subagents, and the roster stays
      read-only restricted.
- [x] `orca_status` is the one read-only Code Mode tool; it never starts or steers a worker.
- [x] Policy tests cover direct small work, delegated multi-part missions, and plan-only
      requests that use neither.
- [x] `doctor` reports healthy on an isolated no-provider host, including storage, agents,
      tools, skill, VCS, and worktree checks.
- [x] Diagnostics stay disabled unless `diagnostics.enabled` is exactly `true`; export is
      bounded, filtered, and redacted by construction.
- [x] The run context remains bounded per root and historical after compaction.

### Deferred: provider-backed mission smoke (not run)

- [ ] `bun run smoke:host -- --scenario mission`: main delegates, the coordinator dispatches
      two independent orders in parallel, workers report, verification runs, and exactly one
      final reaches the main session.

### Deferred: manual desktop sign-off (blocked on desktop access)

The GUI Run panel is disabled in this build, so its old sign-off checklist does not apply
until the export is restored and `bun run build:gui` is run. The supported inspection path
is OpenCode's native subagent view plus `orca_status`.

### Deferred: manual mobile sign-off (human phone check)

1. Delegate a mission from desktop or TUI, then open the same session on the phone.
2. Confirm one decision arrives as plain chat with numbered options and a recommendation,
   and that answering it resumes the mission.
3. Confirm the final report is readable: outcome first, then decisions, then evidence, and
   the last 500 characters still carry the bottom line.
4. Confirm the main session did not receive worker progress messages.

Pass evidence: screenshots of the decision and final report, plus one note on the phone
model and app version.

## Follow-ups

- [ ] Run the provider-backed `mission` host smoke on this candidate.
- [ ] Run the manual mobile check above when a phone is available.
- [ ] Restore and re-sign-off the GUI panel if it returns to the build.
- [ ] Re-run `doctor` and the `mission` smoke on the target host after any tool or agent
      change.

## Layout

```
src/index.ts             server plugin: registration, RPC, tracking
src/rpc.ts               orca.state / diagnosticsExport / doctor + changed event schemas
src/gui.tsx              disabled desktop GUI source: Orca Run panel + menu item
src/gui/controller.ts    run data controller: fetch, follow, coalesce, stale-drop
src/gui/panel.tsx        ledger rendering and pure view helpers
src/orca/types.ts        shared contracts and plugin options
src/orca/agents.ts       main agent, hidden coordinator, roster agents, skill registration
src/orca/authority.ts    which role may call which Orca tool
src/orca/mission.ts      missions: delegate, escalate, answer, coordinator session
src/orca/ledger.ts       durable StorageLedger
src/orca/dispatch.ts     orca_dispatch + baseline/validation
src/orca/verify.ts       orca_verify: baselines, checks, attribution, fingerprints
src/orca/diagnostics.ts  opt-in bounded redacted events + export
src/orca/doctor.ts       no-model health checks
src/orca/status.ts       read-only orca_status Code Mode tool
src/orca/track.ts        subagent report correlation
src/orca/summary.ts      bounded per-root instructions.entry context
skill/SKILL.md           the doctrine
scripts/host-smoke.ts    real-host doctor/mission/decision smoke harness
```
