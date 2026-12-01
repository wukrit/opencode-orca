/**
 * Native agent and skill registration for Foreman.
 *
 * The agent *is* the mode: `foreman` is a primary agent beside Build and Plan, with a short
 * `instructions.selected/unselected` pair so OpenCode sends the enter/leave doctrine itself.
 * `system` is deliberately left unset so the core prompt (tools, environment) survives.
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { ForemanContext } from "./context.ts"
import type { ForemanOptions } from "./types.ts"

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

const FOREMAN_SELECTED = `You are the Foreman agent. Plan, delegate with foreman_dispatch, verify with foreman_verify, and report. Do not edit work files. Load the \`foreman\` skill with the skill tool when you need the full doctrine. Ask decisions in plain chat, never only through the question tool. Lead the final report with the outcome, then decisions, then evidence; keep it mobile- and voice-readable.`

const FOREMAN_UNSELECTED = `You are no longer the Foreman agent. Stop following Foreman mode instructions. Do not dispatch new work. Background children and an open run may still exist; the run remains in chat, with desktop details in the Run panel.`

const WORKER_INSTRUCTIONS = `You are a Foreman worker. The master is your only contact. Do not spawn agents or message other agents; return needs-agent/needs-info instead. Do not start background processes. Do not cd; use absolute paths, git -C, or a subshell. No commit, push, delete, install, or external send unless the brief allows it. End with: status: done|blocked|needs-decision|needs-info|needs-review; summary; files; checks; followups; decision (only when needed).`

/** Extra shell contract for the read-only roster roles, which still get a shell grant. */
const READ_ONLY_INSTRUCTIONS = `${WORKER_INSTRUCTIONS} Shell commands must be read-only. Never use shell to modify files, install packages, change git state, or start background processes. If a check would modify anything, report it instead.`

/** Read-only permissions shared by the reviewer and researcher roles. */
const READ_ONLY_ALLOW: readonly Permission[] = [
  { action: "read", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
]

const ROSTER: readonly RosterAgent[] = [
  {
    id: "foreman-builder",
    name: "Foreman Builder",
    description: "Edits one or two files, runs nothing.",
    readOnly: false,
  },
  {
    id: "foreman-general",
    name: "Foreman General",
    description: "Multi-step work: three or more files, shell, tests, commits.",
    readOnly: false,
  },
  {
    id: "foreman-reviewer",
    name: "Foreman Reviewer",
    description: "Read-only review of a diff or file.",
    readOnly: true,
  },
  {
    id: "foreman-researcher",
    name: "Foreman Researcher",
    description: "Read-only investigation of code or docs.",
    readOnly: true,
  },
]

const FOREMAN_PERMISSIONS: readonly Permission[] = [
  { action: "question", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "subagent", resource: "foreman-*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "foreman", effect: "allow" },
]

const WORKER_CLOSE_PERMISSIONS: readonly Permission[] = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "skill", resource: "foreman", effect: "deny" },
]

/**
 * Custom `defaultAgent`/`reviewerAgent` ids outside the canonical four need an exact
 * `subagent` allow on the root agent: `foreman-*` covers only the bundled roster. The
 * canonical ids are skipped so their existing wildcard grant is not duplicated.
 */
function customAgentGrants(options: ForemanOptions): string[] {
  const canonical = new Set(ROSTER.map((entry) => entry.id))
  const grants: string[] = []
  for (const value of [options.defaultAgent, options.reviewerAgent]) {
    if (typeof value !== "string") continue
    const id = value.trim()
    if (!id || canonical.has(id) || grants.includes(id)) continue
    grants.push(id)
  }
  return grants
}

/** The base root permissions, with exact custom-agent grants directly after `foreman-*`. */
function foremanPermissions(options: ForemanOptions): Permission[] {
  const permissions = FOREMAN_PERMISSIONS.map((permission) => ({ ...permission }))
  const wildcard = permissions.findIndex(
    (permission) => permission.action === "subagent" && permission.resource === "foreman-*",
  )
  const grants: Permission[] = customAgentGrants(options).map((id) => ({
    action: "subagent",
    resource: id,
    effect: "allow",
  }))
  permissions.splice(wildcard + 1, 0, ...grants)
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
 */
function overrideAgents(
  options: ForemanOptions,
  existing: (id: string) => unknown,
): RosterAgent[] {
  const overrides: Array<[string | undefined, string]> = [
    [options.defaultAgent, "foreman-general"],
    [options.reviewerAgent, "foreman-reviewer"],
  ]
  const canonical = new Set(ROSTER.map((entry) => entry.id))
  const result: RosterAgent[] = []
  for (const [id, baseID] of overrides) {
    if (!id || id === baseID || canonical.has(id) || existing(id)) continue
    const base = ROSTER.find((entry) => entry.id === baseID)
    if (!base) continue
    result.push({ ...base, id })
  }
  return result
}

/** Register the Foreman primary agent and the four default roster subagents. */
export async function registerAgents(ctx: ForemanContext, options: ForemanOptions): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update("foreman" as any, (agent) => {
      agent.name = "Foreman" as any
      agent.description = "Orchestrator mode — plans, delegates, and verifies work"
      agent.mode = "primary"
      agent.hidden = false
      agent.instructions = {
        selected: FOREMAN_SELECTED,
        unselected: FOREMAN_UNSELECTED,
      }
      // No `system`: OpenCode keeps its core prompt when it is unset.
      // No `model`: the agent inherits the session model.
      pushPermissions(agent, foremanPermissions(options))
    })
  })

  await ctx.agent.transform((editor) => {
    const entries = [...ROSTER, ...overrideAgents(options, (id) => editor.get(id))]
    for (const entry of entries) {
      editor.update(entry.id as any, (agent) => {
        agent.name = entry.name as any
        agent.description = entry.description
        agent.mode = "subagent"
        agent.hidden = true
        agent.instructions = entry.readOnly ? READ_ONLY_INSTRUCTIONS : WORKER_INSTRUCTIONS
        pushPermissions(agent, rosterPermissions(entry.readOnly))
      })
    }
  })
}

/** Register the bundled `foreman` skill; its id matches the agent's `skill foreman` grant. */
export async function registerSkill(ctx: ForemanContext, _options: ForemanOptions): Promise<void> {
  const path = fileURLToPath(new URL("../../skill/SKILL.md", import.meta.url))
  const content = readFileSync(path, "utf8")

  await ctx.skill.transform((editor) => {
    editor.add({
      id: "foreman" as any,
      name: "Foreman" as any,
      description: "Orchestrator mode: plan, delegate, verify, and report",
      path: path as any,
      content,
      autoinvoke: false,
    })
  })
}
