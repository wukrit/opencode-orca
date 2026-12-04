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
      const index = skills.findIndex((item) => item.id === id)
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
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "orca", effect: "allow" },
]

const BASE_COORDINATOR_PERMISSIONS: Permission[] = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  ...ROSTER_IDS.map((id): Permission => ({ action: "subagent", resource: id, effect: "allow" })),
  { action: "shell", resource: "*", effect: "allow" },
  { action: "skill", resource: "orca", effect: "allow" },
]

const READ_ONLY_SENTENCE =
  "You have no shell, write, edit, execute, or subagent capability. Read, search, and fetch only; report any needed change instead of attempting it."

function find(permissions: Permission[], action: string, resource: string): Permission | undefined {
  return permissions.find((permission) => permission.action === action && permission.resource === resource)
}

describe("registerAgents", () => {
  test("registers orca as a visible primary agent with routing doctrine", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const orca = env.agents.get("orca")
    expect(orca).toBeDefined()
    if (!orca) return

    expect(orca.name).toBe("Orca")
    expect(orca.description).toBe("Route, do coherent work, or delegate a mission")
    expect(orca.mode).toBe("primary")
    expect(orca.hidden).toBe(false)

    const instructions = orca.instructions
    expect(typeof instructions).toBe("object")
    if (typeof instructions === "object") {
      expect(instructions.selected).toContain("You are the Orca agent")
      expect(instructions.selected).toContain(
        "Route each request: answer, plan, do it yourself, or delegate with orca_delegate",
      )
      expect(instructions.selected).toContain("answer/plan only yourself")
      expect(instructions.selected).toContain(
        "Decide by decomposability and review, not by file count",
      )
      expect(instructions.selected).toContain(
        "do it yourself for one coherent piece finishable this turn without investigation",
      )
      expect(instructions.selected).toContain(
        "delegate independent checkable pieces, investigation, long work, or review",
      )
      expect(instructions.selected).toContain("delegate with orca_delegate")
      expect(instructions.selected).toContain("agreeing scope once if unclear")
      expect(instructions.selected).toContain("self-contained brief")
      expect(instructions.selected).toContain("Run the check")
      expect(instructions.selected).toContain("never call it verified in the orca_verify sense")
      expect(instructions.selected).toContain(
        "commit, push, delete, install, external send); if none, say so, do not infer it",
      )
      expect(instructions.selected).toContain("One mission per independent objective")
      expect(instructions.selected).toContain("Never monitor or poll missions")
      expect(instructions.selected).toContain(
        "restate question/options without [orca] or ids",
      )
      expect(instructions.selected).toContain("pass the chosen option's full text to orca_answer")
      expect(instructions.selected).toContain("report outcome and summary without ids")
      expect(instructions.selected).toContain(
        "woken only by a decision, a stalled or failed notice, or the final",
      )
      expect(instructions.selected).toContain(
        "Stalled/failed: tell the human; to continue, call orca_resume({ missionID, note })",
      )
      expect(instructions.selected).toContain("orca_status via Code Mode only when asked")
      expect(instructions.selected).toContain("Do not launch subagents or call orca_dispatch")
      expect(instructions.selected).toContain(
        "orca_verify({ runID }) only for a legacy run rooted at your own session",
      )
      expect(instructions.selected).not.toContain("orca_dispatch or orca_verify")
      expect(instructions.selected).not.toContain("few-file")
      expect(instructions.selected).not.toContain("Agree the scope, then")
      expect(instructions.selected).toContain(
        "Load the `orca` skill for full doctrine.",
      )
      expect(instructions.unselected).toContain("no longer the Orca agent")
      expect(instructions.unselected).toContain("Do not start new missions")
      expect(instructions.unselected).toContain("native subagent view")
    }

    // Core prompt stays intact; the session model is inherited.
    expect(orca.system).toBeUndefined()
    expect(orca.model).toBeUndefined()

    expect(orca.permissions).toEqual(BASE_ORCA_PERMISSIONS)
  })

  test("the main agent may edit directly but cannot launch subagents", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const permissions = env.agents.get("orca")?.permissions ?? []
    expect(find(permissions, "edit", "*")).toBeUndefined()
    expect(find(permissions, "subagent", "*")).toEqual({
      action: "subagent",
      resource: "*",
      effect: "deny",
    })
    expect(permissions.filter((permission) => permission.action === "subagent")).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
    ])
  })

  test("registers the hidden coordinator with a mission contract and no human tools", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const coordinator = env.agents.get("orca-coordinator")
    expect(coordinator).toBeDefined()
    if (!coordinator) return

    expect(coordinator.name).toBe("Orca Coordinator")
    expect(coordinator.mode).toBe("all")
    expect(coordinator.hidden).toBe(true)

    const instructions = coordinator.instructions
    expect(typeof instructions).toBe("string")
    if (typeof instructions === "string") {
      expect(instructions).toContain("You are the Orca coordinator")
      expect(instructions).toContain("no human")
      expect(instructions).toContain("Plan; dispatch by independence")
      expect(instructions).toContain(
        "sequential/shared-context work is one orca-general, not a split",
      )
      expect(instructions).toContain(
        "split only pieces with no shared context and disjoint write scopes",
      )
      expect(instructions).toContain("max four write orders per wave")
      expect(instructions).toContain("at most maxOrders/call")
      expect(instructions).toContain("hard cap")
      expect(instructions).toContain("end your turn and wait")
      expect(instructions).toContain("do not poll")
      expect(instructions).toContain("needs-decision")
      expect(instructions).toContain(
        "subagent({ agent, description, prompt, sessionID: childSessionID })",
      )
      expect(instructions).toContain("using its dispatch agent and childSessionID")
      expect(instructions).toContain("with answer")
      expect(instructions).toContain("Verify each run: orca_verify({ runID })")
      expect(instructions).toContain(
        "orca_escalate({ kind: 'decision', question, options })",
      )
      expect(instructions).toContain("five options max")
      expect(instructions).toContain("ask once")
      expect(instructions).toContain("anything unblocked")
      expect(instructions).toContain("Never idle")
      expect(instructions).toContain(
        "exactly one orca_escalate({ kind: 'final', outcome, summary })",
      )
      expect(instructions).toContain(
        "verified only if no run blocks and a write run verified",
      )
      expect(instructions).toContain("No work-file edits")
      expect(instructions).toContain("non-Orca agents")
      expect(instructions).toContain("human questions")
      expect(instructions).toContain("shell read-only")
      expect(instructions).toContain("changes via workers")
      expect(instructions).toContain(
        "tools.orca.fanout({ orders }) for read-only research/review may go wider",
      )
      expect(instructions).toContain("writes use orca_dispatch")
      expect(instructions).not.toContain("workers are cheap")
      expect(instructions).not.toContain("Give each worker")
    }

    expect(coordinator.system).toBeUndefined()
    expect(coordinator.model).toBeUndefined()
    expect(coordinator.permissions).toEqual(BASE_COORDINATOR_PERMISSIONS)
  })

  test("the coordinator can launch orca workers but cannot edit or ask the human", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    const permissions = env.agents.get("orca-coordinator")?.permissions ?? []
    for (const id of ROSTER_IDS) {
      expect(find(permissions, "subagent", id)).toEqual({
        action: "subagent",
        resource: id,
        effect: "allow",
      })
    }
    expect(find(permissions, "subagent", "orca-*")).toBeUndefined()
    expect(find(permissions, "subagent", "orca-coordinator")).toBeUndefined()
    expect(
      permissions.some(
        (permission) =>
          permission.action === "subagent" &&
          permission.effect === "allow" &&
          permission.resource === "orca-coordinator",
      ),
    ).toBe(false)
    expect(find(permissions, "edit", "*")).toEqual({
      action: "edit",
      resource: "*",
      effect: "deny",
    })
    expect(find(permissions, "question", "*")).toEqual({
      action: "question",
      resource: "*",
      effect: "deny",
    })
  })

  test("registers orca, the coordinator, and four roster agents as hidden subagents", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    expect([...env.agents.keys()].sort()).toEqual(
      [...ROSTER_IDS, "orca", "orca-coordinator"].sort(),
    )

    for (const id of ROSTER_IDS) {
      const agent = env.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.mode).toBe("subagent")
      expect(agent.hidden).toBe(true)
      expect(typeof agent.instructions).toBe("string")
      if (typeof agent.instructions === "string") {
        const readOnly = id === "orca-reviewer" || id === "orca-researcher"
        expect(agent.instructions).toContain(
          readOnly ? "You are a Orca read-only worker." : "You are a Orca worker.",
        )
        expect(agent.instructions).toContain("Execute the brief as written")
        expect(agent.instructions).toContain("material decision or ambiguity")
        expect(agent.instructions).toContain("never ask the user")
        expect(agent.instructions).toContain("Your parent coordinator is your only contact")
        expect(agent.instructions).toContain(
          "status: done|blocked|needs-agent|needs-decision|needs-info|needs-review",
        )
        expect(agent.instructions).toContain("not pasted transcripts")
        if (!readOnly) {
          expect(agent.instructions).toContain("run the brief's acceptance checks")
          expect(agent.instructions).toContain("resumed with the answer")
          expect(agent.instructions).toContain("without restarting or duplicating the work")
        }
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

  test("gives reviewer and researcher a dedicated no-write contract, writers the worker contract", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    for (const id of ["orca-reviewer", "orca-researcher"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Orca read-only worker.")
      expect(instructions).toContain("Never put file contents, paths, secrets, or repository data into a URL, query, or search term")
      expect(instructions).toContain("fetch public sources only")
      expect(instructions).not.toContain("Routine implementation, test, and tool choices")
      expect(instructions).not.toContain("Do not start background processes")
      expect(instructions).toContain(
        "status: done|blocked|needs-agent|needs-decision|needs-info|needs-review",
      )
    }

    for (const id of ["orca-builder", "orca-general"]) {
      const instructions = env.agents.get(id)?.instructions
      expect(typeof instructions).toBe("string")
      if (typeof instructions !== "string") continue
      expect(instructions).not.toContain(READ_ONLY_SENTENCE)
      expect(instructions).toContain("You are a Orca worker.")
      expect(instructions).toContain(
        "No commit, push, delete, install, or external send unless the brief explicitly allows that exact action",
      )
    }
  })

  test("publishes the roster descriptions, including authorized commits", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    env.apply()

    expect(env.agents.get("orca-builder")?.description).toBe(
      "Edits one or two files and runs their checks.",
    )
    expect(env.agents.get("orca-general")?.description).toBe(
      "Multi-step work across three or more files; commits only when authorized.",
    )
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

  test("grants the coordinator exact subagent access to custom roster ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("orca-coordinator")?.permissions ?? []
    const shellIndex = permissions.findIndex(
      (permission) => permission.action === "shell" && permission.resource === "*",
    )
    expect(shellIndex).toBeGreaterThan(0)

    // Exact custom grants sit before the shell, one per custom id.
    expect(permissions[shellIndex - 2]).toEqual({
      action: "subagent",
      resource: "acme-general",
      effect: "allow",
    })
    expect(permissions[shellIndex - 1]).toEqual({
      action: "subagent",
      resource: "acme-reviewer",
      effect: "allow",
    })
    expect(find(permissions, "subagent", "orca-*")).toBeUndefined()
    expect(find(permissions, "subagent", "orca-coordinator")).toBeUndefined()

    // Custom ids are not granted twice when both options name the same agent.
    const shared = makeContext()
    await registerAgents(shared.ctx, {
      defaultAgent: "acme-general",
      reviewerAgent: "acme-general",
    })
    shared.apply()
    const sharedPermissions = shared.agents.get("orca-coordinator")?.permissions ?? []
    expect(
      sharedPermissions.filter(
        (permission) => permission.action === "subagent" && permission.resource === "acme-general",
      ),
    ).toHaveLength(1)

    // The main agent never gains a worker grant.
    const mainPermissions = env.agents.get("orca")?.permissions ?? []
    expect(mainPermissions.some((permission) => permission.action === "subagent" && permission.effect === "allow")).toBe(false)
  })

  test("does not duplicate grants for canonical defaultAgent and reviewerAgent ids", async () => {
    const env = makeContext()
    await registerAgents(env.ctx, {
      defaultAgent: "orca-general",
      reviewerAgent: "orca-reviewer",
    })
    env.apply()

    const permissions = env.agents.get("orca-coordinator")?.permissions ?? []
    expect(permissions).toEqual(BASE_COORDINATOR_PERMISSIONS)
    for (const id of ["orca-general", "orca-reviewer"]) {
      expect(permissions.filter((permission) => permission.resource === id)).toHaveLength(1)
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
  test("registers the orca skill with both role sections", async () => {
    const env = makeContext()
    await registerSkill(env.ctx, {})
    env.apply()

    expect(env.skills).toHaveLength(1)
    const skill = env.skills[0]
    expect(skill).toBeDefined()
    if (!skill) return

    expect(skill.id).toBe("orca")
    expect(skill.name).toBe("Orca")
    expect(skill.description).toBe("Orca doctrine for main and coordinator roles")
    expect(skill.autoinvoke).toBe(false)
    expect(skill.content).toContain("## Main session")
    expect(skill.content).toContain("## Mission coordinator")
    expect(skill.content).toContain("Do it yourself")
    expect(skill.content).toContain("orca_delegate")
    expect(skill.content).toContain("orca_escalate")
    expect(skill.content).toContain("status: done | blocked | needs-agent | needs-decision | needs-info | needs-review")
    expect(skill.path.startsWith("/")).toBe(true)
  })
})

/**
 * Pins the routing and role policy the main and coordinator both read. These are
 * policy assertions, not a simulation of model behavior: dispatch validation,
 * the maxOrders limit, and verification stay deterministic in their own suites.
 */
describe("routing and delegation doctrine", () => {
  async function loadDoctrine(): Promise<{
    selected: string
    unselected: string
    coordinator: string
    skill: string
  }> {
    const env = makeContext()
    await registerAgents(env.ctx, {})
    await registerSkill(env.ctx, {})
    env.apply()

    const instructions = env.agents.get("orca")?.instructions
    const coordinator = env.agents.get("orca-coordinator")?.instructions
    const registered = env.skills.find((entry) => entry.id === "orca")
    if (
      typeof instructions !== "object" ||
      typeof coordinator !== "string" ||
      !registered
    ) {
      throw new Error("orca instructions and skill were not registered")
    }
    return {
      selected: instructions.selected,
      unselected: instructions.unselected,
      coordinator,
      skill: registered.content,
    }
  }

  test("uses the same decomposability rule for direct work or a mission", async () => {
    const { selected, skill } = await loadDoctrine()
    const normalize = (text: string) =>
      text.replace(/\s+/g, " ").replace(/\*\*/g, "").toLowerCase()
    for (const text of [selected, skill]) {
      expect(normalize(text)).toContain("not by file count")
      expect(normalize(text)).toContain("delegate")
      expect(normalize(text)).not.toContain("when unsure")
      expect(normalize(text)).not.toContain("few-file")
      expect(normalize(text)).toMatch(/run the (relevant )?check/)
    }
    expect(normalize(selected)).toContain(
      "do it yourself for one coherent piece finishable this turn without investigation",
    )
    expect(normalize(selected)).toContain(
      "delegate independent checkable pieces, investigation, long work, or review",
    )
    expect(normalize(skill)).toContain(
      "do it yourself when the work is one coherent piece",
    )
    expect(normalize(skill)).toContain("delegate a mission")
    expect(normalize(selected)).toContain("agreeing scope once if unclear")
    expect(normalize(skill)).toContain("if the ask is unclear, agree the scope once")
  })

  test("plan-only work uses neither direct execution nor a mission", async () => {
    const { selected, skill } = await loadDoctrine()
    expect(selected).toContain("plan only")
    expect(selected).toContain("answer/plan only yourself")
    expect(skill).toContain("Plan only")
    expect(skill).toContain("Do not delegate")
  })

  test("sequential or shared-context work goes to one general worker", async () => {
    const { coordinator, skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(coordinator).toContain(
      "sequential/shared-context work is one orca-general, not a split",
    )
    expect(normalized).toContain(
      "Sequential or shared-context work goes to one general worker (`orca-general`) rather than a split",
    )
    expect(normalized).toContain("even when it covers several files")
    expect(normalized).toContain("Independent read-only research or review may fan out wider")
    expect(coordinator).toContain("tools.orca.fanout({ orders }) for read-only research/review may go wider")
    expect(coordinator).toContain("late children are normal worker reports")
    expect(coordinator).toContain("re-collect")
  })

  test("independent pieces split only within the write-wave and maxOrders caps", async () => {
    const { coordinator, skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(coordinator).toContain(
      "split only pieces with no shared context and disjoint write scopes",
    )
    expect(coordinator).toContain("max four write orders per wave")
    expect(coordinator).toContain("hard cap")
    expect(normalized).toContain(
      "Split only pieces that share no context and have disjoint write scopes",
    )
    expect(normalized).toContain("at most three to four write orders in one wave")
    expect(normalized).toContain("`maxOrders` stays a hard cap: never raise or bypass it")
  })

  test("a trivial coherent task stays direct; decomposable or review-worthy work delegates", async () => {
    const { selected, skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(selected).toContain(
      "do it yourself for one coherent piece finishable this turn without investigation",
    )
    expect(selected).toContain(
      "delegate independent checkable pieces, investigation, long work, or review",
    )
    expect(normalized).toContain(
      "Do it yourself when the work is one coherent piece you can finish in this turn without investigation",
    )
    expect(normalized).toContain("a concrete one-read test")
    expect(normalized).toContain(
      '"At most three files" is only a size guard, never the routing criterion',
    )
    expect(normalized).toContain(
      "decomposes into independent, checkable pieces, needs investigation, is long-running, or needs independent review",
    )
  })

  test("acceptance checks must stay true after later steps", async () => {
    const { skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(normalized).toContain("keep them true after later steps")
    expect(normalized).toContain("no point-in-time conditions")
    expect(normalized).toContain("HEAD~1 is X")
    expect(normalized).toContain("config still points at the old path")
    expect(normalized).toContain("a verified final re-runs every run's checks")
  })

  test("retired availability and cheap-worker wording is gone", async () => {
    const { selected, unselected, coordinator, skill } = await loadDoctrine()
    for (const text of [selected, unselected, coordinator, skill]) {
      expect(text).not.toContain("every ready")
      expect(text).not.toContain("independently actionable")
      expect(text).not.toContain("workers are cheap")
      expect(text).not.toContain("even if small")
      expect(text).not.toContain("dispatch every ready independent piece")
      expect(text).not.toContain("serialise")
      expect(text).not.toContain("never serialize")
      expect(text).not.toContain("split by availability")
    }
  })

  test("keeps the always-on instructions inside their length budgets", async () => {
    const { selected, coordinator } = await loadDoctrine()
    expect(selected.length).toBeLessThanOrEqual(1300)
    expect(coordinator.length).toBeLessThanOrEqual(1100)
  })

  test("the coordinator splits by independence, caps write waves and never polls", async () => {
    const { coordinator } = await loadDoctrine()
    expect(coordinator).toContain(
      "sequential/shared-context work is one orca-general, not a split",
    )
    expect(coordinator).toContain(
      "split only pieces with no shared context and disjoint write scopes",
    )
    expect(coordinator).toContain("max four write orders per wave")
    expect(coordinator).toContain("at most maxOrders/call")
    expect(coordinator).toContain("hard cap")
    expect(coordinator).toContain("end your turn and wait")
    expect(coordinator).toContain("do not poll")
    expect(coordinator).not.toContain("dispatch every ready independent piece")
    expect(coordinator).not.toContain("workers are cheap")
    expect(coordinator).not.toContain("Give each worker")
  })

  test("the coordinator names the exact resume, verify, decision and final calls", async () => {
    const { coordinator, skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(coordinator).toContain(
      "subagent({ agent, description, prompt, sessionID: childSessionID })",
    )
    expect(coordinator).toContain("using its dispatch agent and childSessionID")
    expect(coordinator).toContain("with answer")
    expect(normalized).toContain(
      "using the `agent` and `childSessionID` from the dispatch output",
    )
    expect(coordinator).toContain("Verify each run: orca_verify({ runID })")
    expect(coordinator).toContain(
      "orca_escalate({ kind: 'decision', question, options })",
    )
    expect(coordinator).toContain("five options max")
    expect(coordinator).toContain(
      "exactly one orca_escalate({ kind: 'final', outcome, summary })",
    )
    expect(coordinator).toContain("verified only if no run blocks and a write run verified")
    expect(coordinator).toContain(
      "preference, scope/priority tradeoff, credential, budget, authorization",
    )
    expect(coordinator).toContain("ask once")
    expect(coordinator).toContain("anything unblocked")
    expect(coordinator).toContain("Never idle")
    expect(coordinator).toContain(
      "tools.orca.fanout({ orders }) for read-only research/review may go wider",
    )
  })

  test("the skill states the three layers and every wake-up path", async () => {
    const { skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(skill).toContain("Orca has three layers")
    expect(skill).not.toContain("Orca has two roles")
    expect(normalized).toContain(
      "woken only by a human-only decision, a stalled or failed mission notice, or the mission's final report",
    )
    expect(skill).toContain("tools.orca.status({})")
    expect(skill).toContain("with no input")
    expect(normalized).toContain("Eight tools")
    expect(normalized).toContain("tools.orca.fanout({ orders })")
    expect(skill).toContain("orca_resume")
    expect(normalized).toContain(
      "You may call `orca_verify({ runID })` only for a legacy run rooted at your own session",
    )
  })

  test("the skill documents read-only fan-out and its verification boundary", async () => {
    const { skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(normalized).toContain("tools.orca.fanout({ orders })")
    expect(normalized).toContain("tools.orca.fanout({ collect: runID, waitMs? })")
    expect(normalized).toContain("with `agent` either `orca-reviewer` or `orca-researcher`")
    expect(normalized).toContain("there are no `files` and no `acceptance`")
    expect(normalized).toContain("tracked as a normal run")
    expect(normalized).toContain(
      "neither count toward nor block a `verified` final",
    )
    expect(normalized).toContain(
      "never replaces `orca_dispatch` for anything that writes",
    )
  })

  test("the skill documents composition, at-least-once delivery and missing-footers", async () => {
    const { skill } = await loadDoctrine()
    const normalized = skill.replace(/\*\*/g, "").replace(/\s+/g, " ")
    expect(normalized).toContain("composes `goal`, `files`, and `acceptance`")
    expect(normalized).toContain("forwarded and need not be repeated")
    expect(normalized).toContain("at-least-once")
    expect(normalized).toContain("final only once")
    expect(normalized).toContain(
      "A report missing the footer below is `needs-review`, not `done`",
    )
    expect(normalized).toContain("ledger stage alone does not prove a worker finished")
    expect(normalized).toContain("call `orca_resume({ missionID, note })`")
  })

  test("the skill keeps the worker footer contract unchanged", async () => {
    const { skill } = await loadDoctrine()
    expect(skill).toContain(
      "status: done | blocked | needs-agent | needs-decision | needs-info | needs-review",
    )
    expect(skill).toContain("summary: one line")
    expect(skill).toContain("files: path (added|modified|deleted), one per line")
    expect(skill).toContain("checks: command — passed|failed, one per line")
    expect(skill).toContain("followups: anything outside the ask, file:line")
    expect(skill).toContain("decision: question | option 1 | option 2 | recommendation")
  })

  test("the skill keeps verification meanings and exact-action boundaries explicit", async () => {
    const { skill } = await loadDoctrine()
    for (const phrase of ["`verified`", "`unverified`", "`failed`", "unattributed"]) {
      expect(skill).toContain(phrase)
    }
    expect(skill).toContain("No commit, push, delete, install, or external send unless the brief explicitly allows")
    expect(skill).toContain("that exact action")
  })

  test("retires the old main-never-edits and main-dispatch doctrine", async () => {
    const { selected, coordinator, skill } = await loadDoctrine()
    expect(selected).not.toContain("Do not edit work files")
    expect(selected).not.toContain("Start every worker")
    expect(selected).not.toContain("few-file")
    expect(selected).not.toContain("when unsure")
    expect(coordinator).toContain("No work-file edits")
    expect(skill).not.toContain("Every change to the work goes to a subagent")
    expect(skill).not.toContain("You may not edit or write the work")
    expect(skill).not.toContain("Orca is a primary agent. The user selects it like Build or Plan")
  })
})
