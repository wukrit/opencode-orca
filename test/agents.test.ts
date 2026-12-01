import { describe, expect, test } from "bun:test"
import { registerAgents, registerSkill } from "../src/foreman/agents.ts"
import type { ForemanContext } from "../src/foreman/context.ts"
import type { ForemanOptions } from "../src/foreman/types.ts"

type Effect = "allow" | "deny" | "ask"

interface Permission {
  action: string
  resource: string
  effect: Effect
}

interface FakeAgent {
  id: string
  name: string
  permissions: Permission[]
  mode: string
  hidden: boolean
  description?: string
  instructions?: string | { selected: string; unselected: string }
  system?: string
  model?: unknown
}

interface FakeSkill {
  id: string
  name: string
  description?: string
  autoinvoke?: boolean
  path: string
  content: string
}

function makeContext() {
  const agents = new Map<string, FakeAgent>()
  const skills: FakeSkill[] = []
  const agentTransforms: Array<(editor: unknown) => void> = []
  const skillTransforms: Array<(editor: unknown) => void> = []

  const agentEditor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: (_id: string | undefined) => {},
    update: (id: string, update: (agent: FakeAgent) => void) => {
      let agent = agents.get(id)
      if (!agent) {
        agent = { id, name: id, permissions: [], mode: "primary", hidden: false }
        agents.set(id, agent)
      }
      update(agent)
    },
    remove: (id: string) => {
      agents.delete(id)
    },
  }

  const skillEditor = {
    list: () => [...skills],
    get: (id: string) => skills.find((skill) => skill.id === id),
    add: (skill: FakeSkill) => {
      skills.push(skill)
    },
    update: (id: string, update: (skill: FakeSkill) => void) => {
      const skill = skills.find((item) => item.id === id)
      if (skill) update(skill)
    },
    remove: (id: string) => {
      const index = skills.findIndex((skill) => skill.id === id)
      if (index >= 0) skills.splice(index, 1)
    },
  }

  const ctx = {
    agent: {
      transform: async (callback: (editor: unknown) => void) => {
        agentTransforms.push(callback)
        return { dispose: async () => {} }
      },
    },
    skill: {
      transform: async (callback: (editor: unknown) => void) => {
        skillTransforms.push(callback)
        return { dispose: async () => {} }
      },
    },
  }

  return {
    ctx: ctx as unknown as ForemanContext,
    apply() {
      for (const callback of agentTransforms) callback(agentEditor)
      for (const callback of skillTransforms) callback(skillEditor)
    },
    agents,
    skills,
  }
}

const ROSTER_IDS = ["foreman-builder", "foreman-general", "foreman-reviewer", "foreman-researcher"]

const BASE_FOREMAN_PERMISSIONS: Permission[] = [
  { action: "question", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "subagent", resource: "foreman-*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "foreman", effect: "allow" },
]

const READ_ONLY_SENTENCE =
  "Shell commands must be read-only. Never use shell to modify files, install packages, change git state, or start background processes. If a check would modify anything, report it instead."

function find(permissions: Permission[], action: string, resource: string): Permission | undefined {
  return permissions.find((permission) => permission.action === action && permission.resource === resource)
}

describe("registerAgents", () => {
  test("registers foreman as a visible primary agent with the mode doctrine", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const foreman = env.agents.get("foreman")
    expect(foreman).toBeDefined()
    if (!foreman) return

    expect(foreman.name).toBe("Foreman")
    expect(foreman.description).toBe("Orchestrator mode — plans, delegates, and verifies work")
    expect(foreman.mode).toBe("primary")
    expect(foreman.hidden).toBe(false)

    const instructions = foreman.instructions
    expect(typeof instructions).toBe("object")
    if (typeof instructions === "object") {
      expect(instructions.selected).toContain("You are the Foreman agent.")
      expect(instructions.selected).toContain("foreman_dispatch")
      expect(instructions.selected).toContain("foreman_verify")
      expect(instructions.selected).toContain("plain chat")
      expect(instructions.selected).toContain(
        "Load the `foreman` skill with the skill tool when you need the full doctrine.",
      )
      expect(instructions.unselected).toContain("no longer the Foreman agent")
      expect(instructions.unselected).toContain("Do not dispatch new work")
    }

    // Core prompt stays intact; the session model is inherited.
    expect(foreman.system).toBeUndefined()
    expect(foreman.model).toBeUndefined()

    expect(foreman.permissions).toEqual(BASE_FOREMAN_PERMISSIONS)
  })

  test("registers the four roster agents as hidden subagents with the worker contract", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    expect([...env.agents.keys()].sort()).toEqual([...ROSTER_IDS, "foreman"].sort())

    for (const id of ROSTER_IDS) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.mode).toBe("subagent")
      expect(agent.hidden).toBe(true)
      expect(typeof agent.instructions).toBe("string")
      if (typeof agent.instructions === "string") {
        expect(agent.instructions).toContain("You are a Foreman worker.")
        expect(agent.instructions).toContain("status: done|blocked|needs-decision|needs-info|needs-review")
      }

      expect(agent.system).toBeUndefined()
      expect(agent.model).toBeUndefined()

      expect(find(agent.permissions, "question", "*")).toEqual({
        action: "question",
        resource: "*",
        effect: "deny",
      })
      expect(find(agent.permissions, "subagent", "*")).toEqual({
        action: "subagent",
        resource: "*",
        effect: "deny",
      })
      expect(find(agent.permissions, "skill", "foreman")).toEqual({
        action: "skill",
        resource: "foreman",
        effect: "deny",
      })
    }
  })

  test("gives reviewer and researcher a deny-all baseline then read-only allows", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    for (const id of ["foreman-reviewer", "foreman-researcher"]) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })

      for (const action of ["read", "grep", "glob", "webfetch", "websearch", "shell"]) {
        expect(find(agent.permissions, action, "*")).toEqual({ action, resource: "*", effect: "allow" })
      }

      // A writer tool is never granted.
      expect(find(agent.permissions, "edit", "*")).toBeUndefined()
    }

    // Writers are not deny-all: their edit tools stay available.
    for (const id of ["foreman-builder", "foreman-general"]) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue
      expect(agent.permissions).toEqual([
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: "skill", resource: "foreman", effect: "deny" },
      ])
    }
  })

  test("gives reviewer and researcher a read-only shell contract, writers the worker contract", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    for (const id of ["foreman-reviewer", "foreman-researcher"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Foreman worker.")
    }

    for (const id of ["foreman-builder", "foreman-general"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).not.toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Foreman worker.")
    }
  })

  test("registers custom defaultAgent and reviewerAgent ids without rewriting natives", async () => {
    const env = makeContext()
    const options: ForemanOptions = {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-reviewer",
    }
    await registerAgents(env.ctx, options)
    env.apply()

    expect(env.agents.get("acme-general")?.mode).toBe("subagent")
    expect(env.agents.get("acme-general")?.hidden).toBe(true)
    expect(env.agents.get("acme-general")?.permissions).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
      { action: "skill", resource: "foreman", effect: "deny" },
    ])
    expect(env.agents.get("acme-reviewer")?.permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    })
    // The canonical roster is still present for native per-id overrides.
    for (const id of ROSTER_IDS) expect(env.agents.has(id)).toBe(true)
  })

  test("grants the Foreman agent exact subagent access to custom roster ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("foreman")?.permissions ?? []
    const wildcardIndex = permissions.findIndex(
      (permission) => permission.action === "subagent" && permission.resource === "foreman-*",
    )
    expect(wildcardIndex).toBeGreaterThanOrEqual(0)

    // Exact grants follow the existing foreman-* allow, one per custom id.
    expect(permissions[wildcardIndex + 1]).toEqual({
      action: "subagent",
      resource: "acme-general",
      effect: "allow",
    })
    expect(permissions[wildcardIndex + 2]).toEqual({
      action: "subagent",
      resource: "acme-reviewer",
      effect: "allow",
    })

    // Custom ids are not granted twice when both options name the same agent.
    const shared = makeContext()
    await registerAgents(shared.ctx, {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-general",
    })
    shared.apply()
    const sharedPermissions = shared.agents.get("foreman")?.permissions ?? []
    expect(
      sharedPermissions.filter(
        (permission) => permission.action === "subagent" && permission.resource === "acme-general",
      ),
    ).toHaveLength(1)
  })

  test("does not duplicate grants for canonical defaultAgent and reviewerAgent ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "foreman-general",
      reviewerAgent: "foreman-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("foreman")?.permissions ?? []
    expect(permissions).toEqual(BASE_FOREMAN_PERMISSIONS)
    for (const id of ["foreman-general", "foreman-reviewer"]) {
      expect(permissions.some((permission) => permission.resource === id)).toBe(false)
    }
  })
})

describe("registerSkill", () => {
  test("registers the foreman skill with its bundled content", async () => {
    const env = makeContext()
    await registerSkill(env.ctx, {})
    env.apply()

    expect(env.skills).toHaveLength(1)
    const skill = env.skills[0]
    expect(skill).toBeDefined()
    if (!skill) return

    expect(skill.id).toBe("foreman")
    expect(skill.name).toBe("Foreman")
    expect(skill.description).toBe("Orchestrator mode: plan, delegate, verify, and report")
    expect(skill.autoinvoke).toBe(false)
    expect(skill.content).toContain("Foreman")
    expect(skill.path.startsWith("/")).toBe(true)
  })
})
