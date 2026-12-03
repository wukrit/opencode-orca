# opencode-orca

Three-layer orchestration for OpenCode: a human-facing main session, one hidden coordinator
per mission, and native worker subagents.

The main session is where you talk. It decides per request whether to answer, plan, do
coherent work itself, or hand a mission to a coordinator. A mission coordinator plans and
dispatches workers without ever talking to you. Workers report to the coordinator, not to
the main chat, so their completions stay out of the human inbox. The main session is woken
only by a human-only decision, a stalled or failed mission notice, or the mission's final
report.

## Architecture

- **Main session — agent `orca`.** Visible primary agent beside Build and Plan. It may read,
  run shell checks, use the `orca` skill, ask a question, and make coherent edits itself. It
  cannot launch subagents and cannot call `orca_dispatch`; it may call `orca_verify` only for
  a legacy run rooted at its own session.
  - do it yourself when the work is one coherent piece you can finish in this turn without
    investigation; three files is only a size guard, not the criterion;
  - otherwise delegate with `orca_delegate` when the work decomposes into independent,
    checkable pieces, needs investigation, is long-running, or needs independent review;
  - answer and plan-only requests stay in the main session.
- **Mission coordinator — hidden agent `orca-coordinator`.** Created by the plugin behind
  `orca_delegate`, one per mission. It has no human, no `question` tool, and no edit
  permission. It plans, groups work by independence, and dispatches only pieces that share
  no context and have disjoint write scopes; sequential or shared-context work stays with
  one general worker. It resolves in-scope worker decisions, verifies every run, sends fixes
  back, and escalates only genuinely human-owned questions. Decisions, stalled or failed
  notices, and the final report are what reach the main session.
- **Workers — `orca-builder`, `orca-general`, `orca-reviewer`, `orca-researcher`.** Native
  subagent children of the coordinator. Their contract is unchanged; their parent is now
  the coordinator. Reviewer and researcher stay read-only. A worker's only contact is its
  parent.
- **Inspection.** The desktop **Orca Run** panel shows one mission as a three-rail
  timeline. `orca_status` gives a compact read of the missions and runs the current session
  may see in Code Mode, and `orca_fanout` starts and collects read-only research/review
  waves from a coordinator script. The `orca.state` RPC remains available for desktop
  tooling.

There are eight Orca tools:

- `orca_delegate` — main only; creates the coordinator session for one mission and returns
  `{ missionID, coordinatorSessionID, isolation, worktree? }` immediately.
  `isolation?: "shared" | "worktree"` selects where the mission runs; see
  [Worktree isolation](#worktree-isolation).
- `orca_resume` — main only; `orca_resume({ missionID, note })` prompts the coordinator and
  revives a stalled mission.
- `orca_dispatch` — coordinator only, bound to a live mission; each call spawns one parallel
  wave and creates one run. A wave carries at most three to four write orders; a larger
  independent set is split into further calls, and `maxOrders` is a hard cap that is never
  raised or bypassed. `files` accepts exact paths, directory prefixes, and simple globs;
  other patterns are rejected. See [Report-only orders and scope](#report-only-orders-and-scope).
- `orca_verify` — coordinator only for mission runs, one run at a time with `runID`; the main
  agent may use it only for a legacy run rooted at its own session. Run-scoped verification
  against the baseline, with path attribution and acceptance checks, failing closed on
  incomplete evidence. Report-only orders get the terminal outcome `reviewed` instead of
  `verified`; see [Report-only orders and scope](#report-only-orders-and-scope).
- `orca_escalate` — coordinator only; `kind: 'decision'` with at most five options, or
  exactly one `kind: 'final'`, the tool route into the main session.
- `orca_answer` — main only; resumes a waiting coordinator once with the human's answer.
- `orca_status` — Code Mode read; discovered with `search('orca_status')`, then called as
  `tools.orca.status({})` with no input. The main session sees its missions and legacy runs;
  the coordinator sees its own runs. It never starts, resumes, or steers a worker.
- `orca_fanout` — coordinator-only, read-only Code Mode; start a bounded researcher/reviewer
  wave with `tools.orca.fanout({ orders })`, then read its reports with
  `tools.orca.fanout({ collect: runID, waitMs? })`. It never accepts files, acceptance checks,
  a model override or a writable agent. See [Fan-out](#fan-out).

## Fan-out

`orca_fanout` lets one coordinator Code Mode script start several read-only workers and
collect their reports. It is the batched-read companion to `orca_dispatch`, not a
replacement: anything that writes, declares files, runs acceptance checks or needs a model
override stays on `orca_dispatch`.

```js
const wave = await tools.orca.fanout({
  orders: [
    { goal: "Review the auth diff", agent: "orca-reviewer", prompt: "..." },
    { goal: "Research the SDK wait API", agent: "orca-researcher", prompt: "..." },
  ],
})
const reports = await tools.orca.fanout({ collect: wave.runID, waitMs: 30000 })
```

- **Authority.** Only a coordinator bound to a live (non-terminal) mission may call it. The
  main session, workers, unbound coordinators and coordinators of finished missions are
  rejected; lookup failures fail closed. The run root is always the calling coordinator.
  `collect` re-resolves the caller after any wait and re-checks the live binding, run
  ownership and the fan-out marker before returning reports. Read-only trust is re-read
  immediately before each spawn.
- **Input.** 1 to `min(maxOrders, 16)` orders of `{ goal, agent, prompt, id? }`. `agent`
  must be in the plugin-trusted read-only set (`orca-reviewer`, `orca-researcher` by
  default). `files`, `acceptance`, `model` and any other extra field are rejected, not
  ignored; so are top-level `agent`/`sessionID` identity fields. An empty trust set rejects
  every order. `collect` accepts only a safe ledger run id of the form `run_<token>`.
- **Reports.** The start call returns the run id and per-order child ids immediately: a
  native subagent is background work, so the call does not wait for completion. `collect`
  reads the tracked orders and optionally waits up to `waitMs` (default 0, hard maximum
  120 s; `fanoutWaitMs` sets the default). Every report carries `{ id, agent,
  childSessionID, status, summary, timedOut }`. The summary comes from the durable tracked
  report note, and the status prefers the child's reported footer token
  (`done`/`blocked`/`needs-decision`/…) over its stage. Summaries are capped at 1200
  characters, statuses and child session ids are clipped, and the whole result is capped at
  30,000 JSON characters; `truncated` marks a partial view. `waitMs` bounds only the polling
  wait for unfinished children: the initial and post-wait ledger reads each get their own
  fixed 1 s budget, and every read is also raced against the abort signal. Total collect time
  is therefore at most `waitMs` plus two read budgets (about 2 s), so a tiny `waitMs` cannot
  turn a healthy store into a read timeout, and a hung store cannot hold the call open.
  Children that miss the deadline stay normally tracked and report through the usual channel.
- **Not verification evidence.** A fan-out run has no declared files or acceptance checks,
  so it is never proof for a mission's `verified` final and never blocks one. A verified
  final still needs at least one verified write run rooted at the coordinator and no blocking
  run. `orca_verify` always reports a fan-out run as unverified and never runs checks for it.
  Report-only `orca_dispatch` orders are different: they are `reviewed` once their report is
  well formed, and their run is `reviewed` when it contains only such orders.

## Report-only orders and scope

An `orca_dispatch` order sent to a plugin-trusted read-only agent (`orca-reviewer`,
`orca-researcher`, or an Orca-registered reviewer alias) with no `files` is **report-only**.
Once it returns a well-formed `done` report, `orca_verify` records the terminal outcome
`reviewed` with no acceptance checks. A run with at least one write order is `verified` when
it has a verified order that declares files, every write order verifies, and every
report-only order is reviewed. A run made only of such reviewed orders is `reviewed`, never
`verified`. It is neither proof nor a failure: `runFinalStanding` treats it as neutral, so
it neither counts toward nor blocks a `verified` final, just like a fan-out run.
A report-only order that failed, needs input, is still running, or returned a malformed
report still blocks. Everything else stays fail-closed: an order with no files on an agent
that is not trusted read-only never verifies, a write order without checks is still
unverified, and a verified final needs at least one verified write run and no blocking run.

A verified final also requires every non-fan-out review-only run to describe the present
tree: its stored fingerprint must match the current tree, and any unattributed path it
recorded must lie inside a proof run's write scope. Practical rule for coordinators: re-run
`orca_verify` on every run, including review-only runs, after the last change before a
verified final. Fan-out runs remain neutral.

Each `files` entry is an exact file (`src/a.ts`), a directory prefix (`src` or `src/`), or a
simple glob (`src/**`, `src/*.ts`, `src/**/*.ts`, `*.ts`). `*` matches within one path
segment; `**` is only a whole segment. A scope must start with a literal segment, so bare
`*`, bare `**`, and a leading `**/` are rejected. Braces, `?`, `[]`, `!`, absolute paths,
and `..` are rejected at dispatch. Dispatch overlap validation and verification attribution
share the matcher; overlap is conservative for globs and treats names that differ only by
case or Unicode normalization as possibly the same file, while attribution itself stays
exact. Two literal scopes overlap when they are equal or one is a parent (`src` and
`src/a.ts`), and two globs overlap unless their literal prefixes already diverge (`src/*.ts`
and `tests/*.ts` are disjoint). Unsupported patterns are rejected at dispatch with a clear
error, and an unsupported stored scope makes verification fail closed.

## Worktree isolation

`orca_delegate({ goal, brief, acceptance?, isolation?: "shared" | "worktree" })` runs a
mission in the base checkout by default (`shared`); the `missionIsolation` plugin option can
change that default. With `worktree`, the plugin creates a linked git worktree on a new
branch `orca/<short mission id>` from the main session's current `HEAD`, then locates the
coordinator — and so its workers, baselines, and verification — there. The host-returned
checkout is validated first: it must be a separate linked worktree of the same repository,
not the base checkout, and not nested inside or around it; only then is the branch created
inside it, and the plugin checks that the coordinator session actually opened there. Git runs
with repository-locating `GIT_*` variables removed. A branch-name collision fails before
creation, and `coordinatorParent` cannot be combined with worktree isolation. The mission
records `worktree: { directory, branch, baseDirectory, baseBranch?, baseHead }`.

The base checkout is never modified and uncommitted base changes are **not** included. The
worktree path and branch appear in the coordinator's first prompt and in every final,
stalled, or failed message. It fails closed, with no fallback to `shared`, when the project
is not a git repo or the worktree cannot be created.

Landing is never done by the plugin. If the brief grants commit, the coordinator's protocol
is verify → commit → `orca_verify` again → final; a commit after verify invalidates that
verdict. A verified final in a worktree mission additionally requires the worktree to be on
the recorded branch, the recorded `baseHead` to be an ancestor of HEAD, and every committed
path from `baseHead..HEAD` to lie inside a verified write order's scope. The final then
states:

```
Worktree: '<directory>' (branch '<branch>').
Commits ahead of base: <n|unknown>
Uncommitted work: ...
git -C '<baseDirectory>' merge --ff-only '<branch>'
```

Main or the human runs that land command from the base checkout. The merge line is exactly
what `worktreeFinalLines` prints; a full landing, after reviewing the branch, is:

```bash
git -C <baseDirectory> log --oneline <baseHead>..orca/<short id>
git -C <baseDirectory> merge --ff-only orca/<short id>
git -C <baseDirectory> worktree remove <worktreeDirectory>
git -C <baseDirectory> branch -d orca/<short id>
```

Orca never runs the merge and never removes the worktree or deletes the branch itself. A
non-fast-forward merge is refused and left for you to resolve. Worktrees and branches are
never auto-deleted. Worktree isolation is covered by unit tests, and the `worktree-mission`
host-smoke scenario is built but has not yet been run on a real host. Use worktree isolation
when another mission is active in the same project or the tree is dirty.

## Status

The current release candidate has the three-layer mission flow implemented and unit-tested:
the eight tools above, the hidden coordinator agent, coordinator-bound dispatch and verify,
escalation, resume and answer, stall nudging, and mission-aware status. The existing ledger,
diagnostics, doctor, and read-only trust machinery are retained.

What has and has not been run:

- Provider-backed **end-to-end validation of the mission flow has not been run yet**. The
  unit suite exercises the pieces; nothing here has yet watched a real model turn delegate,
  dispatch, escalate, answer, and finish across the provider boundary.
- The local `v0.1.0` tag marks the Foreman release after the Kimi K3.1 Pro gate at
  `1c9ee8d`, and the local `v0.2.0` tag marks the Foreman→Orca rename. Neither tag is on
  `origin` (it currently has no tags), and `package.json` is still `0.1.0`.
- `bun run check` is typecheck, the full test suite, the GUI bundle build, and a bundle
  assertion: one non-empty CommonJS file, panel CSS inlined, and no server modules.
- The desktop GUI is built to `dist/gui-experimental.cjs` and exported as
  `./gui-experimental`; `dist` ships in `files`. `bun run build:gui` builds the same bundle
  directly.

Other implemented pieces:

- Report-only orders verify with the terminal `reviewed` outcome, `files` scopes use one
  exact/prefix/glob matcher shared by dispatch and verification, and `orca_delegate` supports
  an isolated linked worktree per mission.
- Durable ledger (`ctx.storage`) with stages, child index, root-scoped queues, startup
  reconciliation, and stale-verdict handling.
- Session tracker for subagent reports, execution resume/failure, and pre-bind buffering.
- `orca.state` and read-only `missions` RPCs, plus `changed` and `missionChanged` events.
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
- The Orca Run panel has been checked in a headless harness with stubbed host `ctx.ui`
  chrome, not inside the real desktop host. Its timeline also omits runs rooted at the main
  session; see [Inspection and the Orca Run panel](#inspection-and-the-orca-run-panel).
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

### Status read bounds and omission

From the main session, `orca_status` reads owned active missions first, each offered the
full per-active-mission run cap rather than a fair share until the total budget runs out.
It then reads finished missions newest first from whatever remains of one total run-body
budget, giving each at least one body while budget lasts, and finally reads legacy
main-rooted runs. One active mission may return up to `STATUS_ACTIVE_MISSION_RUN_CAP` = 60
run bodies, the `STATUS_RUN_HARD_CAP` ceiling. Ordinary roots are still read at most
`STATUS_RUN_LIMIT` = 20 bodies each, and the Orca Run panel timeline uses that same
`STATUS_RUN_LIMIT` with no opt-in raise. The whole read shares
`STATUS_TOTAL_RUN_BUDGET` = 60, `STATUS_MISSION_LIMIT` = 20 missions, and
`STATUS_READ_DEADLINE_MS` = 2,500. The raise comes only from the ledger's opt-in
`StatusReadPageOptions`: `maxLimit` up to `STATUS_RUN_HARD_CAP`, plus `offset` for a later
page; the default clamp stays at `STATUS_RUN_LIMIT`.

A mission whose own indexed runs exceed the per-mission cap is listed in
`omitted.activeCapHit`. Its view also carries the exact `runsIndexed`, `runsOmitted` for
the bodies not returned and `runsTruncated: true`, and `omitted.activeIncomplete` is true;
`reason` is `cap` unless the deadline or total budget already explains the shortfall.

The `omitted` block accounts for exactly what was not read: unread `missions` and
`activeMissions`, known-but-omitted `runs`, `runsUnknownRoots`, `legacyRuns` (`null` when
never read), `activeCapHit`, `activeIncomplete`, and one `reason` (`deadline`, `budget`,
`cap`, `unreadable`, `missions`, or `none`). A root that was never read reports `null`
counts, never a fabricated zero, and `summary.partial` is true whenever anything was
omitted. Coordinator usage is read separately for rendered missions, one second per read,
four at a time, inside the same deadline.

### Usage and cost

Orca records usage and cost per order, not just per mission. An order stores the host's
five-part breakdown — `input` (excluding cached input), `output`, `reasoning`, `cacheRead`,
and `cacheWrite` — plus the host-reported USD `cost`, while the `tokens` total is kept. A
legacy total-only record has no breakdown, so `usage` is unknown; unknown is never shown as
`0`, and stored values never regress when a later report is lower.

`orca_status` exposes this on every order as `usage`, `cost`, `costSource` (`"host"` or
`"estimated"`, or `null` with `costReason`), and `costBasis` (`"list-price"` when the
estimate borrowed another provider's catalog price). Runs, missions, and the summary
aggregate `usage` and `cost` with `known` and `unknown` counts (`cost` also counts
`estimated`), so a partial total is marked rather than passed off as complete. The summary
also keeps `tokens` with its own known/unknown counts.

Cost follows the host where it can. A non-zero host cost wins; an all-zero breakdown with a
host `0` is a real zero. When the host reports `0` (or nothing) for spent tokens — observed
for the `opencode-go` subscription provider — Orca estimates from the rates the host already
exposes through its own model catalog (`model.list`; no network fetch by the plugin), labels
the result `estimated`, and leaves cost unknown when a needed rate is missing. Reasoning
tokens use the output rate, and context tiers use the model's base rate.

An estimate labelled `estimated (list price)` means the model has no price under its own
provider in the host catalog, so Orca borrowed the catalog list price for the same model
under another provider. That is a list price, not what a subscription user actually pays.
When no needed rate exists, cost stays unknown with a short reason instead of becoming zero.

On a main-session status read, the coordinator's own session is resolved the same way and
kept separate: each mission carries a `coordinator` view (`usage`, `cost`, `costSource`,
`costBasis`, `costReason`), the summary carries `coordinatorCost`, and the final line prints
the same `estimated`, `estimated (list price)`, or `cost unknown (<reason>)` label. A
mission's `totalCost` and the summary `totalCost` carry `includesCoordinator` and `partial`,
so a total never silently presents a workers-only figure as complete; the per-mission `cost`
and `summary.cost` are workers only (`costIncludesCoordinator: false`).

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

The desktop **Orca Run** panel needs the prebuilt GUI bundle; build it once after
installing:

```bash
bun run build:gui
```

The package exports that bundle as `./gui-experimental`, and OpenCode Desktop loads it for
the listed plugin, so there is no separate GUI install step. Add the plugin to the global
`opencode.json(c)` using that checkout's absolute path (the desktop reads its plugins from
that file, not `cli.json`):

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
`orca-general`), `reviewerAgent` (default `orca-reviewer`), `fanoutWaitMs` (default 0,
clamped to 120000 for `orca_fanout` collect), and `missionIsolation` (default `shared`;
set it to `worktree` to change the delegate default). A dispatch with more orders than
`maxOrders` is rejected; that cap is never raised or bypassed. Write waves stay at three to
four orders, while `orca_fanout` uses the same option plus a hard ceiling of 16 for read-only
work. Orca never raises or bypasses the option itself.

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

Ask Orca for an answer, a plan, or work. Route by deliverable, deciding by decomposability
and the need for independent review rather than file count:

- An **answer** or **plan only** stays in the main session from the conversation and reads.
- **Do it yourself** when the work is one coherent piece you can finish in this turn without
  investigation: a concrete one-read test, with no multi-step discovery. "At most three
  files" is only a size guard, never the routing criterion. Run the relevant check and tell
  you what it ran.
- **Delegate a mission** when the work decomposes into independent, checkable pieces, needs
  investigation, is long-running, or needs independent review or verification, or would
  bury the chat in tool noise. The main session calls `orca_delegate` with a self-contained
  brief: objective, constraints, decisions already made, acceptance, and any authority you
  granted — commit, push, delete, install, or external send. If none was granted, it says so
  and does not infer it. One mission per independent objective; several missions may run in
  parallel. Pass `isolation: "worktree"` when another mission is active in the same project
  or the checkout is dirty; see [Worktree isolation](#worktree-isolation).

Each dispatch call spawns one parallel wave and creates one run. Sequential or shared-context
work goes to one general worker; split only pieces that share no context and have disjoint
write scopes, at most three to four write orders per wave, and split a larger independent set
into further calls within the `maxOrders` hard cap, never raised or bypassed. Independent
read-only research or review may fan out wider. Workers run in the background and report to the
coordinator. The coordinator resolves in-scope questions itself and resumes the same child
rather than spawning a duplicate.

The main session does not monitor or poll. It stays available for other questions and
direct work. If a mission needs a human decision, the main session restates the question and
numbered options in plain chat without the `[orca]` envelope or ids; when you answer it
passes that chosen option's full text to `orca_answer` and the coordinator resumes. When the
mission finishes, the main session reports the outcome and summary without ids.

To ask about progress, use the main session; only then does it read `orca_status` through
Code Mode with `search('orca_status')`, then `tools.orca.status({})` with no input. Do not
invent a namespace, syntax, or filter. Start or steer workers from the coordinator only;
Code Mode never does either for writing work, never runs arbitrary scripts, and its
`orca_fanout` path is read-only.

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

## Inspection and the Orca Run panel

The desktop **Orca Run** panel opens from the session panel's **+** menu. It shows one
mission as a vertical rail timeline: time flows downward across three rails for the main
session, the coordinator, and the workers. Lane headers name each role and its stored
model; the worker lane reads `mixed` or `<model>, some unknown` when orders disagree or lack
a model, and a wholly unreported model reads `unknown`. Worker bars run from dispatch to
return. Parallel workers sit side by side in up to three columns, and any further
concurrent workers collapse into one `+N` column. Events form an ordered list whose rows
carry lane text and a `wakes main session` cue for a decision, a stalled or failed notice,
or the final report; only those events cross from the coordinator to the main rail. Waits on
the coordinator rail read `waiting` or `waiting on workers` with their duration.

Reviewed runs and a reviewed report-only order show a `Reviewed` state distinct from
Verified and Unverified; a returned report not yet reviewed shows `Report`, and one whose
review was recorded as unverified shows `Unverified`. Fan-out runs are labelled as
read-only fan-out. A worktree mission's line
shows its branch and a truncated worktree path, with the full path in the tooltip. While the
mission has not finished, that line also shows commits ahead of the base and an
uncommitted-work marker when a quick bounded git read succeeds; when it does not, both are
omitted rather than guessed. The coordinator's own cost appears with its label (`estimated`
or `estimated (list price)`), and the total says whether it includes the coordinator.

The bars on the rails are mouse targets; the rows in the collapsible **N workers details**
list are the keyboard and screen-reader controls. Both open that order's child session when
one exists. The coordinator header, and the coordinator rail as a mouse target, open the
coordinator session. A compact mission list above the timeline covers this chat's missions. Its default
is pinned once shown, so a newly started mission does not steal the view until the pinned
mission disappears or you select another; switching sessions clears the previous session's
list and selection. A live `now` marker follows a running mission. Tokens show cached reads
separately from fresh input, and cost is marked `estimated` when it was computed locally and
`unknown` when nothing is known; unknown is never rendered as zero. One hint line below the
timeline reports hidden older missions, runs, workers, decisions, or events and whether the
view may be incomplete.

Honest limitations:

- coordinator waiting stretches are inferred from the gaps between recorded events, not
  measured idle time;
- the vertical scale is compressed: order is preserved and a longer gap takes more room,
  but each gap is clamped, so it is not linear time; equal-timestamp events stack into
  separate rows;
- runs created before the coordinator refactor, or otherwise rooted at the main session,
  are not shown;
- the panel has been checked in a headless harness with stubbed host `ctx.ui` chrome, not
  inside the real desktop host;
- the GUI API is experimental (`./gui-experimental`) and may change between releases.

To enable the panel, build the bundle with `bun run build:gui` and list the plugin in the
global `opencode.json(c)`; the desktop app loads `./gui-experimental` for every listed
plugin automatically. There is no separate GUI install step. **Settings > Extensions >
Plugins** lists the plugin and can turn its GUI off. See the [GUI plugin
docs](https://opencode.ai/docs/build/plugins/gui).

### Mission timeline read model

The panel reads `missions({ mainSessionID })`: read-only, bounded in time and row counts,
and scoped to missions owned by that main session. `mainSessionID` is a caller-supplied
selector over the local host RPC, like `state({ rootSessionID })`, not an authorization
boundary; the method returns only less-sensitive projections. When the shared deadline or a
cap cuts the read short, the result says so with `partial`, `missionsTruncated`,
`runsTruncated`, or `decisionsTruncated`. Every open decision is kept, and remaining room
goes to the newest closed ones. The deadline covers rate loading too: if rates do not arrive
in time, cost stays unknown, never zero. It carries clipped display goals and decision
questions, but no prompts, briefs, answers, option text, or check output. A `missionChanged`
event (`{ mainSessionID, missionID }`) asks the panel to refetch; the older run-level
`changed` event is treated as an extra trigger. Run `verdict`/`verifiedAt` and mission
`resumedAt` are additive persisted fields, and resuming a verified order clears that run's
verdict and verification time. A run verdict may also be `reviewed`, the terminal outcome
for report-only orders; the panel shows it as `Reviewed`, not unverified. Readers tolerate
records written before these fields existed, deriving a run verdict from per-order
verification when no run verdict is stored. An order's
`stale` flag is declared in the contract but this read never sets it; staleness is observable
only on the full `state` view.

Other inspection paths remain: OpenCode's native subagent view for a coordinator's worker
children, `orca_status` from the main session or a coordinator, and the `orca.state` RPC for
desktop tooling.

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

The `orca` RPC exposes `state`, `missions`, `diagnosticsExport`, and `doctor`, plus
`changed` and `missionChanged` events. `state` returns `{ runs }` views for a root session;
`missions` returns the bounded timeline for one main session. `changed` carries
`rootSessionID`, `runID`, and `revision`; `missionChanged` carries `mainSessionID` and
`missionID`.

`doctor` is a bounded, no-model health probe. It makes no provider or model call and
returns `{ ok, checks }`, one row per check, each with a closed `name` and, on failure, a
token `code`:

- `storage` — set, get, remove roundtrip
- `storage_scan` — durable scan used by startup reconciliation
- `agents` — `orca`, `orca-coordinator`, and the four roster ids registered
- `tools` — `orca_delegate`, `orca_resume`, `orca_escalate`, and `orca_answer` present
  direct-only; `orca_dispatch` and `orca_verify` present direct-only; and the read-only
  `orca_status` and `orca_fanout` present with Code Mode enabled (exactly those two)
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

`check` runs the typecheck, all tests, the GUI bundle build, and
`scripts/check-gui-bundle.ts`, which asserts the result is one non-empty CommonJS file with
the panel CSS inlined and no server modules leaked into it. `test/gui-contract.test.ts`
keeps the GUI contract types and enums in lockstep with the RPC schema. The individual
steps remain available:

```bash
bun run typecheck
bun test
bun run build:gui
bun run check:gui-bundle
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
- For provider-backed scenarios only, the harness reads the active rows for the `opencode`
  integration behind `opencode-go` from the real database strictly read-only, writes only
  those rows to a `0600` temporary file, and imports it with
  `opencode auth import <file> --standalone` into the scratch database. The file is removed
  in a `finally`; no other credential is copied, and its values are held only to scrub the
  retained server log.
- On success the scratch database is deleted. On failure or signal it is scrubbed (every
  credential row deleted with `secure_delete`, checkpointed, vacuumed, and byte-checked) and
  retained; `failure.json` records its path. The retained `server.log` is redacted and the
  announced password is never printed.

```bash
bun run smoke:host -- --scenario doctor
bun run smoke:host -- --scenario mission
bun run smoke:host -- --scenario decision
bun run smoke:host -- --scenario worktree
bun run smoke:host -- --scenario worktree-mission
bun run smoke:host -- --scenario canonical --plugin-dir /path/to/frozen-plugin
```

`--plugin-dir <dir>` (or `ORCA_SMOKE_PLUGIN_DIR`) loads the plugin from a frozen directory
instead of this source worktree. The path is resolved and must already be a directory; an
empty, missing, or non-directory path is rejected before any scratch or provider work. The
default remains the checkout that owns the script.

Every scenario has a hard budget of harness prompts sent to the main session; the
coordinator and workers spend their own provider calls beyond it, and the budget guard
throws before an extra prompt is sent.

| Scenario | Budget | What it proves |
| --- | --- | --- |
| `doctor` | 0 | The isolated server boots; `doctor` reports healthy 7/7; the diagnostics export has setup events and redacts paths and the password. |
| `mission` | 1 | Main delegates once; the coordinator dispatches two independent orca-builder orders, both completions reach it, both files verify, and exactly one verified final reaches main with no worker, coordinator-idle, or dropped-diagnostic leakage. |
| `decision` | 2 | Prompt 1 dispatches one builder (`decision-a.txt`), escalates one decision, and proves it reaches main once while main stays isolated and the coordinator is not nudged or stalled. Prompt 2 answers `beta`; a second builder (`decision-b.txt`) runs, both runs verify, and main gets exactly two unsolicited deliveries (decision + final). |
| `stalled-resume` | 2 | Prompt 1 delegates a no-op mission that is nudged once and stalls, sending one stalled notice. Prompt 2 resumes with `RESUME-NOTE`; one builder writes the exact `stalled-resume.txt` line, verifies, and sends one final. |
| `failed` | 1 | The harness interrupts the coordinator mid-execution with a non-shutdown reason; main gets exactly one failed notice and no decision or final. |
| `restart` | 2 | A decision stays open while the isolated server stops and starts on the same scratch data; it is not redelivered, the coordinator is not nudged or stalled, and prompt 2 answers it once for one final. |
| `canonical` | 1 | One read-only orca-researcher order verifies with the non-mutating default check (`git status --porcelain`) and no unattributed changes; main receives only the final. |
| `worktree` | 1 | A builder writes `smoke.txt` in a linked worktree; an external edit makes the stored verdict stale with its revision unchanged; a restart preserves doctor, storage, and the stale view with zero replayed deliveries or run events. |
| `worktree-mission` | 1 | One main prompt in one main session delegates two missions with worktree isolation; each coordinator verifies its file, commits it on its own `orca/<id>` branch, verifies again, then sends one verified final. Asserts the base checkout is untouched (HEAD, branch, status, index), worktrees are outside the base, each file exists only on its own branch, and each final carries the land command. Built but not yet run on a real host. |

The first order in `decision` declares `["decision-a.txt","decision-b.txt"]` while its
worker writes only `decision-a.txt`. This is a workaround for sequential runs in one
worktree: verification is whole-tree, so `attribute()` (`src/orca/verify.ts`) would report
the later file as unattributed in the earlier run, or `toView` (`src/orca/types.ts`) would
mark the earlier verdict stale after the later write. The verified-final check
(`src/orca/mission.ts`) requires every run's stored fingerprint to match the current tree,
so the earlier run's scope must cover later files. The mission `needs-decision` state is not
exposed by the `orca.state` RPC or the diagnostics export, so the scenario asserts its
observable consequences instead: one decision delivery, no answer before prompt 2, and no
nudge or stall while it is open.

Each decision-shaped run (`decision`, `stalled-resume`, `failed`, `restart`) writes
`decision-observation.json` with the raw merged-channel deliveries. A failed or finished run
can be re-classified without spending again:

```bash
bun run smoke:host -- --replay /path/to/scratch/decision-observation.json
```

`--replay` reads only that file: no server, credentials, or provider call. It re-runs the
same classification and stage assertions offline.

Results recorded on 2026-12-03, all on provider model
`opencode-go/deepseek-v4.1-flash`:

- `doctor` **passed** 7/7 checks with zero pre-existing sessions.
- `mission` and `decision` **passed** on the then-current tree.
- `stalled-resume`, `failed`, `restart`, `canonical`, and `worktree` **passed** against a
  frozen snapshot of commit `bc9fd15`; `restart` passed on its one retry after a harness
  fix.

The isolated `decision` run used exactly its two-harness-prompt budget in one provider run
with no retry and printed:

```
decision: verified (2 runs, 2 builder orders, 2 files)
coordinator worker completions: 2/2, answers=1, nudges=0
main unsolicited deliveries: 2 (decision=1, final=1 verified, worker=0, coordinator-idle=0, stalled=0, failed=0, other=0)
diagnostics: dropped=0, dispatch.ok=2, verify.ok=2
```

`decision-b.txt` contained exactly `choice=beta`. The run added no `Failed to drain Session`
line to the real log.

Known limits:

- `restart`, `failed`, and `worktree` were not re-run after the last assertion tightening;
  those newest checks are unit-tested only.
- `worktree-mission` is built but has **not** been run on a real host; it is absent from the
  recorded results above.
- `failed` skips the dispatch-rejected assertion because exercising it needs a second
  provider prompt.
- No scenario has been run against `64c463b` or later.
- `mergeDeliveryChannels` drops a pending observation when a message already carries the
  same payload, so a still-queued redelivery with identical text could be hidden. This is
  flagged for audit.

These scenarios are opt-in and are not part of `bun run check`. Run them on the target host
and read the printed verdict; each prints its scenario verdict and delivery counts.

## Release readiness

This records the readiness of the current checkout on the development host. It is not a
GitHub CI run and not a complete release sign-off.

### Verified on this checkout

- [x] `bun run check` passes: typecheck, the full test suite, the GUI bundle build, and the
      single-file/CSS/server-leak bundle assertion.
- [x] Deterministic lifecycle, restart reconciliation, plugin setup, RPC, GUI controller,
      and timeline tests pass.
- [x] Guardrails prove `orca_dispatch` and `orca_verify` are registered `codemode: false`
      and coordinator-bound, the main agent cannot launch subagents, and the roster stays
      read-only restricted.
- [x] `orca_status` and `orca_fanout` are the only read-only Code Mode tools. Status never
      starts or steers a worker; fanout starts only trusted read-only workers and has no
      write or verification path.
- [x] Policy tests cover direct coherent work, delegated independent or review-worthy work,
      and plan-only requests that use neither.
- [x] `doctor` reports healthy on an isolated no-provider host, including storage, agents,
      tools, skill, VCS, and worktree checks.
- [x] Diagnostics stay disabled unless `diagnostics.enabled` is exactly `true`; export is
      bounded, filtered, and redacted by construction.
- [x] The run context remains bounded per root and historical after compaction.

### Provider-backed host smoke (recorded 2026-12-03)

- [x] `bun run smoke:host -- --scenario mission`: main delegated, the coordinator dispatched
      two independent orders, both workers reported, verification ran, and exactly one final
      reached the main session.
- [x] `bun run smoke:host -- --scenario decision`: the decision round-trip passed within its
      two-prompt budget.
- [x] `stalled-resume`, `failed`, `restart`, `canonical`, and `worktree` passed against the
      frozen `bc9fd15` snapshot. See [Host smoke](#host-smoke) for the recorded results and
      known limits.
- [ ] `worktree-mission` is built but has not yet been run on a real host.

### Deferred: manual desktop sign-off (blocked on desktop access)

The timeline model, formatting, and controller are unit-tested, and the panel was checked in
a headless harness with stubbed host `ctx.ui` chrome. Opening it in the real desktop host
remains unverified:

- [ ] `bun run build:gui`, reload the desktop plugin, and open **Orca Run** from the session
      panel.
- [ ] Delegate a mission: delegated and dispatched labels run downward, and each lane header
      shows its role and stored model, `unknown`, or the worker lane's `mixed` / `some
      unknown`.
- [ ] Dispatch a parallel wave: workers sit side by side, and a fourth concurrent worker
      collapses into the `+N` column while the worker list still shows every order.
- [ ] Click a worker bar and activate its details row to open the child session; use the
      coordinator header and rail for the coordinator session.
- [ ] Ask and answer a decision: the decision crosses to the main rail, then answered and
      resumed labels appear.
- [ ] Finish and stall missions: the final and stalled notices cross to the main rail, and
      the `now` marker follows a running mission.
- [ ] Confirm cached token reads are separate from fresh input, and cost is marked
      `estimated` or `unknown` honestly.
- [ ] Switch sessions and confirm the previous session's data clears; restart or reconnect
      the server and confirm the panel follows it and refetches.
- [ ] Confirm a legacy run rooted at the main session does not appear in a mission timeline.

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

- [ ] Re-run all nine host-smoke scenarios against the current checkout (`64c463b` or
      later), including the new `worktree-mission` scenario and the tightened `restart`,
      `failed`, and `worktree` assertions.
- [ ] Audit `mergeDeliveryChannels` for a still-queued redelivery hidden by identical text.
- [ ] Run the manual mobile check above when a phone is available.
- [ ] Run the manual desktop GUI sign-off above when desktop access is available.

## Layout

```
src/index.ts             server plugin: registration, RPC, tracking
src/rpc.ts               state / missions / diagnosticsExport / doctor + event schemas
src/gui.tsx              desktop GUI entry: Orca Run panel + menu item
src/gui/contract.ts      GUI-side mission timeline contract
src/gui/controller.ts    run data controller: fetch, follow, coalesce, stale-drop
src/gui/timeline-model.ts  time scale, rails, worker bars, waits, mission selection
src/gui/format.ts        token, duration, model and cost formatting
src/gui/panel.tsx        three-rail timeline rendering and mission list
src/gui/panel.css        panel styles, inlined into the GUI bundle
src/orca/timeline.ts     bounded missions read model and projections
src/orca/types.ts        shared contracts and plugin options
src/orca/agents.ts       main agent, hidden coordinator, roster agents, skill registration
src/orca/authority.ts    which role may call which Orca tool
src/orca/mission.ts      missions: delegate, escalate, answer, coordinator session
src/orca/mission/worktree.ts  linked worktree creation and location for isolated missions
src/orca/ledger.ts       durable StorageLedger
src/orca/dispatch.ts     orca_dispatch + baseline/validation
src/orca/scope.ts        files scope parsing and matching shared by dispatch and verify
src/orca/verify.ts       orca_verify: baselines, checks, attribution, fingerprints
src/orca/report-only.ts  report-only order detection and the reviewed outcome
src/orca/diagnostics.ts  opt-in bounded redacted events + export
src/orca/doctor.ts       no-model health checks
src/orca/status.ts       read-only orca_status Code Mode tool
src/orca/fanout.ts       read-only orca_fanout Code Mode tool
src/orca/track.ts        subagent report correlation
src/orca/summary.ts      bounded per-root instructions.entry context
skill/SKILL.md           the doctrine
scripts/host-smoke.ts    real-host scenario smoke harness: isolation, budgets, replay
scripts/check-gui-bundle.ts  one-file/CSS/server-leak assertion for the built GUI
```
