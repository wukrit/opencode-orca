# opencode-orca

Orchestrator mode for OpenCode: the main session plans, delegates, and verifies.

Orca is a **primary agent** beside Build and Plan. When selected, it cannot use the
edit/write tools; it can read, search, run shell checks, and open child sessions. Every
change to the work goes to a child session through `orca_dispatch`, and the run is tracked
in a durable ledger.

## Status

Phase 1 and Phase 2 are complete. The local `v0.1.0` tag marks the Foreman release after
the Kimi K3.1 Pro gate at `1c9ee8d`, and the local `v0.2.0` tag marks the Foreman→Orca
rename. Neither tag is on `origin` (it currently has no tags), and `package.json` is still
`0.1.0` for the current release candidate. The diagnostics, doctor, and release-readiness
work is committed on `master`; see [Release readiness](#release-readiness) for exactly what
has and has not been run.

- `orca` primary agent with native `instructions.selected/unselected` mode text
- Four hidden roster subagents: `orca-builder`, `orca-general`, `orca-reviewer`,
  `orca-researcher`
- `orca_dispatch` — validates orders, captures a baseline, spawns ready independent orders
  in parallel waves (batched at `maxOrders`), and persists a run ledger
- `orca_verify` — run-scoped verification: requires VCS and baseline evidence, subtracts
  the baseline, attributes paths, runs acceptance checks, re-reads the tree after checks,
  fingerprints the verdict, and fails closed on incomplete evidence
- Code Mode batched reads of existing run and child state through `orca_status`, discovered
  with `search('orca_status')`; read-only, separate from the direct dispatch and verify tools,
  and never a path to start or steer a worker
- Durable ledger (`ctx.storage`) with stages, child index, root-scoped queues, and startup
  reconciliation; a new report or resume clears old verdicts
- Ledger-level decision records and notification dedupe are implemented and tested, but no
  production path writes them yet: a worker's `needs-decision` report becomes a
  `needs-input` order, while the structured ledger decision stays empty
- Session tracker for `session.inbox.enqueued` subagent reports, execution resume/failure,
  and pre-bind report buffering
- `orca.state` RPC plus `changed` events; verified verdicts are marked stale when the
  tree fingerprint no longer matches
- Desktop **Orca Run** panel: a flat list of subagents across the session's runs, with
  active work and recent history kept apart, one-line goals, agent/model/token metadata,
  accurate stages, and native child-session navigation; its controller follows the
  session's current server, coalesces change-event bursts, and drops stale responses
- Opt-in diagnostics with bounded in-memory retention, a closed event/data allowlist,
  hashed session IDs, and a filtered `diagnosticsExport` RPC; off unless
  `diagnostics.enabled` is exactly `true`
- `doctor` RPC: bounded, no-model health checks for storage, agents, tools, skill, VCS,
  and linked worktrees
- Bounded per-root run context in `instructions.entry`: one entry per root, capped at 8
  runs and 1800 characters, actionable runs first, with an honest overflow pointer to the
  Orca Run panel. Old `orca.run.*` entries are migrated on the first change or state access and
  removed in full, so runs survive compaction without unbounded growth
- Single `bun run check` gate covering typecheck, all tests, and the GUI bundle build

Phase 3 (worktree isolation, budgets, history) is deferred until real usage demonstrates a
need. Code Mode batched reads of existing run and child state are routed through `orca_status`;
starting any worker, read-only included, remains direct `orca_dispatch`, and the roster stays
read-only restricted.

Known limitations:

- Ignored-file mutations are outside VCS fingerprint coverage.
- The `prune`/update race is dormant because `prune` has no production caller; fix it
  before enabling prune.
- A run's model-visible context is a bounded digest, not the full ledger: settled runs
  beyond the run/character cap are omitted from `instructions.entry` and remain available
  through the Orca Run panel and `orca.state`. The digest says more runs exist rather than
  printing a unique total it cannot know without unbounded id tracking.
- The Orca Run tab title is static.
- Diagnostics are intentionally in-memory only per plugin context; export before a server
  restart if you need to keep the events.
- Final chat reports are point-in-time snapshots; the RPC and panel show when a verdict
  has gone stale.
- The official mobile app has no agent picker, so mobile is supervision-first: start runs
  on desktop/TUI, then steer, answer, and approve from the phone. There is no automated
  phone or mobile-app smoke; the mobile checklist item is a human phone check.

## Install from a checkout

Orca is installed from a local checkout rather than a registry version. Clone the
repository (or use an existing clone), then install dependencies and build the GUI bundle
in that checkout:

```bash
git clone https://github.com/wukrit/opencode-orca.git
cd opencode-orca
bun install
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
lifecycle outcomes or `debug` for the most detail. `console` mirrors each accepted event
as one `[orca-diag]` JSON line:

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
(cd /absolute/path/to/opencode-orca && bun install && bun run build:gui)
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

Ask Orca for an answer, a plan, or a multi-part change. Orca routes by deliverable: an answer
or plan stays in chat (a plan may use genuinely needed independent research), and an
explicit request to execute is dispatched without a second approval. Every ready piece that
is independently actionable goes out in the same parallel wave, even if small; spawn cost
is not a reason to serialize. A real data dependency or overlapping write scopes wait for
the next wave. A ready set larger than `maxOrders` is sent in further batches at that
limit. Orca gives each worker the shared objective, constraints, decisions, interfaces, and
facts plus that lane's deliverable, sources, and acceptance, never a transcript.
Children run in the background; reports arrive as native `<background-result>` messages.
The Orca Run panel lists the session's subagents.

Routing follows the evidence: check the existing conversation first rather than re-reading
it. For combined reads of existing run or child state, use Code Mode: run
`search('orca_status')`, then call the exact path and input it advertises; do not invent a
namespace, syntax, or filter. Start every worker, including a read-only order, with direct
`orca_dispatch`, and run checks with direct `orca_verify`. Decisions and resumes stay in the
child's native session. Code Mode never starts, resumes, or steers a worker, never runs
arbitrary scripts, and never reconfigures the host. The roster is unchanged:
`orca-reviewer` and `orca-researcher` remain read-only.

Run ids look like `run_94b9c47da398`.

## Decisions and worker models

Workers execute the brief. Routine implementation, test, and tool choices are theirs; they
do not ask for permission or re-plan. A worker stops only for a material decision or
ambiguity that would change scope, acceptance, user-visible behavior, data, or needs
authority it does not have, and returns `status: needs-decision` with the question, options,
and a recommendation. Orca decides in-scope questions and resumes the same child with the
answer through OpenCode's native subagent session, so no duplicate child is spawned. Orca
asks you only for a preference, a scope or priority tradeoff, credentials, budget, or
authorization.

To run the roster cheaper or at a lower-reasoning variant, set the model on the worker
agents only:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    // Only the workers you want cheap. The parent and other agents keep their own model.
    "orca-builder": { "model": "provider/model#low" },
    "orca-general": { "model": "provider/model#low" }
  }
}
```

`#low` is only an example: use a variant the model actually advertises. If the model has no
variant, omit the suffix; do not append `#low` blindly. Do not set the top-level `model`, a
provider default, or the Orca parent's model, and do not hardcode a model in Orca options or
per-order `model` fields unless the user asked for it. A worker without this override
inherits the session model.

A child that returns `needs-decision` is tracked as a `needs-input` order, not as a
structured ledger decision. The panel shows the compact needs-input line; opening that row
shows the child's question and options in its native session.

## Orca Run panel

The desktop panel is one flat host-style list across the session's runs. **Running** counts
only subagents whose stage is actually `running`; queued work appears on its own compact
pending line. **Recent** holds returned/unverified, needs-input, parent-side verifying and
settled subagents with their honest statuses, ordered by the child's actual return time when
known, then by run update time with stable ids as the tie break. Each row shows the goal and
its accurate stage on the first line, then the agent, model and token usage. A row opens
that subagent's native child session when one exists; a row without a child session is
visibly disabled. Missing model or token metadata reads as unknown, never as zero. A token
count is the child session's full total (input + output + reasoning + cache read + cache
write), matching the host's own accounting.

A compact needs-input line appears above the list when an order or decision waits on you.
Run doctor and diagnostics stay under the collapsed **Details** footer. The controller reads
the session's current server on each fetch, re-subscribes after a daemon restart or
re-authentication, coalesces change-event bursts into one refresh, and drops a response a
newer request overtook. The chat report remains the source of truth on mobile.

Two actions sit under **Details**. **Run doctor** calls the bounded no-model `doctor` RPC
and reports only overall health, or the failed check names and codes; it never shows host
or path detail. **Copy diagnostics** asks `diagnosticsExport` for the oldest 200 events and
copies them as JSON; the RPC itself accepts a limit up to 1000, but the panel copy is
deliberately small. It reports `copied`, `disabled` when diagnostics are off, or an error
separated by export and clipboard stage, without echoing the payload.

## Diagnostics

Diagnostics are opt-in. Unless `diagnostics.enabled` is exactly `true`, every diagnostics
call is a no-op. `level` is the minimum retained level and `console` (default `false`)
adds one console line per accepted event.

Retention is bounded and in memory, per plugin context: a ring of 1000 events by default
(`maxEvents`, hard cap 5000). When it is full, the oldest event is evicted and counted in
`dropped`. Events are never persisted and never uploaded; export before restarting the
server if you need to keep them.

The envelope is closed and versioned (`v: 1`). Data is a small per-event allowlist of
counts, enums, and booleans. Prompts, messages, code, command text or output, file
contents, paths, URLs, environment values, and raw `Error` objects have no field to travel
in. Session IDs are replaced with the first 12 hex characters of their SHA-256 hash
(`rootSessionIDHash`, `childSessionIDHash`); run and order IDs must be internal tokens.

`diagnosticsExport` accepts `runID`, `since` (inclusive epoch milliseconds), `minLevel`
(or the `level` alias), `limit` (default and maximum 1000), and `order` (`"newest"` by
default, or `"oldest"`). The result states `v`, `enabled`, `order`, `events`, `total`
before the limit was applied, `truncated`, and `dropped`. Disabled diagnostics export an
empty, `enabled: false` result. Returned envelopes are copies, so a caller cannot mutate
the buffer.

## Doctor and RPC

The `orca` RPC exposes `state`, `diagnosticsExport`, and `doctor`, plus `changed` events.
`state` returns `{ runs }` views for a root session; `changed` carries `rootSessionID`,
`runID`, and `revision`.

`doctor` is a bounded, no-model health probe. It makes no provider or model call and
returns `{ ok, checks }`, one row per check, each with a closed `name` and, on failure, a
token `code`:

- `storage` — set, get, remove roundtrip
- `storage_scan` — durable scan used by startup reconciliation
- `agents` — `orca` and the four roster ids registered
- `tools` — `orca_dispatch` and `orca_verify` present and `codemode: false`, and the
  read-only `orca_status` present with Code Mode enabled
- `skill` — the `orca` skill registered and readable
- `vcs` — a provider and readable tree-fingerprint evidence
- `worktree` — a coherent location, and a linked worktree listed in the project inventory

Each check has a 2 s timeout and its own guard, so one failure does not hide the rest.
Codes such as `agent_missing`, `tool_codemode_enabled`, `tool_codemode_disabled`,
`vcs_evidence_unavailable`, `worktree_not_listed`, and `timeout` name the failure without
exposing paths, host values, prompts, or raw errors. A healthy report has `ok: true` with
every check `ok`.

## Develop

Run the single local gate before committing:

```bash
bun run check
```

`check` runs the typecheck, all tests, the GUI bundle build, and asserts that
`dist/gui-experimental.cjs` exists. The individual steps remain available:

```bash
bun run typecheck
bun test
bun run build:gui
```

### Host smoke

`scripts/host-smoke.ts` drives the installed `opencode` CLI over raw loopback HTTP. It
creates a disposable git repo under `/tmp/opencode`, writes a project `opencode.json`
that points at this source worktree and enables diagnostics (`info`, a 2000-event bounded
buffer, console off), starts `opencode serve` with an isolated `XDG_CONFIG_HOME` on
`127.0.0.1` and an ephemeral port, and stops the server in a `finally`. Scratch artifacts
and a redacted server log are kept for diagnosis; the announced password is never printed.

```bash
bun run smoke:host -- --scenario doctor
bun run smoke:host -- --scenario canonical
bun run smoke:host -- --scenario worktree
```

These scenarios are opt-in and are not part of `bun run check`. Run them on the target
host and read the printed verdict. The results on the development host are recorded under
[Release readiness](#release-readiness); they are local, not a CI run.

- `doctor` makes **zero provider calls**. It waits for the plugin RPC, calls
  `POST /api/rpc/orca/doctor?location[directory]=<scratch>` with `{ "input": {} }`,
  requires every doctor check and `ok: true`, then exports diagnostics and asserts
  `enabled`, `setup.start`/`setup.ok`, and the closed event/data allowlist (no prompts,
  commands, paths, contents, raw session ids, or password). Its `tools` check is real
  discovery from the host's registered tool list and proves the boundary with no model
  call: direct `orca_dispatch`/`orca_verify` and Code Mode-enabled `orca_status`. The
  installed CLI exposes no public provider-free tool-execution route, so actually invoking
  `orca_status` through Code Mode still needs a model turn; execution is covered by the
  guardrails fixture instead.
- `canonical` uses `opencode-go/deepseek-v4.1-flash` with agent `orca`. It performs the
  same no-model doctor check, creates an explicit root session, and spends **at most two
  provider-backed root prompts** in that session: one `orca_dispatch` of a single
  read-only `orca-researcher` order (`files: []`, `acceptance: []`, inspect with native
  read-only tools only), then one `orca_verify` for that run after waiting for the child
  report through `orca.state`. The dispatched researcher runs as part of the first
  prompt. It asserts verified, no unattributed files, and the
  `dispatch.ok`/`track.report`/`verify.ok` diagnostics. The smoke config supplies
  `defaultChecks: ["git status --porcelain"]` so an empty-acceptance read-only order has
  non-mutating evidence; the log, isolated config, and result files are gitignored so
  they cannot appear as tree changes.
- `worktree` also uses `opencode-go/deepseek-v4.1-flash` with agent `orca` and spends
  **exactly two provider-backed root prompts**. It creates a sibling linked checkout
  through OpenCode's own `POST /api/worktree` inventory (not a raw `git worktree add`),
  confirms the location resolves to the same project with `doctor` healthy at the linked
  root, then dispatches one `orca-builder` order that writes `smoke.txt` with an exact
  line and an acceptance command that tests that line. The second prompt calls
  `orca_verify` on the same run. It asserts verified, `smoke.txt` attributed, no
  unattributed changes, and one each of `dispatch.ok`/`track.report`/`verify.ok` before
  the restart. With no further provider work it edits `smoke.txt` externally, asserts the
  view is `stale: true` and omits the verdict, exports diagnostics to
  `diagnostics-before-restart.json`, restarts the isolated server against the same
  project and storage, and asserts doctor stays healthy plus the same revision, run, and
  stale view survive with no replayed report. This scenario is implemented and unit-tested;
  it last passed on the prior build recorded under Release readiness, not on this candidate.
- Budget: `canonical` and `worktree` never retry either prompt. If the first prompt or the
  child report times out, the scenario stops without spending the second invocation. If
  the second prompt fails or verification does not settle, it stops and keeps
  `failure.json` and the redacted log. There is no third prompt and no automatic re-run;
  the provider budget is enforced before every prompt and checked again at the end.
- Each scenario prints only health/verdict/stale/event counts and the scratch (and linked)
  path. A non-zero exit means the scenario failed; inspect that scratch directory.

## Release readiness

This records the readiness of the current checkout on the development host. It is not a
GitHub CI run and not a complete release sign-off. The provider-backed canonical and
worktree smokes were last run on 2026-12-01 against an earlier build; the candidate has not
been re-smoked there because the sign-off brief prohibited provider calls.

### Verified on this checkout

- [x] `bun run check` passes: typecheck, the full suite (475 tests), the GUI bundle build,
      and the `dist/gui-experimental.cjs` existence check.
- [x] Deterministic lifecycle, restart reconciliation, plugin setup, RPC, GUI controller,
      and view tests pass.
- [x] Guardrails prove `orca_dispatch` and `orca_verify` remain registered `codemode: false`
      and the roster stays read-only restricted. Batched reads of existing run and child state
      route through the separate `orca_status` Code Mode tool; spawning workers, read-only
      included, stays direct and is never a Code Mode path.
- [x] `doctor` reports 7/7 healthy on both the live candidate and an isolated no-provider
      host, including storage, agents, tools, skill, VCS, and worktree checks.
- [x] An isolated diagnostics run recorded `setup.start` and `setup.ok` with `dropped: 0`.
- [x] The run context is bounded per root (at most 8 runs and 1800 characters), prioritizes
      actionable runs, and is historical: after compaction it never claims the current
      tree is verified.
- [x] Diagnostics stay disabled unless `diagnostics.enabled` is exactly `true`; export is
      bounded, filtered, and redacted by construction.

### Deferred: provider host smoke for this candidate (not run)

Re-run these before release. Each spends at most two provider-backed root prompts.

- [ ] `bun run smoke:host -- --scenario canonical`: one read-only researcher order verifies
      with no unattributed files.
- [ ] `bun run smoke:host -- --scenario worktree`: the builder writes `smoke.txt`, the run
      verifies, an external edit makes the view stale, and a restart preserves the stale
      view with no replayed report.

Prior-build evidence, kept for context and **not** a pass for this candidate:

- [x] Canonical smoke verified one read-only researcher order (2026-12-01, prior build).
- [x] Worktree smoke verified the builder order with zero unattributed changes, `stale:
      true` after an external edit, and the stale view plus revision survived a restart with
      zero replayed run events (2026-12-01, prior build).
- [x] Diagnostics exports showed the expected `dispatch`, `track`, and `verify` events with
      `dropped: 0` (2026-12-01, prior build).

### Deferred: manual desktop sign-off (blocked on desktop access)

These are the only checks that can prove the GUI's visual contract. Record a screenshot or a
short note for each step as pass evidence; "the tests pass" is not evidence here.

**Desktop controls**

1. Open a session with Orca selected, start a run with one writable order, and open the
   Orca Run panel.
2. Press **Run doctor**. While it runs the button is disabled and `aria-busy="true"`; when it
   settles a success toast appears, or an error toast naming only the check and code.
3. With diagnostics disabled, press **Copy diagnostics** and confirm the "Diagnostics are
   disabled." toast. Enable diagnostics, repeat, and confirm "Diagnostics copied." plus
   clipboard JSON with no prompts, paths, commands, or raw session IDs.
4. Press **Copy diagnostics** twice quickly while it is busy: the second click is ignored and
   only one toast appears.
5. Click the row for a subagent with a child session: the child session opens in a focused
   tab. A row without a child session is disabled.
6. Confirm Running counts only running subagents, queued appears on its own compact line,
   Recent is ordered by child return time when available, and each row names its agent,
   model and tokens.
7. Switch or reconnect the session's server and confirm the panel follows the new server,
   refetches once, and shows no stale rows or duplicate toasts.

Pass evidence: screenshots or notes for steps 2–7, including the toast text and the child tab.

**Stale verdict hiding**

1. Dispatch and verify a run with at least one changed file.
2. Confirm the order shows **Verified** in Recent.
3. Edit one changed file outside Orca so the tree fingerprint changes.
4. Let the panel refresh or reopen it. The order must show **Stale**, not Verified.
5. Restore the file, verify again, and confirm **Verified** returns.

Pass evidence: before/after screenshots showing Verified, then Stale.

### Deferred: manual mobile sign-off (human phone check; no automated smoke)

The mobile panel is mounted as a mobile tab and its view helpers are unit-tested, but there
is no automated phone or mobile-app smoke. The host-smoke scenarios use the CLI/HTTP surface,
not the mobile app. Do not mark this passed from a desktop test.

1. Start a run on desktop/TUI, then open the same session on the phone.
2. Confirm the final chat report is readable: outcome first, then numbered decisions, then
   evidence, and the last 500 characters still carry the bottom line.
3. Answer a plain-chat decision from the phone and confirm the run resumes.
4. After a compaction or a session reopen, ask the root for status and confirm the bounded
   `orca.context` instruction entry is enough to recover the runs without the Orca Run panel or
   child browsing.
5. Confirm entering or leaving Orca on mobile does not double dispatch or change the model.

Pass evidence: screenshots of the report, the answered decision, and the post-compaction
status reply, plus one note on the phone model and app version.

## Follow-ups

- [ ] Run the desktop controls and stale-verdict checks above when desktop access returns.
- [ ] Run the mobile phone check above when a phone is available.
- [ ] Re-run `doctor`, `canonical`, and `worktree` host smokes on this candidate; budget at
      most two provider-backed prompts per canonical/worktree run.
- [x] Give `instructions.entry` run context a cleanup lifecycle: one bounded root entry,
      legacy `orca.run.*` migration, and a 256-run revision cache.

## Layout

```
src/index.ts             server plugin: registration, RPC, tracking
src/rpc.ts               orca.state / diagnosticsExport / doctor + changed event schemas
src/gui.tsx              desktop GUI entry: Orca Run panel + menu item
src/gui/controller.ts    run data controller: fetch, follow, coalesce, stale-drop
src/gui/panel.tsx        ledger rendering and pure view helpers
src/orca/types.ts        shared contracts and plugin options
src/orca/ledger.ts       durable StorageLedger
src/orca/dispatch.ts     orca_dispatch + baseline/validation
src/orca/verify.ts       orca_verify: baselines, checks, attribution, fingerprints
src/orca/diagnostics.ts  opt-in bounded redacted events + export
src/orca/doctor.ts       no-model health checks
src/orca/agents.ts       agent and skill registration
src/orca/track.ts        subagent report correlation
src/orca/summary.ts      bounded per-root instructions.entry context
skill/SKILL.md           the doctrine
scripts/host-smoke.ts    real-host doctor/canonical/worktree smoke harness
```
