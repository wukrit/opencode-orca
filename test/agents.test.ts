import { describe, expect, test } from "bun:test"
import { readOnlyAgentIds, registerAgents, registerSkill } from "../src/orca/agents.ts"
import type { OrcaContext, OrcaRegistration } from "../src/orca/context.ts"
import type { OrcaOptions } from "../src/orca/types.ts"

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
  const agentTransforms: Array<{
    callback: (editor: unknown) => void
    disposed: boolean
  }> = []
  const skillTransforms: Array<(editor: unknown) => void> = []
  let failNextUpdateFor: string | undefined

  const agentEditor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: (_id: string | undefined) => {},
    update: (id: string, update: (agent: FakeAgent) => void) => {
      if (failNextUpdateFor === id) {
        failNextUpdateFor = undefined
        throw new Error(`agent update failed: ${id}`)
      }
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
        const entry = { callback, disposed: false }
        agentTransforms.push(entry)
        return {
          dispose: async () => {
            entry.disposed = true
          },
        }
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
    ctx: ctx as unknown as OrcaContext,
    apply() {
      for (const entry of agentTransforms) {
        if (!entry.disposed) entry.callback(agentEditor)
      }
      for (const callback of skillTransforms) callback(skillEditor)
    },
    /** Make the next update of `id` throw, modelling a partial transform failure. */
    failNextUpdate(id: string) {
      failNextUpdateFor = id
    },
    agents,
    skills,
  }
}

function writableAgent(id: string): FakeAgent {
  return { id, name: id, permissions: [], mode: "subagent", hidden: false }
}

const ROSTER_IDS = ["orca-builder", "orca-general", "orca-reviewer", "orca-researcher"]

const BASE_ORCA_PERMISSIONS: Permission[] = [
  { action: "question", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "subagent", resource: "orca-*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "orca", effect: "allow" },
]

const READ_ONLY_SENTENCE =
  "You have no shell, write, edit, execute, or subagent capability. Read, search, and fetch only; report any needed change instead of attempting it."

function find(permissions: Permission[], action: string, resource: string): Permission | undefined {
  return permissions.find((permission) => permission.action === action && permission.resource === resource)
}

describe("registerAgents", () => {
  test("registers orca as a visible primary agent with the mode doctrine", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const orca = env.agents.get("orca")
    expect(orca).toBeDefined()
    if (!orca) return

    expect(orca.name).toBe("Orca")
    expect(orca.description).toBe("Orchestrator mode — plans, delegates, and verifies work")
    expect(orca.mode).toBe("primary")
    expect(orca.hidden).toBe(false)

    const instructions = orca.instructions
    expect(typeof instructions).toBe("object")
    if (typeof instructions === "object") {
      expect(instructions.selected).toContain("You are the Orca agent.")
      expect(instructions.selected).toContain("orca_dispatch")
      expect(instructions.selected).toContain("orca_verify")
      expect(instructions.selected).toContain("own planning and routing by deliverable")
      expect(instructions.selected).toContain("the same parallel wave, even if small")
      expect(instructions.selected).toContain("real data dependency or overlapping write scopes")
      expect(instructions.selected).toContain("configured maxOrders")
      expect(instructions.selected).toContain("plan-only request")
      expect(instructions.selected).toContain("without execution intent")
      expect(instructions.selected).toContain("needs-decision")
      expect(instructions.selected).toContain("resume that same child")
      expect(instructions.selected).toContain("do not re-plan it or spawn a duplicate")
      expect(instructions.selected).toContain(
        "only for a preference, scope or priority tradeoff, credential, budget, or authorization",
      )
      expect(instructions.selected).toContain("plain chat")
      expect(instructions.selected).toContain(
        "Load the `orca` skill with the skill tool when you need the full doctrine.",
      )
      expect(instructions.unselected).toContain("no longer the Orca agent")
      expect(instructions.unselected).toContain("Do not dispatch new work")
    }

    // Core prompt stays intact; the session model is inherited.
    expect(orca.system).toBeUndefined()
    expect(orca.model).toBeUndefined()

    expect(orca.permissions).toEqual(BASE_ORCA_PERMISSIONS)
  })

  test("registers the four roster agents as hidden subagents with the worker contract", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    expect([...env.agents.keys()].sort()).toEqual([...ROSTER_IDS, "orca"].sort())

    for (const id of ROSTER_IDS) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.mode).toBe("subagent")
      expect(agent.hidden).toBe(true)
      expect(typeof agent.instructions).toBe("string")
      if (typeof agent.instructions === "string") {
        expect(agent.instructions).toContain("You are a Orca worker.")
        expect(agent.instructions).toContain("Execute the brief as written")
        expect(agent.instructions).toContain("run the acceptance checks the brief gives you")
        expect(agent.instructions).toContain("material decision or ambiguity")
        expect(agent.instructions).toContain("never ask the user")
        expect(agent.instructions).toContain("resumed with the answer")
        expect(agent.instructions).toContain(
          "without restarting or duplicating it",
        )
        expect(agent.instructions).toContain(
          "status: done|blocked|needs-agent|needs-decision|needs-info|needs-review",
        )
        expect(agent.instructions).toContain("not pasted transcripts")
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
      expect(find(agent.permissions, "skill", "orca")).toEqual({
        action: "skill",
        resource: "orca",
        effect: "deny",
      })
    }
  })

  test("gives reviewer and researcher a deny-all baseline then read-only allows", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    for (const id of ["orca-reviewer", "orca-researcher"]) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })

      for (const action of ["read", "grep", "glob", "webfetch", "websearch"]) {
        expect(find(agent.permissions, action, "*")).toEqual({ action, resource: "*", effect: "allow" })
      }

      // No writer, shell, Code Mode execute, or nested-subagent grant.
      for (const action of ["write", "edit", "patch", "shell", "bash", "execute", "subagent"]) {
        expect(find(agent.permissions, action, "*")?.effect).not.toBe("allow")
      }
    }

    // Writers are not deny-all: their edit tools stay available.
    for (const id of ["orca-builder", "orca-general"]) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue
      expect(agent.permissions).toEqual([
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: "skill", resource: "orca", effect: "deny" },
      ])
    }
  })

  test("gives reviewer and researcher a no-write contract, writers the worker contract", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    for (const id of ["orca-reviewer", "orca-researcher"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Orca worker.")
    }

    for (const id of ["orca-builder", "orca-general"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).not.toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Orca worker.")
    }
  })

  test("registers custom defaultAgent and reviewerAgent ids without rewriting natives", async () => {
    const env = makeContext()
    const options: OrcaOptions = {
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
      { action: "skill", resource: "orca", effect: "deny" },
    ])
    expect(env.agents.get("acme-reviewer")?.permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    })
    // The canonical roster is still present for native per-id overrides.
    for (const id of ROSTER_IDS) expect(env.agents.has(id)).toBe(true)
  })

  test("grants the Orca agent exact subagent access to custom roster ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("orca")?.permissions ?? []
    const wildcardIndex = permissions.findIndex(
      (permission) => permission.action === "subagent" && permission.resource === "orca-*",
    )
    expect(wildcardIndex).toBeGreaterThanOrEqual(0)

    // Exact grants follow the existing orca-* allow, one per custom id.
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
    const sharedPermissions = shared.agents.get("orca")?.permissions ?? []
    expect(
      sharedPermissions.filter(
        (permission) => permission.action === "subagent" && permission.resource === "acme-general",
      ),
    ).toHaveLength(1)
  })

  test("does not duplicate grants for canonical defaultAgent and reviewerAgent ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "orca-general",
      reviewerAgent: "orca-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("orca")?.permissions ?? []
    expect(permissions).toEqual(BASE_ORCA_PERMISSIONS)
    for (const id of ["orca-general", "orca-reviewer"]) {
      expect(permissions.some((permission) => permission.resource === id)).toBe(false)
    }
  })
})

describe("read-only alias trust", () => {
  test("drops a custom reviewer alias when a later transform finds a writable agent with that name", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" })
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(true)

    // The id now belongs to a user-defined writable agent. Re-applying the
    // transform must recompute trust from what it actually registers, not keep
    // the stale alias.
    env.agents.set("acme-reviewer", writableAgent("acme-reviewer"))
    env.apply()

    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(false)
    expect(readOnlyAgentIds(env.ctx).has("orca-reviewer")).toBe(true)
    expect(env.agents.get("acme-reviewer")?.permissions).toEqual([])
  })

  test("does not seed stale aliases from a previous registration on the same context", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" })
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(true)

    env.agents.set("acme-reviewer", writableAgent("acme-reviewer"))
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" })

    // Replacement starts with no published trust, before its transform runs.
    expect(readOnlyAgentIds(env.ctx).size).toBe(0)

    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(false)
    expect(readOnlyAgentIds(env.ctx).has("orca-reviewer")).toBe(true)
  })

  test("invalidates trust when the registration that published it is disposed", async () => {
    const env = makeContext()
    const registrations: OrcaRegistration[] = []
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" }, registrations)
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(true)

    for (const registration of registrations) await registration.dispose()

    expect(readOnlyAgentIds(env.ctx).size).toBe(0)
    env.apply()
    expect(readOnlyAgentIds(env.ctx).size).toBe(0)
  })

  test("an old registration's disposal does not invalidate its replacement", async () => {
    const env = makeContext()
    const first: OrcaRegistration[] = []
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" }, first)
    env.apply()

    const second: OrcaRegistration[] = []
    await registerAgents(env.ctx, {})
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("orca-reviewer")).toBe(true)

    for (const registration of first) await registration.dispose()

    // The old handle belongs to the replaced trust object, not the current one.
    expect(readOnlyAgentIds(env.ctx).has("orca-reviewer")).toBe(true)
  })

  test("clears trust when a current transform fails partway through", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, { reviewerAgent: "acme-reviewer" })
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(true)

    env.failNextUpdate("orca-researcher")
    expect(() => env.apply()).toThrow("agent update failed: orca-researcher")

    expect(readOnlyAgentIds(env.ctx).size).toBe(0)

    // A later successful application recalculates trust rather than restoring
    // the old set; the alias already exists, so the transform does not claim it.
    env.apply()
    expect(readOnlyAgentIds(env.ctx).has("orca-reviewer")).toBe(true)
    expect(readOnlyAgentIds(env.ctx).has("acme-reviewer")).toBe(false)
  })
})

describe("registerSkill", () => {
  test("registers the orca skill with its bundled content", async () => {
    const env = makeContext()
    await registerSkill(env.ctx, {})
    env.apply()

    expect(env.skills).toHaveLength(1)
    const skill = env.skills[0]
    expect(skill).toBeDefined()
    if (!skill) return

    expect(skill.id).toBe("orca")
    expect(skill.name).toBe("Orca")
    expect(skill.description).toBe("Orchestrator mode: plan, delegate, verify, and report")
    expect(skill.autoinvoke).toBe(false)
    expect(skill.content).toContain("Orca")
    expect(skill.content).toContain("independently actionable")
    expect(skill.content).toContain("same parallel wave")
    expect(skill.content).toContain("configured `maxOrders`")
    expect(skill.content).toContain("plan-only request")
    expect(skill.content).toContain("Workers execute the brief")
    expect(skill.content).toContain("material decision or ambiguity")
    expect(skill.content).toContain("Resume the same child")
    expect(skill.content).toContain("needs-decision")
    expect(skill.content).toContain("Ask the user only for a preference")
    expect(skill.content).toContain("Do not repeat it in their briefs")
    expect(skill.content).toContain(
      "status: done | blocked | needs-agent | needs-decision | needs-info | needs-review",
    )
    expect(skill.path.startsWith("/")).toBe(true)
  })
})

/**
 * Pins the paired guidance the parent and skill both read. These are policy
 * assertions, not a simulation of model behavior: dispatch validation, the
 * maxOrders limit, and verification stay deterministic in their own suites.
 */
describe("parallel dispatch doctrine", () => {
  const scenarios = [
    {
      name: "dispatches every ready independent piece in the same wave, even when small",
      parent: [
        "independently actionable piece in the same parallel wave",
        "even if small",
        "spawn cost is not a reason to serialize",
      ],
      skill: [
        "independently actionable its own order in the same parallel wave",
        "even if small",
        "spawn cost is not a reason to serialize",
      ],
    },
    {
      name: "serializes only a real dependency or overlapping write scopes",
      parent: ["real data dependency or overlapping write scopes"],
      skill: ["real data dependency or overlapping", "write scopes", "a later wave"],
    },
    {
      name: "batches a ready set over maxOrders instead of raising the limit",
      parent: ["configured maxOrders", "more than one batch"],
      skill: ["configured `maxOrders`", "further batches", "never raise or bypass"],
    },
    {
      name: "keeps plan-only work to synthesis and research, never writer orders",
      parent: ["plan-only request", "independent research in parallel", "no writer orders without execution intent"],
      skill: ["plan-only request", "independent research in parallel", "never writer orders", "execution intent"],
    },
    {
      name: "starts explicit execution without a second approval",
      parent: ["explicitly asked for execution", "without another approval"],
      skill: ["explicitly asked for execution", "without another approval"],
    },
    {
      name: "gives workers shared context plus lane detail, not a transcript",
      parent: [
        "shared objective, constraints, decisions, interfaces, and facts",
        "deliverable, sources, and acceptance",
        "not a transcript",
      ],
      skill: [
        "shared objective, constraints, decisions, interfaces",
        "deliverable, sources, and acceptance",
        "another child's transcript",
      ],
    },
    {
      name: "does not invent, duplicate, or hold back an independent lane",
      parent: ["invent, duplicate, or hold back a lane"],
      skill: ["invent, duplicate, or hold back a lane"],
    },
    {
      name: "decides in-scope worker questions and resumes the same child",
      parent: ["needs-decision", "resume that same child", "do not re-plan it or spawn a duplicate"],
      skill: [
        "Workers execute the brief",
        "Resume the same child",
        "create a new order, re-plan the lane, or spawn a duplicate child",
      ],
    },
    {
      name: "asks the user only for preferences, tradeoffs, or authorization",
      parent: [
        "only for a preference, scope or priority tradeoff, credential, budget, or authorization",
      ],
      skill: [
        "Ask the user only for a preference, a scope or priority tradeoff, credentials, budget, or",
      ],
    },
  ] as const

  async function loadDoctrine(): Promise<{ selected: string; skill: string }> {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    await registerSkill(env.ctx, {})
    env.apply()

    const instructions = env.agents.get("orca")?.instructions
    const registered = env.skills.find((entry) => entry.id === "orca")
    if (typeof instructions !== "object" || !registered) {
      throw new Error("orca instructions and skill were not registered")
    }
    return { selected: instructions.selected, skill: registered.content }
  }

  for (const scenario of scenarios) {
    test(scenario.name, async () => {
      const { selected, skill } = await loadDoctrine()
      for (const phrase of scenario.parent) expect(selected).toContain(phrase)
      for (const phrase of scenario.skill) expect(skill).toContain(phrase)
    })
  }

  test("routes batched reads through Code Mode and keeps spawning workers direct", async () => {
    const { selected, skill } = await loadDoctrine()
    for (const text of [selected, skill]) {
      expect(text).toContain("existing conversation evidence")
      expect(text).toContain("orca_status")
      expect(text).toContain("search(")
      expect(text).toContain("exact")
      expect(text).toContain("invent a")
      expect(text).toContain("namespace, syntax, or filter")
      expect(text).toContain("even a read-only order")
      expect(text).toContain("orca_dispatch")
      expect(text).toContain("orca_verify")
    }
    // The skill names the native resume path and the unchanged read-only roster.
    expect(skill).toContain("subagent({ sessionID })")
    expect(skill).toContain("remain read-only")
    expect(skill).toContain("arbitrary scripts")
  })

  test("retires the old substantial-only default everywhere it was stated", async () => {
    const { selected, skill } = await loadDoctrine()
    expect(selected).not.toContain("parallelize only independent substantial pieces")
    expect(selected).not.toContain("one worker for coupled or small work")
    expect(skill).not.toContain("parallel only independent")
    expect(skill).not.toContain("Keep coupled or small changes in one order")
  })
})
