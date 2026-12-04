# opencode-orca

Three-layer orchestration for OpenCode: a human-facing main session, one hidden mission
coordinator per mission, and native worker subagents.

Orca keeps worker noise out of the conversation you actually read. You talk to the main
session; it answers, plans, does one coherent piece itself, or delegates a mission. A mission
coordinator plans and dispatches workers and never talks to you. Workers report to the
coordinator. The main session is woken only by a human-only decision, a stalled or failed
notice, or the mission's final report.

## Contents

- [What Orca is](#what-orca-is)
- [How the flow works](#how-the-flow-works)
- [Install and update](#install-and-update)
- [How to use it](#how-to-use-it)
- [The tools](#the-tools)
- [Verification rules](#verification-rules)
- [Mission isolation](#mission-isolation)
- [Usage and cost](#usage-and-cost)
- [Diagnostics and doctor](#diagnostics-and-doctor)
- [Host smokes](#host-smokes)
- [Development](#development)
- [References and rationale](#references-and-rationale)
- [Known limitations and open issues](#known-limitations-and-open-issues)
- [Acknowledgments](#acknowledgments)

## What Orca is

There are three layers:

- **Main session — agent `orca`.** The visible primary agent you talk to. It answers and
  plans from the conversation and its reads, does one coherent piece itself, or delegates a
  mission. It cannot launch subagents or call `orca_dispatch`; it may call `orca_verify` only
  for a legacy run rooted at its own session.
- **Mission coordinator — hidden agent `orca-coordinator`.** Created by the plugin behind
  `orca_delegate`, one per mission. It has no human, no `question` tool, and no edit
  permission. It plans, splits work by independence, dispatches workers, verifies every run,
  sends fixes back to the same child, and escalates only genuinely human-owned questions.
- **Workers — `orca-builder`, `orca-general`, `orca-reviewer`, `orca-researcher`.** Native
  subagent children of the coordinator. Their only contact is their parent. Reviewer and
  researcher are read-only.

## How the flow works

### Layers and boundaries

```mermaid
flowchart LR
    Human["Human"]
    Main["Main session (orca)"]
    Coord["Mission coordinator (orca-coordinator)"]
    Workers["Workers: builder, general, reviewer, researcher"]
    Verify["orca_verify (coordinator's own loop)"]

    Human <-->|"plain chat"| Main
    Main -->|"orca_delegate, orca_answer, orca_resume"| Coord
    Coord -->|"orca_escalate: decision or final; plugin-sent stalled/failed notice"| Main
    Coord -->|"orca_dispatch, orca_fanout, resume the same child"| Workers
    Workers -->|"report (footer); stops here"| Coord
    Coord -->|"verify every run"| Verify
    Verify -->|"verdict"| Coord
```

The human talks only to the main session. The main session reaches the coordinator through
`orca_delegate`, `orca_answer`, and `orca_resume`. A worker report stops at the coordinator;
only a decision, a stalled or failed notice, or the final crosses into the human's chat. The
coordinator verifies its own runs in a loop through `orca_verify`.

### One mission

```mermaid
sequenceDiagram
    actor Human
    participant Main as Main session (orca)
    participant Coord as Mission coordinator
    participant Workers as Workers
    participant Review as Reviewer

    Human->>Main: Ask for work
    Main->>Coord: orca_delegate {goal, brief, acceptance?}
    Coord->>Coord: Plan, then split by independence
    Coord->>Workers: orca_dispatch wave
    Workers-->>Coord: report (footer) — stops here
    Coord->>Coord: orca_verify every run

    opt Fix needed
        Coord->>Workers: resume the SAME child with the fix
    end

    opt Independent review
        Coord->>Review: report-only order or orca_fanout
        Review-->>Coord: finding
    end

    alt Human-owned question
        Coord->>Main: orca_escalate {kind: decision}
        Main->>Human: restated question and numbered options
        Human->>Main: answer
        Main->>Coord: orca_answer {missionID, decisionID, answer}
        Coord->>Workers: resume the SAME child session
    end

    opt Stalled or failed while running
        Coord-->>Main: plugin-sent stalled or failed notice
        Note over Main,Human: this notice reaches the human's chat
    end

    Coord->>Coord: orca_verify again after the last change
    Coord->>Main: exactly one orca_escalate {kind: final}
    Main->>Human: outcome, summary, evidence
    Note over Main,Human: Only the decision, the stalled/failed notice, and the final reach the human's chat.
```

A mission starts with `orca_delegate` and one dispatch wave. Worker reports stop at the
coordinator. A decision travels out once and the answer resumes the same child; a stalled or
failed notice is a separate wake-up. The mission ends with exactly one final, which the main
session reports to the human.

### Routing in the main session

```mermaid
flowchart TD
    Ask["Request"] --> Answer{"Answer from conversation and reads?"}
    Answer -->|"yes"| A["Answer yourself"]
    Answer -->|"no"| Plan{"Plan only?"}
    Plan -->|"yes"| P["Plan yourself; do not delegate"]
    Plan -->|"no"| Clarity{"Ask unclear?"}
    Clarity -->|"yes"| Scope["Agree the scope once"]
    Scope --> Answer
    Clarity -->|"no"| Small{"One coherent piece finishable this turn without investigation? (concrete one-read test)"}
    Small -->|"yes"| Do["Do it yourself; run the check and report (not verified)"]
    Do -->|"grows"| Delegate["orca_delegate with a self-contained brief"]
    Small -->|"no"| Split{"Decomposes into independent checkable pieces, needs investigation, is long-running, needs independent review or verification, or would bury the chat in tool noise?"}
    Split -->|"yes"| Delegate
    Split -->|"no"| A
    FileCount["File count is not the criterion"] -.-> Small
```

Answer and plan-only work stay in the main session. One coherent piece that passes the
concrete one-read test is direct work; running its check and reporting it is not a
`verified` mission. Decomposable, investigative, long-running, or review-worthy work is a
mission. If the ask is unclear, agree the scope once. File count is not the criterion.

## Install and update

### From a checkout

Orca is installed from a local checkout, not from a registry version. Clone it and install
dependencies:

```bash
git clone https://github.com/wukrit/opencode-orca.git
cd opencode-orca
bun install
bun run build:gui
```

`dist/` is git-ignored. `bun run build:gui` produces `dist/gui-experimental.cjs`, which the
package exports as `./gui-experimental` for the desktop **Orca Run** panel.

### Configure

Point the OpenCode config's `plugins` entry at the checkout's absolute path. A local path
plugin has no registry version to pin:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-orca",
      "options": {
        "diagnostics": { "enabled": false }
      }
    }
  ]
}
```

A bare `"plugins": ["/absolute/path/to/opencode-orca"]` entry works when you need no options.
Then select agent `orca` in the picker, or set `default_agent: "orca"`.

Worker and coordinator models are currently set by the user under `agents.orca-*` in their
own OpenCode config. Plugin-level model options are tracked in
[issue #8](https://github.com/wukrit/opencode-orca/issues/8).

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `maxOrders` | `8` | Hard cap on orders per dispatch. A fan-out wave uses `min(16, maxOrders)`. |
| `defaultChecks` | none | Commands used when a write order declares no acceptance checks. |
| `defaultAgent` | `orca-general` | Agent used only when an order omits `agent`. |
| `reviewerAgent` | `orca-reviewer` | A custom id registers a read-only alias when new; it does not route reviews. |
| `fanoutWaitMs` | `0` | Default `orca_fanout` collect wait; clamped to `120000`. |
| `missionIsolation` | `shared` | Default isolation for `orca_delegate`; set `worktree` to change it. |
| `coordinatorParent` | `false` | Experimental: coordinator as a native child of main. Incompatible with worktree isolation. |
| `diagnostics.enabled` | `false` | Diagnostics are off unless this is exactly `true`. |
| `diagnostics.level` | `info` | Minimum retained level: `debug`, `info`, `warn`, or `error`. |
| `diagnostics.console` | `false` | Mirror each accepted event as one `[orca-diag]` JSON line. |
| `diagnostics.maxEvents` | `1000` | Ring size; values above the hard cap of `5000` clamp. |

See [Known limitations](#known-limitations-and-open-issues) for the declared-but-unimplemented
`mobilePrefixEntry` and `command` options.

### Update

```bash
git -C /absolute/path/to/opencode-orca pull --ff-only
(cd /absolute/path/to/opencode-orca && bun install)
(cd /absolute/path/to/opencode-orca && bun run build:gui)
```

Restart the OpenCode server or desktop that loaded the plugin. The `package` value is a
filesystem path, not a git ref, so each computer needs its own checkout at the path you name.
Do not point `package` at a git URL or a version number.

## How to use it

### Route each request

Decide by decomposability and the need for independent review, not by file count:

- **Answer** from the conversation and reads, or **plan only** yourself. Neither delegates.
- **Do it yourself** for one coherent piece finishable this turn without investigation: a
  concrete one-read test. "At most three files" is only a size guard, not the criterion. Run
  the check and report what ran; it is not `verified` in the `orca_verify` sense.
- **Delegate** when the work decomposes into independent, checkable pieces, needs
  investigation, is long-running, needs independent review or verification, or would bury
  the chat in tool noise.
- If the ask is unclear, agree the scope once. If direct work grows, stop and delegate the
  remainder with what you learned.

### Delegating

Call `orca_delegate({ goal, brief, acceptance?, isolation? })`. One mission per independent
objective; several missions may run in parallel. The brief is self-contained:

- objective and user-visible outcome;
- constraints and decisions already made;
- interfaces, files, or facts the workers cannot discover cheaply;
- acceptance: what proves the work;
- the authority actually granted: commit, push, delete, install, or external send. If none
  was granted, say so and do not infer it.

Orca composes `goal`, `files`, and `acceptance` into a dispatched child's prompt, and
`goal`, `brief`, and `acceptance` into the coordinator's first prompt; do not repeat those
fields in `prompt` or `brief`.

### Decisions and finals

A worker returns `needs-decision` for a material scope, acceptance, behavior, data, or
authority question. The coordinator decides in-scope questions itself and resumes the same
child with `subagent({ agent, description, prompt, sessionID: childSessionID })`, using the
`agent` and `childSessionID` from the dispatch output, so no duplicate is spawned. Only a
preference, scope or priority tradeoff, credential, budget, or authorization question is
escalated, with at most five options.

The main session restates an escalation in plain chat as a numbered question with a
recommendation, without the `[orca]` envelope or ids. When the human answers, it passes that
chosen option's full text to `orca_answer` once. Delivery is at-least-once, so a crash may
repeat a message; the coordinator still sends its final only once. The mission ends with one
`orca_escalate({ kind: "final", outcome, summary, evidence? })`; the main session reports the
outcome and summary without ids.

### Stalled and failed missions

If the coordinator goes idle with no own background work, no open decision, and no final,
the plugin nudges it once. A second quiet idle marks the mission stalled and sends one
notice. A failed coordinator execution sends a failed notice instead. On either notice the
main session tells the human; `orca_resume({ missionID, note })` works on a stalled **or**
running mission, but a done or failed mission cannot be resumed.

At startup the same check looks at the ledger first. If the coordinator is idle and any
worker report is still `returned` with no recorded verification or collection after it
returned, the one nudge names each such report (run, order, agent and child session, bounded
to eight) and tells the coordinator to continue from the ledger. A fan-out report counts as
handled once it was collected or already named in a prompt, so the host's background-result
message can be acted on without a second announcement. That is still one nudge: the next
quiet idle stalls the mission exactly as above. A collect that timed out is not complete:
late children report as normal worker reports, so collect the same fan-out run again.

### Status

Only when the human asks, the main session reads Code Mode:

```js
const status = await tools.orca.status({})
```

No input, no invented namespace or filter. The read is bounded and strictly read-only; it
never starts, resumes, or steers a worker. See [Usage and cost](#usage-and-cost) for its
bounds and cost labels.

### The Orca Run panel

The desktop **Orca Run** panel opens from the session panel's **+** menu. Its mission list has
an **All** entry at the top, selected by default; **All** opens the session-wide view and any
mission row opens the single-mission view below.

**All missions** is one continuous main rail ordered strictly by mission start time (ties by
id), oldest at the top and newest at the bottom; the global `now` marker stays at the end of
the rail. Each mission is a segment with its own coordinator rail branching off at delegation
and rejoining at its final. An active segment keeps a live `now` tick inside its own segment.
Missions running at the same time use separate coordinator lanes: three visible lanes, and any
extra missions share the third visible lane with a `+N` count in the legend and segment.
Decisions and stalled/failed notices are the accented arrows back to the main rail. The main
rail itself shows missions and what reached the human's chat (decisions, notices and finals),
not ordinary chat messages: the panel has no chat-message data. An expanded segment additionally
shows its dispatches, returns, verifies and worker bars.

A finished mission is collapsed to one goal line plus a wrapping meta line with its state and
outcome, worker count, duration and cost (with the existing estimated / list-price wording; an
unknown total reads just `cost unknown`). Click, Enter or Space expands its waves, worker bars,
verifies and decisions in place; the choice is remembered per mission for the panel lifetime
and cleared only when the session id changes, not on a daemon re-sync. Running, needs-decision
and stalled missions are always expanded. A mission that was expanded only because it was
active gets exactly one trailing detail read when it finishes, so the collapsed segment can use
its final facts; it then stays collapsed unless the human had expanded it. Expanding or
collapsing keeps that segment head at the same viewport offset.

The view follows the `now` end only while the reader is at or near the bottom; scrolling up
keeps the position and exposes a keyboard-reachable **Jump to now** button, which focuses the
timeline region after jumping. Returning from a mission to All opens at the now end.

Collapsed segments are drawn from `missionList` summaries plus facts the client already holds
from a cached detail (for example a mission that just finished, or one expanded and collapsed
again). The bounded server read model also caches `workerCount`, `reviewed` and `total` under
the mission revision once a detail has been read. For a never-opened historical mission the
segment says `workers unknown` or `cost unknown`; a later record revision can drop the cached
facts. Cached facts are dropped on `missionChanged` before it is emitted; `changed`
invalidation follows the host's best-effort coordinator lookup, so it can lag that event. The
All summary and expanded segments show the same truncation/partial hints as the single view,
and the aggregate cost keeps the `partial` marker when any total is partial. It never reads a
detail for an unexpanded finished mission, and expanded details are fetched through the
bounded cache.

In the single-mission view the panel shows one mission as a vertical timeline across three
rails: main, coordinator, and workers. Lane headers name each role and its stored model; the
worker lane reads `mixed` or `<model>, some unknown` when orders disagree or lack a model,
and `unknown` when nothing was reported. Worker bars run from dispatch to return, sit side by
side in up to three columns, and collapse further concurrent workers into one `+N` column.
The event list marks the rows that wake the main session: a decision, a stalled or failed
notice, or the final. Waits read `waiting` or `waiting on workers` with their duration.

Reviewed runs and reviewed report-only orders show `Reviewed`; a returned report not yet
reviewed shows `Report`; an unverified review shows `Unverified`. Fan-out runs are labelled
read-only. A worktree mission shows its branch and a truncated path, plus, while the mission
is unfinished, commits ahead and an uncommitted marker when a bounded git read succeeds. The
coordinator's cost appears with its label, and the total says whether it includes the
coordinator.

Worker bars and the collapsible worker details rows open that order's child session when one
exists; the coordinator header and rail open the coordinator session. A mission list above
the timeline is pinned once shown, switching sessions clears it, and a live `now` marker
follows a running mission. Cached reads stay separate from fresh input, cost is marked
`estimated` or `unknown`, and a hint line reports hidden older data.

Recorded by hand: the panel was exercised once in a local headless harness with stubbed host
UI. The checked-in GUI tests cover formatting, the timeline model, the controller, the
contract, the real sparse summary fixture and a source guard against the missing-timeline
assertion, not DOM rendering. `bun run check:gui-panel` mounts the actual `RunPanel` in
headless Chromium with only `usePlugin`/`usePanel` stubbed, keeps it mounted through several
list refreshes with the live 18-done/1-failed shape, and asserts a non-zero panel and timeline
region with a visible segment at 260/320/640 x 480/800/1300. It also covers a running mission
whose detail resolves after first paint at all three widths, user expansion, a cached detail
loaded in the single-mission view then expanded in All, collapse and re-expand, and a
deliberate recoverable render error whose fallback is checked before Retry remounts a
non-blank panel. It needs Chromium (set `ORCA_CHROMIUM` or install the usual Linux binary) and
is part of `bun run check`. Without a browser it prints `skipped` and exits 0 locally, but
exits non-zero when `CI` or `ORCA_REQUIRE_BROWSER=1` is set, so CI cannot pass without it.
Real desktop and mobile
sign-off is not recorded. Runs rooted at the main session (including pre-coordinator runs)
are not shown.

## The tools

Eight tools, split by authority:

| Tool | Authority | Input |
| --- | --- | --- |
| `orca_delegate` | main only | `{ goal, brief, acceptance?, isolation? }` |
| `orca_answer` | main only | `{ missionID, decisionID, answer }` |
| `orca_resume` | main only | `{ missionID, note }` |
| `orca_dispatch` | coordinator | `{ orders: [{ id?, goal, prompt, files?, acceptance?, agent?, model? }] }` |
| `orca_verify` | coordinator; main only for a legacy run rooted at its own session | `{ runID? }` |
| `orca_escalate` | coordinator | decision: `{ kind: "decision", question, options, recommendation? }`; final: `{ kind: "final", outcome, summary, evidence? }` |
| `orca_status` | main or bound coordinator, Code Mode | `tools.orca.status({})`, no input |
| `orca_fanout` | coordinator only, Code Mode | `{ orders: [{ id?, goal, agent, prompt }] }` or `{ collect: runID, waitMs? }` |

`orca_delegate` returns immediately with `{ missionID, coordinatorSessionID, isolation,
worktree? }`. An omitted `runID` resolves to the session's active (most recently created)
run; pass the run id from `orca_dispatch` whenever more than one run exists. A report-only
`orca_dispatch` order has no `files` and uses a plugin-trusted read-only agent; it is
`reviewed`, never `verified`. `orca_fanout` starts a bounded read-only wave and returns
child ids immediately;
`collect` reads the tracked reports, optionally waiting up to 120 s (default 0). It accepts
only `id`, `goal`, `agent`, and `prompt`, uses a plugin-trusted read-only agent, and has no
`files`, `acceptance`, or `model` override. Fan-out runs are neutral for a final. A collect
that times out is not complete: it says so in its result, and late children report as normal
worker reports that must be collected again.

### Agent roster

| Agent | Role | Contract |
| --- | --- | --- |
| `orca` | main session | May read, shell, ask the human, load the skill, and edit work files; cannot spawn subagents or dispatch. |
| `orca-coordinator` | one mission | Plans, dispatches, verifies, resumes children; no work-file edits, no human question, no non-roster agent except configured custom grants. Shell is allowed by permission for read-only checks. |
| `orca-builder` | worker | One or two files and their checks. |
| `orca-general` | worker | Multi-step work across three or more files; commits only when authorized. |
| `orca-reviewer` | read-only worker | Read, search, and fetch only; reports needed changes. |
| `orca-researcher` | read-only worker | Read, search, and fetch only; reports findings. |

A custom `defaultAgent` or `reviewerAgent` id is registered only when that id does not
already exist. A writable `defaultAgent` claim wins over a `reviewerAgent` claim for the same
id, so an empty-file order on a pre-existing writable agent fails closed. Read-only workers
have no shell, write, edit, execute, or subagent capability.

## Verification rules

`orca_verify` checks a run against its baseline, attribution, and acceptance checks. Every
order and the run as a whole get one of four outcomes:

- **`verified`** — a write order with files, every write order's changed paths inside its
  declared files, all its acceptance checks passing, nothing unattributed, and every
  report-only order reviewed. A run also needs at least one file-scoped verified order.
- **`reviewed`** — a report-only order returned a well-formed `done` report. It runs no
  acceptance checks and is never proof. A run made only of reviewed report-only orders is
  `reviewed`, never `verified`, and is neutral for a final.
- **`unverified`** — missing evidence: a write order with no acceptance checks (and no
  `defaultChecks`), ambiguous attribution, a running or queued order, a change outside every
  scope, or a malformed report-only report.
- **`failed`** — a check failed or a child failed. A failed order, including a report-only
  order, makes the run `failed`.

Checks run serially, each with a 120 s timeout. An incomplete check is missing evidence, not
a failure. Report-only dispatch orders skip acceptance checks; fan-out runs are reported
unverified and run none.

### Scope patterns

A `files` entry is project-relative with forward slashes:

- exact file: `src/a.ts`;
- directory prefix: `src` or `src/`;
- simple glob: `src/**`, `src/*.ts`, `src/**/*.ts`, `*.ts`.

`*` stays inside one path segment; `**` is a whole segment and matches zero or more
segments. A supported scope may begin with a literal segment or a simple glob such as `*.ts`,
but bare `*`, bare `**`, and a leading `**/` are rejected, along with braces, `?`, `[]`, `!`,
absolute paths, drive-letter paths, home-relative `~` paths, and `..`. Dispatch overlap
validation and verify attribution share the matcher in `src/orca/scope.ts`. Overlap is
conservative for globs and folds ASCII case and Unicode normalization; attribution stays
exact. Unsupported stored scopes make verification fail closed.

### The final gate

A `verified` final is proof, not a claim. Before it is delivered, the plugin requires:

- at least one and at most 20 proof runs;
- no blocking run;
- at least one write order, every proof write order `verified`, and every report-only order
  reviewed;
- every proof run's write order fingerprint equal to the current mission tree;
- for a worktree mission, the recorded branch, `baseHead` as an ancestor of HEAD, and every
  committed path inside a verified write order's scope;
- every non-fan-out review-only run current: its fingerprint matches the present tree, and
  any unattributed path it recorded lies inside a proof run's write scope.

Fan-out runs are neutral: they neither count toward nor block a final. A commit after
verification changes the tree and invalidates the old fingerprints. The coordinator protocol
is therefore verify → commit → `orca_verify` again → final, and it re-runs `orca_verify` on
every run, including review-only runs, after the last change. The final gate compares stored
fingerprints; it does not run the checks itself.

### Durable acceptance checks

Acceptance checks must stay true after later steps. Do not write point-in-time conditions
such as `HEAD~1 is X` or "the config still points at the old path": the pre-final
`orca_verify` pass re-runs every run's checks. Prefer checks that describe the finished
state.

### Write waves and fan-out

A dispatch call creates one run and one parallel wave. Sequential or shared-context work
goes to one `orca-general` worker, even when it covers several files. Split only pieces
that share no context and have disjoint write scopes. The doctrine asks for at most four
write orders per wave; `maxOrders` is the enforced cap and is never raised or bypassed.
Independent read-only research or review may fan out wider, up to `min(16, maxOrders)`.

## Mission isolation

`shared` is the default: the mission runs in the checkout that called `orca_delegate`. The
`missionIsolation` option can make `worktree` the default. With `worktree`, the plugin asks
the host for a linked worktree, validates that it is a separate linked checkout of the same
repository (not the base, not nested with it, not a repository root), then creates branch
`orca/<short mission id>` from the main session's current `HEAD` there. Git runs with
repository-locating `GIT_*` variables removed. A branch collision or a failed validation
fails closed; there is no fallback to `shared`. The base checkout is never modified, and
uncommitted base changes are not included. The mission records `{ directory, branch,
baseDirectory, baseBranch?, baseHead }`.

The final message carries `Worktree: '<directory>' (branch '<branch>').`, commits ahead of
base, uncommitted work, and, when a base directory was recorded, a `Landing (not done by
Orca):` line with:

```bash
git -C '<baseDirectory>' merge --ff-only '<branch>'
```

To land and clean up, review the branch from the base checkout, fast-forward, remove the
worktree, and delete the branch:

```bash
git -C <baseDirectory> log --oneline <baseHead>..orca/<short id>
git -C <baseDirectory> merge --ff-only orca/<short id>
git -C <baseDirectory> worktree remove <worktreeDirectory>
git -C <baseDirectory> branch -d orca/<short id>
```

Orca never merges, lands, removes the worktree, or deletes the branch. A non-fast-forward
merge is refused and left for the human to resolve. Worktree isolation is unit-tested; the
`worktree-mission` host-smoke scenario is built but has not been run on a real host. Making
worktree isolation the default is [issue #10](https://github.com/wukrit/opencode-orca/issues/10).

## Usage and cost

Orca records usage per order as the host's five-part breakdown: `input` (excluding cached
input), `output`, `reasoning`, `cacheRead`, and `cacheWrite`, plus the host-reported USD
`cost`. A legacy total-only record has no breakdown, so its usage is unknown; unknown is
never shown as `0`, and stored values never regress when a later report is lower.

Cost follows the host where it can. A non-zero host cost wins; an all-zero breakdown with a
host `0` is a real zero. When the host reports `0` or nothing for spent tokens and a complete
five-part breakdown exists, Orca estimates from the rates the host already exposes through
`model.list` and labels the result `estimated`. A total-only record has no breakdown to
price, so cost stays unknown with a reason. A label of `estimated (list price)` means the
model had no price under its own
provider and Orca borrowed the catalog list price for the same model under another provider;
that is a list price, not what a subscription user actually pays. If a needed rate is
missing, cost stays unknown with a reason. Reasoning tokens use the output rate, and context
tiers use the model's base rate.

`orca_status` exposes `usage`, `cost`, `costSource` (`host`, `estimated`, or `null`), and
`costBasis` (`list-price` when borrowed). Runs, missions, and the summary keep known and
unknown counts, so a partial total is marked. A mission's `cost` is workers only;
`totalCost.includesCoordinator` says whether the coordinator is in the total. The final line
prints the same labels, and an unreadable coordinator session may print just
`Coordinator: unknown`.

Status reads are bounded. One active mission may return up to 60 run bodies; ordinary roots
get at most 20; the whole read shares a budget of 60 run bodies, 20 missions, and 2,500 ms.
Coordinator usage is read separately, one second per read, four at a time, inside the same
deadline. The `omitted` block names unread missions, runs, legacy runs, cap hits, and a
reason (`deadline`, `budget`, `cap`, `unreadable`, `missions`, or `none`). A root that was
never read reports `null` counts, never a fabricated zero, and `summary.partial` is true
whenever anything was omitted. Constants live in `src/orca/status.ts` and
`src/orca/ledger.ts`; pricing is in `src/orca/pricing.ts`, and the final line in
`src/orca/final-usage.ts`.

## Diagnostics and doctor

### Diagnostics

Diagnostics are opt-in and in memory. Unless `diagnostics.enabled` is exactly `true`, every
call is a no-op. Retention is a ring of 1000 events by default (`maxEvents`, hard cap 5000);
the oldest is evicted and counted in `dropped`. Nothing is persisted or uploaded. The event
envelope is closed and versioned (`v: 1`), accepts only a small allowlist of counts, enums,
and booleans, and has no field for prompts, messages, code, command output, file contents,
paths, URLs, environment values, or raw errors. Session ids are replaced with the first 12
hex characters of their SHA-256 hash. The `orca` RPC exposes `diagnosticsExport` with
`runID`, `since`, `minLevel`, `limit` (default and maximum 1000), and `order`; disabled
diagnostics export an empty `enabled: false` result.

### Doctor

`doctor` is a bounded, no-model health probe: `{ ok, checks }`, one row per check, each in
its own guard with a 2 s timeout. There are seven checks: `storage`, `storage_scan`,
`agents`, `tools`, `skill`, `vcs`, and `worktree`. Failures use closed token codes such as
`agent_missing`, `tool_codemode_enabled`, `vcs_evidence_unavailable`, or `timeout`, never
paths, prompts, or raw errors.

### RPC

The `orca` RPC exposes `state`, `missions`, `missionList`, `missionDetail`,
`diagnosticsExport`, and `doctor`, plus `changed` and `missionChanged` events. `state`
returns open/active runs plus only the newest 10 settled runs for a root; it is not the
full history. `missions` returns the full bounded mission timeline for one main session
(kept for older bundles). `missionList` returns bounded newest-first summaries for the
panel refresh: no runs, orders, ledger usage, session models or git state. An optional
`total`, `workerCount`, and `reviewed` flag are only attached from a detail read cached under
the same mission-record `revision`; `workerCount` is omitted if any run or order list was
truncated, and the server drops the cached facts whenever it emits a change event.
`missionDetail` returns that one mission's full timeline and re-checks ownership, so an
unknown or foreign mission yields `{}`. `changed` carries `rootSessionID`, `runID`, and
`revision`; `missionChanged` carries `mainSessionID` and `missionID`.

## Host smokes

`scripts/host-smoke.ts` drives the installed `opencode` CLI over raw loopback HTTP. It
creates a disposable git repo under `$ORCA_SMOKE_ROOT` (else `$TMPDIR/opencode`), isolates
all four XDG roots inside the scratch directory, starts `opencode serve` on `127.0.0.1` with
an ephemeral port, and stops it in a `finally`. The preflight rejects a scratch root equal
to, inside, or symlinked into a real OpenCode directory. For provider-backed scenarios, the
harness reads the active `opencode` integration rows for `opencode-go` read-only, imports
them into the scratch database, and removes the temporary credential file in a `finally`.
On success the provider-backed scratch database is deleted; on failure it is scrubbed and
retained with a `failure.json`. `doctor` imports no credentials, so its scratch database is
left in place.

Each scenario has a hard budget of harness prompts sent to the main session. Coordinator and
worker provider calls are spent beyond that budget.

| Scenario | Prompts | What it proves |
| --- | --- | --- |
| `doctor` | 0 | Isolated server boots; `doctor` reports 7/7; diagnostics export has setup events and redacts paths and the password. |
| `mission` | 1 | Main delegates once; coordinator dispatches two independent builders; both complete and verify; exactly one verified final reaches main. |
| `decision` | 2 | One decision reaches main once; prompt 2 answers it; a second builder runs; both runs verify; main gets exactly decision + final. |
| `stalled-resume` | 2 | A no-op mission is nudged once and stalls; prompt 2 resumes it; one builder writes the exact line, verifies, and sends one final. |
| `failed` | 1 | Coordinator interrupted mid-execution; main gets exactly one failed notice and no decision or final. |
| `restart` | 2 | An open decision survives a server stop and start on the same scratch data without redelivery; prompt 2 answers it once for one final. |
| `canonical` | 1 | One read-only `orca-researcher` order with no files or acceptance; its report is `reviewed`, the run is `reviewed` with no unattributed changes, and the coordinator sends the `unverified` final the gate permits for a review-only mission. The revised scenario passed on 2026-12-03 on the canonical provider model against the working tree, on its first attempt. |
| `worktree` | 1 | A builder writes in a linked worktree; an external edit makes the verdict stale without changing revision; restart preserves the stale view. |
| `worktree-mission` | 1 | Two missions in one main session each use worktree isolation, commit on their own branch, verify again, and send one verified final with a land command. Built but not yet run on a real host. |

```bash
bun run smoke:host -- --scenario doctor
bun run smoke:host -- --scenario mission
bun run smoke:host -- --scenario decision
bun run smoke:host -- --scenario stalled-resume
bun run smoke:host -- --scenario failed
bun run smoke:host -- --scenario restart
bun run smoke:host -- --scenario canonical
bun run smoke:host -- --scenario worktree
bun run smoke:host -- --scenario worktree-mission
```

`--plugin-dir <dir>` (or `ORCA_SMOKE_PLUGIN_DIR`) loads a frozen plugin checkout instead of
this source worktree. `decision` writes `decision-observation.json`; `stalled-resume`,
`failed`, and `restart` write `mission-observation.json`. `--replay <file>` accepts either
and re-runs the classification offline with no server, credentials, or provider call.
`canonical` writes only `result.json`, so `--replay` cannot re-check it.

### Recorded results

Results recorded on 2026-12-03 on provider model `opencode-go/deepseek-v4.1-flash`:

- `doctor` passed 7/7 with zero pre-existing sessions.
- `mission` and `decision` passed on the then-current tree.
- `stalled-resume`, `failed`, `restart`, and `worktree` passed against a frozen snapshot of
  commit `bc9fd15`; `restart` passed on its one retry after a harness fix.
- The revised `canonical` scenario passed on 2026-12-03 on provider model
  `opencode-go/deepseek-v4.1-flash`, against the working tree that introduced its report-only
  assertions. It passed on its first attempt; no retry was used.

`worktree-mission` is absent because it has never been run on a real host. These results were
recorded by hand; no result artifacts are checked in, and no result record names a commit
later than `bc9fd15`. The revised `canonical` pass names no commit because it ran against an
uncommitted working tree. Some assertions were tightened after the earlier runs, so
`restart`, `failed`, and `worktree` have unit coverage for the newest checks but were not
re-run. The scenarios are opt-in and are not part of `bun run check`.

## Development

Run the local gate before committing:

```bash
bun run check
```

`check` is typecheck (`tsc --noEmit`), `bun test`, the GUI bundle build,
`check:gui-bundle`, which asserts one non-empty CommonJS file with the panel CSS inlined and
no server modules leaked, and `check:gui-panel`, which mounts the real panel in headless
Chromium (set `ORCA_CHROMIUM` if it is not in the usual Linux locations). The CI workflow at
`.github/workflows/ci.yml` runs the same command on Bun 1.4.4 with the runner's Chrome.

Layout:

```
src/index.ts                  server plugin: registration, RPC, tracking
src/rpc.ts                    state / missions / missionList / missionDetail / diagnosticsExport / doctor + events
src/gui.tsx                   desktop GUI entry: Orca Run panel + menu item
src/gui/contract.ts           GUI-side mission timeline contract
src/gui/controller.ts         fetch, follow, coalesce, stale-drop, expanded-set fetch policy
src/gui/all-model.ts          All-missions ordering, collision lanes, collapse/follow helpers
src/gui/timeline-model.ts     scale, rails, worker bars, waits, mission selection
src/gui/format.ts             token, duration, model, and cost formatting
src/gui/panel.tsx             All-missions and three-rail single-mission rendering, mission list
src/gui/panel.css             panel styles, inlined into the GUI bundle
src/orca/agents.ts            main agent, hidden coordinator, roster, skill registration
src/orca/authority.ts         which role may call which Orca tool
src/orca/context.ts           host context and registration contracts
src/orca/mission.ts           re-export facade only; implementation in mission/*.ts
src/orca/mission/             delivery, lifecycle, store-mutations, store, tools, types, util, worktree
src/orca/ledger.ts            durable StorageLedger and status/panel bounds
src/orca/dispatch.ts          orca_dispatch, validation, baseline, child spawn
src/orca/scope.ts             files scope parsing and matching
src/orca/verify.ts            baselines, checks, attribution, fingerprints
src/orca/report-only.ts       report-only detection and reviewed standing
src/orca/fanout.ts            read-only orca_fanout Code Mode tool
src/orca/status.ts            read-only orca_status Code Mode tool
src/orca/pricing.ts           local cost estimates from the host catalog
src/orca/usage.ts             host session usage normalization
src/orca/final-usage.ts       worker and coordinator usage line
src/orca/diagnostics.ts       opt-in bounded redacted events + export
src/orca/doctor.ts            no-model health checks
src/orca/timeline.ts          bounded missions read model and projections
src/orca/track.ts             subagent report correlation
src/orca/summary.ts           bounded per-root instructions.entry context
skill/SKILL.md                the doctrine
scripts/host-smoke.ts         real-host scenario harness: isolation, budgets, replay
scripts/check-gui-bundle.ts   one-file/CSS/server-leak assertion
```

## References and rationale

Orca is a design choice, not a measured result. The sources below support parts of the
design; none measures this exact three-layer system.

### Why three layers

**Choice:** keep worker completions out of the human's chat; the main session is a thin
layer, and a human-owned question is asked once instead of being buried in progress noise.

**Intent:** an orchestrator that manages many workers shares one inbox between two very
different kinds of traffic: worker completions, which arrive constantly, and questions for
the human, which are rare and matter. When both land in the human's chat, the question gets
interrupted by the next completion, repeated, or dropped, and the human has to read progress
noise to find what needs them. Moving questions into a separate tool fixes the queue but
means leaving the conversation to answer them.

Orca instead separates the roles. The coordinator absorbs everything that does not need a
person: worker reports, verification, fix rounds, reminders. The main session stays a thin
layer the human can keep talking to, and receives only what a person must see: a decision,
asked once and answered in the same chat; a stalled or failed notice; and the final report.
As the number of workers grows, unsolicited messages in the human's chat should track the
number of human decisions, not the number of workers.

**Evidence kind:** a workflow design with no published measurement. On an isolated real
host, Orca's own smokes observed zero worker-completion deliveries to the main session (see
[Host smokes](#host-smokes)). The mechanism also matches product documentation: LangChain's
subagents pattern says subagents work in clean contexts and return results to the main
agent, not the user, and OpenAI's handoffs docs note that a handoff passes the whole
conversation history unless filtered — the contrast case that motivates subagent-as-tool
isolation.

**Credit:** the three-layer inbox comes from a workflow shared by
[@ryanvogel](https://x.com/ryanvogel/status/2128290510133444669)
([rationale](https://x.com/ryanvogel/status/2128307153882476663),
[video](https://x.com/ryanvogel/status/2128309830775374302)).

### Why a verifying hub

**Choice:** a coordinator owns dispatch, verification, and fixes; workers report to it.

**Why and sources:** Google's controlled study reports that architectures without
centralized verification propagate errors more than centralized ones: independent systems
amplified trace-level errors 17.2× versus 4.4× for centralized coordination, while
task-level amplification was only about 1.1–1.3× ("Towards a science of scaling agent
systems", [paper](https://arxiv.org/abs/2512.08296v3),
[blog](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/)).
The paper spans 260 configurations, six benchmarks, five architectures, and three model
families. Anthropic's engineering write-up also describes a lead agent that synthesizes
subagent findings, with subagents storing work externally and passing lightweight references
back ([post](https://www.anthropic.com/engineering/multi-agent-research-system)). That post
also reports agents using about 4× the tokens of chat and multi-agent systems about 15×, and
token usage explaining 80% of the variance on BrowseComp.

**Evidence kind:** controlled benchmark study plus a vendor engineering write-up of an
internal research system. The Anthropic post is not a coding study: it reports that most
coding tasks have fewer truly parallelizable pieces than research, and that domains needing
shared context or many dependencies are a poor fit.

### Why split by independence with a small wave size

**Choice:** split only pieces with no shared context and disjoint write scopes; sequential
or shared-context work goes to one general worker; a wave is small (doctrine: at most four
write orders; `maxOrders` is the enforced cap).

**Why and sources:** the Google study finds performance ranges from +80.8% on decomposable
financial reasoning to −70.0% on sequential planning, and all multi-agent variants were
−39% to −70% on PlanCraft under a fixed budget; it also reports that "per-agent reasoning
capacity becomes prohibitively thin beyond 3–4 agents". MASS uses one backbone per
configuration across QA, reasoning, and coding benchmarks; it finds that prompts are a
critical design lever alongside topology, and that influential topologies are only a small
fraction of the search space ([paper](https://arxiv.org/abs/2502.02533)). This doctrine is
Orca's own adaptation, recorded in closed
[issue #9](https://github.com/wukrit/opencode-orca/issues/9).

**Evidence kind:** controlled benchmark study and an ICLR 2026 paper; neither tests a
four-order wave, and Orca's wave size is a design choice, not a measured optimum.

### Why cheaper workers with a reviewer

**Choice:** use a smaller/cheaper model for mechanical worker pieces and keep an independent
reviewer, rather than assuming cheap workers are free.

**Why and sources:** Foreman, the design precedent, routes mechanical pieces to a cheaper
model and lower effort and treats "done" as a claim, not proof
([repository](https://github.com/ilkemerol/foreman)). The Google paper cautions the other
way: its main sweep used the same model in every role, and a 13-configuration heterogeneous
side experiment on BrowseComp-Plus found centralized mixed-model teams 12.6 percentage
points below strong homogeneous teams. Anthropic's Research system used Opus 4 as lead and
Sonnet 4 as subagents and reports +90.2% over single-agent Opus 4 on an internal research
eval, but the post does not report a cost-matched comparison, and the eval is research, not
coding.

**Evidence kind:** open-source design precedent with no measurement; controlled benchmark
evidence against assuming heterogeneous teams are free; one vendor internal eval. These
point in different directions, which is why Orca exposes model choice instead of hardcoding
a cheap-worker policy ([issue #12](https://github.com/wukrit/opencode-orca/issues/12),
[issue #13](https://github.com/wukrit/opencode-orca/issues/13)).

### Why worktree isolation exists

**Choice:** an opt-in linked worktree per mission, with the base checkout untouched.

**Why and sources:** Anthropic's observational multiagent study reports collisions when
agents share a repository: "18 out of 30 agents" created the same branch name, and the
fraction of merged pull requests varied with swarm size as agents shared a repository
([post](https://www.anthropic.com/research/multiagent-systems)). Foreman likewise runs
pieces that touch the same file in their own git worktree. Orca's worktree support gives a
parallel writer its own checkout and a branch to land explicitly.

**Evidence kind:** observational experiments and an open-source design precedent. No source
measures Orca's worktree flow, and Orca never lands or deletes the branch.

### Evidence limits

Most of the evidence comes from short benchmark tasks with one model in every role, not long
repository work with a strong planner and cheaper workers. The one repository-coding
benchmark (SWE-bench Verified, a 20-instance subset) showed no multi-agent gain: every
variant was slightly below the single agent (−2.1% to −14.9%), and the overall mean across
the paper's six benchmarks was −0.3% (95% CI −58.7% to +77.2%). No source measures this
three-layer
design, a four-order wave size, or git worktrees. The blog reports an earlier
180-configuration snapshot (+80.9% on the finance task); its numbers are not mixed with the
paper's 260-configuration results.

Our own observations are anecdotal from one day of use and unmeasured: the coordinator's
estimated list-price cost exceeded its workers' combined cost, and reviews found real
defects. Treat them as prompts for measurement, not results. Related open experiments:
[#11](https://github.com/wukrit/opencode-orca/issues/11) executed check output for reviewers,
[#12](https://github.com/wukrit/opencode-orca/issues/12) a cheaper coordinator with stronger
workers, [#13](https://github.com/wukrit/opencode-orca/issues/13) a reviewer on a different
model family, and [#14](https://github.com/wukrit/opencode-orca/issues/14) an effort budget
and stop condition per order.

## Known limitations and open issues

- [#1](https://github.com/wukrit/opencode-orca/issues/1) Activation should not be performed
  by the coordinator it reloads.
- [#2](https://github.com/wukrit/opencode-orca/issues/2) A project-level standing brief.
- [#3](https://github.com/wukrit/opencode-orca/issues/3) Granted authority as a mission field.
- [#4](https://github.com/wukrit/opencode-orca/issues/4) What a coordinator may do about a
  stuck worker process.
- [#5](https://github.com/wukrit/opencode-orca/issues/5) Workers leave scratch files they
  cannot delete.
- [#6](https://github.com/wukrit/opencode-orca/issues/6) Tell the human when a mission runs
  unusually long.
- [#7](https://github.com/wukrit/opencode-orca/issues/7) Show the coordinator in the native
  subagent view.
- [#8](https://github.com/wukrit/opencode-orca/issues/8) Configure worker and coordinator
  models through plugin options.
- [#10](https://github.com/wukrit/opencode-orca/issues/10) Make worktree isolation the
  default.
- [#11](https://github.com/wukrit/opencode-orca/issues/11) Give reviewers executed check
  output.
- [#12](https://github.com/wukrit/opencode-orca/issues/12) Experiment: cheaper coordinator
  with stronger workers.
- [#13](https://github.com/wukrit/opencode-orca/issues/13) Experiment: reviewer on a
  different model family.
- [#14](https://github.com/wukrit/opencode-orca/issues/14) Effort budget and stop condition
  per order.

[#9](https://github.com/wukrit/opencode-orca/issues/9), the split-by-independence doctrine,
is closed and cited in [References and rationale](#references-and-rationale).

Other limits:

- `mobilePrefixEntry` and `command` are declared in `src/orca/types.ts` but unimplemented.
- Shell for the main session and coordinator is allowed by permission. "Read-only" is a
  doctrine rule, not a sandbox.
- Manual desktop and mobile sign-off is not recorded. The panel's one headless exercise was
  recorded by hand; no harness or result artifact is checked in, and the checked-in GUI
  tests do not cover rendering.
- The revised `canonical` host-smoke scenario passed on 2026-12-03 on the canonical provider
  model against the working tree, with no retry. The result is recorded by hand; no result
  artifact is checked in.
- Ignored-file mutations are outside VCS fingerprint coverage.
- Diagnostics are in-memory per plugin context; export before a server restart.
- Final reports are point-in-time snapshots; the RPC shows when a verdict has gone stale.

## License

MIT. See [LICENSE](LICENSE).

## Acknowledgments

The orchestration doctrine was originally inspired by
[Foreman for Claude Code](https://github.com/ilkemerol/foreman), an MIT-licensed plugin
(repository history supports this: an earlier README carried the credit and the project was
named Foreman before the rename to Orca). The three-layer inbox design is credited to
[@ryanvogel](https://x.com/ryanvogel); see [Why three layers](#why-three-layers).
