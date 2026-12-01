# opencode-foreman

Orchestrator mode for OpenCode: the main session plans, delegates, and verifies.

Foreman is a **primary agent** beside Build and Plan. When selected, it cannot edit files or
write them directly; every change goes to a child session through `foreman_dispatch`, and
the run is tracked in a durable ledger.

## Status

Phase 1 is complete:

- `foreman` primary agent with native `instructions.selected/unselected` mode text
- Four hidden roster subagents: `foreman-builder`, `foreman-general`, `foreman-reviewer`,
  `foreman-researcher`
- `foreman_dispatch` — validates orders, captures a baseline, spawns native `subagent`
  children in parallel, and persists a run ledger
- Durable ledger (`ctx.storage`) with stages, decisions, notification dedupe, and prune
- Session tracker for background `<background-result>` reports and execution failures
- `foreman.state` RPC plus `changed` events
- Desktop Run panel (side tab) and `+` menu entry
- 60 unit tests, clean typecheck, GUI bundle build

Phase 2 (next): `foreman_verify` run-scoped verification, evidence panel, plain-chat
decisions, mobile push, and compaction summary.

## Install (local)

```bash
bun install
bun run build:gui
```

Add the plugin to `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-foreman"]
}
```

Then select **Foreman** in the agent picker (or set `default_agent: "foreman"`).

## Use

Ask for a multi-part change. Foreman splits it into orders and calls `foreman_dispatch`.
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
cd /tmp/opencode/foreman-smoke
opencode run --standalone --auto --agent foreman --model opencode-go/deepseek-v4.1-flash \
  "Use foreman_dispatch with one read-only order: agent foreman-researcher, prompt 'Run pwd and report it.'"
```

## Layout

```
src/index.ts            server plugin: registration, RPC, tracking
src/rpc.ts              foreman.state + changed event contract
src/gui.tsx             desktop GUI entry: Run panel + menu item
src/gui/panel.tsx       ledger rendering and pure view helpers
src/foreman/types.ts    shared contracts
src/foreman/ledger.ts   durable StorageLedger
src/foreman/dispatch.ts foreman_dispatch + baseline/validation
src/foreman/agents.ts   agent and skill registration
src/foreman/track.ts    subagent report correlation
skill/SKILL.md          the doctrine
```
