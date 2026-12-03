/**
 * Native agent and skill registration for Orca.
 *
 * The agent *is* the mode: `orca` is a primary agent beside Build and Plan, with a short
 * `instructions.selected/unselected` pair so OpenCode sends the enter/leave doctrine itself.
 * `system` is deliberately left unset so the core prompt (tools, environment) survives.
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import { disposeRegistrations } from "./context.ts"
import type { OrcaOptions } from "./types.ts"

type PermissionEffect = "allow" | "deny" | "ask"

interface Permission {
  action: string
  resource: string
  effect: PermissionEffect
}

interface RosterAgent {
  id: string
  name: string
  description: string
  readOnly: boolean
}

const ORCA_SELECTED = `You are the Orca agent, woken only by a decision, a stalled or failed notice, or the final. Route each request: answer, plan, do it yourself, or delegate with orca_delegate; answer/plan only yourself. Decide by decomposability and review, not by file count: do it yourself for one coherent piece finishable this turn without investigation; delegate independent checkable pieces, investigation, long work, or review, with a self-contained brief, agreeing scope once if unclear. Brief: objective, constraints, decisions, acceptance, authority (commit, push, delete, install, external send); if none, say so, do not infer it. Run the check and report; never call it verified in the orca_verify sense; delegate if it grows. One mission per independent objective; parallel OK. Worktree isolation for parallel or dirty work. Never monitor or poll missions. Decision: restate question/options without [orca] or ids, then pass the chosen option's full text to orca_answer. Final: report outcome and summary without ids. Stalled/failed: tell the human; to continue, call orca_resume({ missionID, note }). orca_verify({ runID }) only for a legacy run rooted at your own session. orca_status via Code Mode only when asked. Do not launch subagents or call orca_dispatch. Load the \`orca\` skill for full doctrine.`

const ORCA_UNSELECTED = `You are no longer the Orca agent. Stop following Orca mode instructions. Do not start new missions or delegate. Existing missions keep running in their coordinator sessions; their children and open runs may still appear in chat and the native subagent view.`

const COORDINATOR_INSTRUCTIONS = `You are the Orca coordinator; no human. Plan; dispatch by independence: sequential/shared-context work is one orca-general, not a split; split only pieces with no shared context and disjoint write scopes, max four write orders per wave; orca_dispatch at most maxOrders/call; hard cap. No work-file edits, non-Orca agents, or human questions; shell read-only; changes via workers. After dispatch end your turn and wait; do not poll. Resume a needs-decision in scope via subagent({ agent, description, prompt, sessionID: childSessionID }), using its dispatch agent and childSessionID with answer. Verify each run: orca_verify({ runID }). tools.orca.fanout({ orders }) for read-only research/review may go wider; writes use orca_dispatch. Escalate for preference, scope/priority tradeoff, credential, budget, authorization; five options max via orca_escalate({ kind: 'decision', question, options }); ask once, then work anything unblocked. Never idle. End with exactly one orca_escalate({ kind: 'final', outcome, summary }); verified only if no run blocks and a write run verified. Load \`orca\` skill.`

const WORKER_INSTRUCTIONS = `You are a Orca worker. Execute the brief as written; do not re-plan it or ask permission. Routine implementation, test, and tool choices are yours; run the brief's acceptance checks. Stop only for a material decision or ambiguity that would change scope, acceptance, user-visible behavior, data, or needs authority you lack; return needs-decision with a decision line (question | option 1 | option 2 | recommendation) and wait to be resumed with the answer. Your parent coordinator is your only contact: never ask the user, and do not spawn agents or message other agents; return needs-agent/needs-info instead. On resume, treat the coordinator's answer as authoritative and continue without restarting or duplicating the work. Do not start background processes. Do not cd; use absolute paths, git -C, or a subshell. No commit, push, delete, install, or external send unless the brief explicitly allows that exact action. Cite evidence as file:line, a command, or a URL, not pasted transcripts. End with: status: done|blocked|needs-agent|needs-decision|needs-info|needs-review; summary; files; checks; followups; decision (only when needed).`

/**
 * The read-only roster gets a shorter contract of its own, not the full worker
 * text appended after a capability sentence. The footer is identical.
 */
const READ_ONLY_INSTRUCTIONS = `You are a Orca read-only worker. Execute the brief as written; do not re-plan it or ask permission. You have no shell, write, edit, execute, or subagent capability. Read, search, and fetch only; report any needed change instead of attempting it. Stop only for a material decision or ambiguity that would change scope, acceptance, user-visible behavior, data, or needs authority you lack, and return needs-decision. Never put file contents, paths, secrets, or repository data into a URL, query, or search term; fetch public sources only. Your parent coordinator is your only contact: never ask the user, and do not spawn agents. Cite evidence as file:line, a command, or a URL, not pasted transcripts. End with: status: done|blocked|needs-agent|needs-decision|needs-info|needs-review; summary; files; checks; followups; decision (only when needed).`

/**
 * Read-only permissions shared by the reviewer and researcher roles.
 *
 * No shell grant: a shell is not read-only, so the deny-all baseline must cover it.
 * Batched Code Mode reads of run/child state belong to the separate `orca_status` tool,
 * not a permission change here; spawning workers stays direct.
 */
const READ_ONLY_ALLOW: readonly Permission[] = [
  { action: "read", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
]

const ROSTER: readonly RosterAgent[] = [
  {
    id: "orca-builder",
    name: "Orca Builder",
    description: "Edits one or two files and runs their checks.",
    readOnly: false,
  },
  {
    id: "orca-general",
    name: "Orca General",
    description: "Multi-step work across three or more files; commits only when authorized.",
    readOnly: false,
  },
  {
    id: "orca-reviewer",
    name: "Orca Reviewer",
    description: "Read-only review of a diff or file.",
    readOnly: true,
  },
  {
    id: "orca-researcher",
    name: "Orca Researcher",
    description: "Read-only investigation of code or docs.",
    readOnly: true,
  },
]

/** The canonical roster ids always registered by this plugin, read-only or not. */
const CANONICAL_AGENT_IDS = new Set(ROSTER.map((entry) => entry.id))

/** The canonical roster roles whose registered contract has no write capability. */
export const DEFAULT_READ_ONLY_AGENT_IDS: ReadonlySet<string> = new Set(
  ROSTER.filter((entry) => entry.readOnly).map((entry) => entry.id),
)

/**
 * Read-only trust per plugin context. Trust is never carried across a
 * registration: starting a replacement clears it, and only a successful
 * current roster transform publishes a fresh set. A failed transform, a
 * disposed registration, or a newer replacement leaves no custom trust.
 */
interface ReadOnlyAgentTrust {
  /** Increases whenever a registration replaces or is invalidated. */
  generation: number
  /** Ids published by the latest successful transform of `generation`. */
  ids?: ReadonlySet<string>
}

const EMPTY_READ_ONLY_IDS: ReadonlySet<string> = new Set()
const registeredReadOnlyAgents = new WeakMap<OrcaContext, ReadOnlyAgentTrust>()

/**
 * The read-only agent ids this plugin can currently vouch for.
 *
 * With no registration state (for example a direct unit-test caller) the
 * canonical pair is the safe default. Once a registration has started, only a
 * successful current transform publishes trust; while it is pending, failed or
 * disposed, the empty set fails closed.
 */
export function readOnlyAgentIds(ctx: OrcaContext): ReadonlySet<string> {
  const trust = registeredReadOnlyAgents.get(ctx)
  if (!trust) return DEFAULT_READ_ONLY_AGENT_IDS
  return trust.ids ?? EMPTY_READ_ONLY_IDS
}

/** Wrap a host handle so disposing it invalidates the trust it published. */
function withTrustInvalidation(
  registration: OrcaRegistration,
  invalidate: () => void,
): OrcaRegistration {
  return {
    dispose: async () => {
      try {
        await registration.dispose()
      } finally {
        invalidate()
      }
    },
  }
}

const ORCA_PERMISSIONS: readonly Permission[] = [
  { action: "question", resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "orca", effect: "allow" },
]

/**
 * The coordinator owns workers but never the work tree. It has no human, so the
 * `question` tool is denied; a human-only call must go through `orca_escalate`.
 */
const COORDINATOR_PERMISSIONS: readonly Permission[] = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  ...ROSTER.map((entry): Permission => ({
    action: "subagent",
    resource: entry.id,
    effect: "allow",
  })),
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "orca", effect: "allow" },
]

const WORKER_CLOSE_PERMISSIONS: readonly Permission[] = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "skill", resource: "orca", effect: "deny" },
]

/** A trimmed, non-empty agent id from untrusted options, or undefined. */
function normalizeAgentId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const id = value.trim()
  return id.length > 0 ? id : undefined
}

/**
 * Custom `defaultAgent`/`reviewerAgent` ids outside the canonical four need an exact
 * `subagent` allow on the coordinator. The canonical ids are skipped because each already
 * has its own explicit grant.
 */
function customAgentGrants(options: OrcaOptions): string[] {
  const grants: string[] = []
  for (const value of [options.defaultAgent, options.reviewerAgent]) {
    const id = normalizeAgentId(value)
    if (!id || CANONICAL_AGENT_IDS.has(id) || grants.includes(id)) continue
    grants.push(id)
  }
  return grants
}

/** The main agent never launches children; missions own every worker. */
function orcaPermissions(): Permission[] {
  return ORCA_PERMISSIONS.map((permission) => ({ ...permission }))
}

/** The coordinator's base permissions, with exact custom-worker grants before the shell. */
function coordinatorPermissions(options: OrcaOptions): Permission[] {
  const permissions = COORDINATOR_PERMISSIONS.map((permission) => ({ ...permission }))
  const shell = permissions.findIndex(
    (permission) => permission.action === "shell" && permission.resource === "*",
  )
  const grants: Permission[] = customAgentGrants(options).map((id) => ({
    action: "subagent",
    resource: id,
    effect: "allow",
  }))
  permissions.splice(shell, 0, ...grants)
  return permissions
}

function rosterPermissions(readOnly: boolean): readonly Permission[] {
  if (!readOnly) return WORKER_CLOSE_PERMISSIONS
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...READ_ONLY_ALLOW,
    ...WORKER_CLOSE_PERMISSIONS,
  ]
}

function pushPermissions(agent: { permissions: Permission[] }, permissions: readonly Permission[]): void {
  for (const permission of permissions) agent.permissions.push({ ...permission })
}

/**
 * `options.defaultAgent` and `options.reviewerAgent` may name a custom worker id. Register that
 * id with the matching contract when it does not already exist, but never rewrite a native
 * agent the user configured themselves. The canonical four always remain registered so native
 * per-id agent config keeps working.
 *
 * A writable `defaultAgent` claim wins over a `reviewerAgent` claim for the same id. The two
 * contracts disagree about writing, so registering either one as read-only would let an
 * empty-file order run on an agent that can write; the writable contract fails closed.
 */
function overrideAgents(
  options: OrcaOptions,
  existing: (id: string) => unknown,
): RosterAgent[] {
  const overrides: Array<[string | undefined, string]> = [
    [normalizeAgentId(options.defaultAgent), "orca-general"],
    [normalizeAgentId(options.reviewerAgent), "orca-reviewer"],
  ]
  const claimed = new Set<string>()
  const result: RosterAgent[] = []
  for (const [id, baseID] of overrides) {
    if (
      !id ||
      id === baseID ||
      CANONICAL_AGENT_IDS.has(id) ||
      claimed.has(id) ||
      existing(id)
    ) {
      continue
    }
    const base = ROSTER.find((entry) => entry.id === baseID)
    if (!base) continue
    claimed.add(id)
    result.push({ ...base, id })
  }
  return result
}

/**
 * Register the human-facing Orca agent, the hidden mission coordinator, and the
 * four default roster subagents.
 *
 * The two transforms are registered independently: if the second fails, the
 * first is disposed before the error leaves this function, so setup never
 * leaks a half-applied registration. Successful handles are appended to
 * `registrations` for the plugin's unload path.
 */
export async function registerAgents(
  ctx: OrcaContext,
  options: OrcaOptions,
  registrations: OrcaRegistration[] = [],
): Promise<number> {
  let registered = 0
  const created: OrcaRegistration[] = []
  // A replacement owns a fresh trust object: old callbacks and old dispose
  // handles can no longer read or publish into the current registry.
  const previous = registeredReadOnlyAgents.get(ctx)
  const trust: ReadOnlyAgentTrust = {
    generation: (previous?.generation ?? 0) + 1,
    // No trust until this registration's roster transform succeeds.
    ids: undefined,
  }
  registeredReadOnlyAgents.set(ctx, trust)
  const generation = trust.generation
  const ownsCurrentTrust = (): boolean => trust.generation === generation

  /** A disposed registration must never republish stale trust. */
  const invalidate = (): void => {
    if (!ownsCurrentTrust()) return
    trust.generation += 1
    trust.ids = undefined
  }

  /** Publish only trust recomputed by a complete current transform. */
  const publish = (ids: ReadonlySet<string>): void => {
    if (!ownsCurrentTrust()) return
    trust.ids = ids
  }

  /** A failed application clears trust; a later successful retry may rebuild it. */
  const fail = (): void => {
    if (!ownsCurrentTrust()) return
    trust.ids = undefined
  }

  try {
    created.push(
      withTrustInvalidation(
        await ctx.agent.transform((editor) => {
          registered += 1
          editor.update("orca" as any, (agent) => {
            agent.name = "Orca" as any
            agent.description = "Route, do coherent work, or delegate a mission"
            agent.mode = "primary"
            agent.hidden = false
            agent.instructions = {
              selected: ORCA_SELECTED,
              unselected: ORCA_UNSELECTED,
            }
            // No `system`: OpenCode keeps its core prompt when it is unset.
            // No `model`: the agent inherits the session model.
            pushPermissions(agent, orcaPermissions())
          })
          // Hidden so it never appears in the agent picker; `all` lets a
          // plugin-created session run it as its own agent rather than only as
          // a native subagent child.
          editor.update("orca-coordinator" as any, (agent) => {
            registered += 1
            agent.name = "Orca Coordinator" as any
            agent.description = "Plans, dispatches workers, verifies, escalates"
            agent.mode = "all"
            agent.hidden = true
            agent.instructions = COORDINATOR_INSTRUCTIONS
            // No `system`: keep the core prompt. No `model`: inherit the mission.
            pushPermissions(agent, coordinatorPermissions(options))
          })
        }),
        invalidate,
      ),
    )

    created.push(
      withTrustInvalidation(
        await ctx.agent.transform((editor) => {
          // Every application recomputes from the editor's current state. An
          // alias that now exists (for example a user-defined writable agent
          // that took the name) is skipped and drops out of trust.
          const ids = new Set(DEFAULT_READ_ONLY_AGENT_IDS)
          try {
            const entries = [
              ...ROSTER,
              ...overrideAgents(options, (id) => editor.get(id)),
            ]
            registered += entries.length
            for (const entry of entries) {
              editor.update(entry.id as any, (agent) => {
                agent.name = entry.name as any
                agent.description = entry.description
                agent.mode = "subagent"
                agent.hidden = true
                agent.instructions = entry.readOnly
                  ? READ_ONLY_INSTRUCTIONS
                  : WORKER_INSTRUCTIONS
                pushPermissions(agent, rosterPermissions(entry.readOnly))
              })
              if (entry.readOnly) ids.add(entry.id)
            }
            publish(ids)
          } catch (error) {
            fail()
            throw error
          }
        }),
        invalidate,
      ),
    )
  } catch (error) {
    await disposeRegistrations(created)
    throw error
  }

  registrations.push(...created)
  return registered
}

/** Register the bundled `orca` skill; its id matches the agent's `skill orca` grant. */
export async function registerSkill(
  ctx: OrcaContext,
  _options: OrcaOptions,
  registrations: OrcaRegistration[] = [],
): Promise<void> {
  const path = fileURLToPath(new URL("../../skill/SKILL.md", import.meta.url))
  const content = readFileSync(path, "utf8")

  const registration = await ctx.skill.transform((editor) => {
    editor.add({
      id: "orca" as any,
      name: "Orca" as any,
      description: "Orca doctrine for main and coordinator roles",
      path: path as any,
      content,
      autoinvoke: false,
    })
  })
  registrations.push(registration)
}
