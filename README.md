# opencode-orca

Orchestrator mode for OpenCode: the main session plans, delegates, and verifies.

Orca is a **primary agent** beside Build and Plan. When selected, it cannot edit files or
write them directly; every change goes to a child session through `orca_dispatch`, and
the run is tracked in a durable ledger.

## Status

Phase 1 and Phase 2 are complete; `v0.1.0` shipped after the Kimi K3.1 Pro gate at
`c56759d`.

- `orca` primary agent with native `instructions.selected/unselected` mode text
- Four hidden roster subagents: `orca-builder`, `orca-general`, `orca-reviewer`,
  `orca-researcher`
- `orca_dispatch` — validates orders, captures a baseline, spawns native `subagent`
  children in parallel, and persists a run ledger
- `orca_verify` — run-scoped verification: requires VCS and baseline evidence, subtracts
  the baseline, attributes paths, runs acceptance checks, re-reads the tree after checks,
  fingerprints the verdict, and fails closed on incomplete evidence
- Durable ledger (`ctx.storage`) with stages, decisions, notification dedupe, child index,
  root-scoped queues, and startup reconciliation; a new report or resume clears old verdicts
- Session tracker for `session.inbox.enqueued` subagent reports, execution resume/failure,
  and pre-bind report buffering
- `orca.state` RPC plus `changed` events; verified verdicts are marked stale when the
  tree fingerprint no longer matches
- Desktop Run panel with evidence, incomplete-check warnings, open-child, native Review diff,
  and Unverified labels
- Per-run summary in `instructions.entry`, serialized per root, so runs survive compaction
- 164 unit tests, clean typecheck, GUI bundle build

Phase 3 (worktree isolation, budgets, Code Mode read-only fan-out, history) is deferred
until real usage demonstrates a need.

Known limitations:

- Ignored-file mutations are outside VCS fingerprint coverage.
- The `prune`/update race is dormant because `prune` has no production caller; fix it
  before enabling prune.
- Summary instruction entries and the `latestRevision` map need retention cleanup.
- The Run tab title is static and the panel needs final visual polish.
- Final chat reports are point-in-time snapshots; the RPC and panel show when a verdict
  has gone stale.
- The official mobile app has no agent picker, so mobile is supervision-first: start runs
  on desktop/TUI, then steer, answer, and approve from the phone.

## Install (local)

```bash
bun install
bun run build:gui
```

Add the plugin to `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-orca"]
}
```

Then select **Orca** in the agent picker (or set `default_agent: "orca"`).

## Use

Ask for a multi-part change. Orca splits it into orders and calls `orca_dispatch`.
Children run in the background; reports arrive as native `<background-result>` messages.
The Run panel shows the ledger for the current session.

Run ids look like `run_94b9c47da398`.

## Develop

```bash
bun test
bunx tsc --noEmit
bun run build:gui
```

Live smoke test in a scratch project:

```bash
cd /tmp/opencode/orca-smoke
opencode run --standalone --auto --agent orca --model opencode-go/deepseek-v4.1-flash \
  "Use orca_dispatch with one read-only order: agent orca-researcher, prompt 'Run pwd and report it.'"
```

## Layout

```
src/index.ts            server plugin: registration, RPC, tracking
src/rpc.ts              orca.state + changed event contract
src/gui.tsx             desktop GUI entry: Run panel + menu item
src/gui/panel.tsx       ledger rendering and pure view helpers
src/orca/types.ts    shared contracts
src/orca/ledger.ts   durable StorageLedger
src/orca/dispatch.ts orca_dispatch + baseline/validation
src/orca/agents.ts   agent and skill registration
src/orca/track.ts    subagent report correlation
skill/SKILL.md          the doctrine
```

## Acknowledgments

The orchestration doctrine is inspired by [Foreman for Claude Code](https://github.com/ilkemerol/foreman) (MIT).
