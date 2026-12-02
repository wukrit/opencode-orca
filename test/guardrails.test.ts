/**
 * Code Mode readiness contracts for the real Orca registrations.
 *
 * These tests register the production agents, skill and tools against a small fake
 * host. They pin three boundaries:
 *
 * 1. `orca_dispatch` and `orca_verify` stay direct-only (`options.codemode === false`),
 *    while the separate read-only `orca_status` is the one tool enabled in Code Mode.
 *    Batched reads of existing run and child state go through status; it never starts
 *    or steers a worker, and dispatch/verify must not be folded into it.
 * 2. Every `execute` guard rejects an agent other than `orca` (and a child session),
 *    before any run is created or modified.
 * 3. Reviewer and researcher get a deny-all baseline plus only read/search/web
 *    allows, with no write, edit, shell, Code Mode execute or subagent grant.
 *    Builder and general keep their writing/tool capabilities.
 *
 * Diagnostics are opt-in and passive; enabling them must not change which agents,
 * skills or tools are registered, nor any agent permission.
 *
 * The permission shape is the one in `@opencode/plugin` 2.4.3 `Agent.Info`:
 * an array of `{ action, resource, effect }` with `effect` in `allow|deny|ask`.
 */

import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/plugin"
import { Effect, Schema } from "effect"
import { registerAgents, registerSkill } from "../src/orca/agents.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import { configureDiagnostics } from "../src/orca/diagnostics.ts"
import { registerDispatch } from "../src/orca/dispatch.ts"
import { StorageLedger } from "../src/orca/ledger.ts"
import { registerStatus } from "../src/orca/status.ts"
import { registerVerify } from "../src/orca/verify.ts"
import type { OrcaOptions, StorageLike } from "../src/orca/types.ts"

type Effect = "allow" | "deny" | "ask"

interface Permission {
  action: string
  resource: string
  effect: Effect
}

interface RegisteredAgent {
  id: string
  name: string
  description?: string
  mode: "primary" | "subagent" | "all"
  hidden: boolean
  permissions: Permission[]
  instructions?: string | { selected: string; unselected: string }
  system?: string
  model?: unknown
}

interface RegisteredSkill {
  id: string
  name: string
  description?: string
  autoinvoke?: boolean
  path: string
  content: string
}

interface RegisteredTool {
  name: string
  description: string
  input: unknown
  output?: unknown
  options?: { codemode?: boolean | object; [key: string]: unknown }
  execute: (input: unknown, context: unknown) => Promise<unknown>
}

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, unknown>()

  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value)
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: { key: string; value: unknown }[]
    next?: string
  }> {
    const limit = options.limit ?? 200
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(options.prefix))
      .filter((key) => options.after === undefined || key > options.after)
      .sort()
    const page = keys.slice(0, limit)
    const last = page[page.length - 1]
    return {
      entries: page.map((key) => ({ key, value: this.values.get(key) })),
      ...(keys.length > page.length && last !== undefined ? { next: last } : {}),
    }
  }
}

interface Harness {
  ctx: OrcaContext
  agents: Map<string, RegisteredAgent>
  tools: Map<string, RegisteredTool>
  skills: RegisteredSkill[]
  storage: MemoryStorage
  session: { parentID?: string }
}

/**
 * Build a fake host that applies agent/skill/tool transforms immediately, mirroring
 * the real `Agent.Info` permission array. Only the tool execute context needs faking
 * for the guard tests.
 */
function makeHarness(seed: Record<string, Partial<RegisteredAgent>> = {}): Harness {
  const agents = new Map<string, RegisteredAgent>()
  const tools = new Map<string, RegisteredTool>()
  const skills: RegisteredSkill[] = []
  const storage = new MemoryStorage()
  const session: { parentID?: string } = {}

  // Pre-existing native/custom agents that the plugin must not rewrite.
  for (const [id, agent] of Object.entries(seed)) {
    agents.set(id, {
      id,
      name: id,
      permissions: [],
      mode: "subagent",
      hidden: false,
      ...agent,
    })
  }

  const agentEditor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: (_id: string | undefined) => {},
    update: (id: string, update: (agent: RegisteredAgent) => void) => {
      let agent = agents.get(id)
      if (!agent) {
        agent = {
          id,
          name: id,
          permissions: [],
          mode: "primary",
          hidden: false,
        }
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
    add: (skill: RegisteredSkill) => {
      skills.push(skill)
    },
    update: (id: string, update: (skill: RegisteredSkill) => void) => {
      const skill = skills.find((entry) => entry.id === id)
      if (skill) update(skill)
    },
    remove: (id: string) => {
      const index = skills.findIndex((skill) => skill.id === id)
      if (index >= 0) skills.splice(index, 1)
    },
  }

  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: (_namespace: { name: string; description: string }) => {},
    add: (tool: RegisteredTool) => {
      // Mirror the host's effective registry id for a namespaced tool.
      const namespace = tool.options?.namespace
      const name =
        typeof namespace === "string"
          ? `${namespace.replaceAll(".", "_")}_${tool.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
          : tool.name
      tools.set(name, { ...tool, name })
    },
    update: (id: string, update: (tool: RegisteredTool) => void) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
    remove: (id: string) => {
      tools.delete(id)
    },
  }

  const ctx = {
    agent: {
      transform: async (callback: (editor: unknown) => void) => {
        callback(agentEditor)
        return { dispose: async () => {} }
      },
    },
    skill: {
      transform: async (callback: (editor: unknown) => void) => {
        callback(skillEditor)
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback(toolEditor)
        return { dispose: async () => {} }
      },
    },
    storage,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
      }),
    },
    vcs: {
      status: async () => ({ data: [] }),
      diff: async () => ({ data: [] }),
      get: async () => ({ data: { provider: "git" } }),
    },
    worktree: {
      list: async () => ({ data: [] }),
    },
    location: {
      directory: process.cwd(),
      project: { id: "project_guardrails", canonical: process.cwd(), directory: process.cwd() },
    },
  }

  return {
    ctx: ctx as unknown as OrcaContext,
    agents,
    tools,
    skills,
    storage,
    session,
  }
}

/** Register everything production registers, through the real registration functions. */
async function registerAll(
  options: OrcaOptions = {},
  diagnostics?: { enabled?: boolean },
  seed?: Record<string, Partial<RegisteredAgent>>,
): Promise<Harness> {
  const harness = makeHarness(seed)
  configureDiagnostics(harness.ctx, diagnostics ?? {})
  const registered = await registerAgents(harness.ctx, options)
  // Five canonical registrations, plus any custom alias registration created.
  expect(registered).toBeGreaterThanOrEqual(5)
  await registerSkill(harness.ctx, options)
  const store = new StorageLedger(harness.ctx.storage as unknown as StorageLike)
  await registerDispatch(harness.ctx, store, options)
  await registerVerify(harness.ctx, store, options)
  await registerStatus(harness.ctx, store)
  return harness
}

function execution(agent: unknown): any {
  return {
    agent,
    sessionID: "ses_root",
    tool: {
      call: () => {
        throw new Error("execute guard should reject before calling another tool")
      },
    },
  }
}

/** A dispatch caller that can spawn one child successfully. */
function dispatchExecution(): any {
  return {
    agent: "orca",
    sessionID: "ses_root",
    tool: {
      call: () => Effect.succeed({ metadata: { sessionID: "ses_child" } }),
    },
  }
}

async function executeDispatch(
  harness: Harness,
  agent: string,
): Promise<{ runID: string; orders: { id: string; stage: string; childSessionID?: string }[] }> {
  const tool = harness.tools.get("orca_dispatch")
  if (!tool) throw new Error("orca_dispatch was not registered")
  const executed = (await tool.execute(
    {
      orders: [{ id: "W1", goal: "empty scope", files: [], prompt: "Review only.", agent }],
    },
    dispatchExecution(),
  )) as any
  return executed?.output ?? executed
}

/**
 * Decode a registered agent through the host's real `Agent.Info` schema. This keeps the
 * assertions tied to `@opencode/plugin` 2.4.3 instead of a hand-written permission shape.
 */
function assertRealAgentInfo(agent: RegisteredAgent): void {
  const decoded = Schema.decodeUnknownSync(Agent.Info)({
    id: agent.id,
    name: agent.name,
    mode: agent.mode,
    hidden: agent.hidden,
    request: { settings: {}, headers: {}, body: {} },
    ...(agent.description !== undefined ? { description: agent.description } : {}),
    ...(agent.instructions !== undefined ? { instructions: agent.instructions } : {}),
    permissions: agent.permissions,
  })
  expect(decoded.permissions).toEqual(agent.permissions)
}

const ORCA_TOOLS = ["orca_dispatch", "orca_verify", "orca_status"]
const DIRECT_TOOLS = ["orca_dispatch", "orca_verify"]
const CODEMODE_TOOLS = ["orca_status"]
const READ_ONLY_IDS = ["orca-reviewer", "orca-researcher"]
const WRITER_IDS = ["orca-builder", "orca-general"]
const SAFE_READ_ONLY_ACTIONS = ["glob", "grep", "read", "webfetch", "websearch"]
const FORBIDDEN_ALLOW_ACTIONS = ["bash", "edit", "execute", "patch", "shell", "subagent", "write"]
const NON_ORCA_AGENTS: unknown[] = [
  "orca-builder",
  "orca-general",
  "orca-reviewer",
  "orca-researcher",
  "build",
  "plan",
  undefined,
]

describe("Code Mode tool boundary", () => {
  test("registers direct dispatch and verify plus the enabled status read tool", async () => {
    const harness = await registerAll()

    expect([...harness.tools.keys()].sort()).toEqual([...ORCA_TOOLS].sort())
    for (const name of DIRECT_TOOLS) {
      const tool = harness.tools.get(name)
      expect(tool).toBeDefined()
      expect(tool?.options).toEqual({ codemode: false })
      expect(tool?.options?.codemode).toBe(false)
    }
    const status = harness.tools.get("orca_status")
    expect(status).toBeDefined()
    expect(status?.options).toEqual({ namespace: "orca", codemode: true })
    expect(status?.options?.codemode).toBe(true)
  })

  test("enables exactly the one read tool in Code Mode", async () => {
    const harness = await registerAll()
    const codemodeTools = [...harness.tools.entries()]
      .filter(([, tool]) => tool.options?.codemode !== false)
      .map(([name]) => name)
      .sort()

    expect(codemodeTools).toEqual([...CODEMODE_TOOLS].sort())
    for (const name of DIRECT_TOOLS) {
      expect(codemodeTools).not.toContain(name)
    }
  })

  test("status reads the current root only and never a child or another agent", async () => {
    const harness = await registerAll()
    const status = harness.tools.get("orca_status")
    expect(status).toBeDefined()
    if (!status) return

    for (const agent of NON_ORCA_AGENTS) {
      await expect(status.execute({}, execution(agent))).rejects.toThrow(
        "orca_status is only available to the Orca agent.",
      )
    }

    harness.session.parentID = "ses_parent"
    await expect(status.execute({}, execution("orca"))).rejects.toThrow(
      "orca_status is only available to the Orca agent.",
    )
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("status returns the current root snapshot without writing", async () => {
    const harness = await registerAll()
    const status = harness.tools.get("orca_status")
    expect(status).toBeDefined()
    if (!status) return

    const executed = (await status.execute({}, execution("orca"))) as any
    const output = executed?.output ?? executed
    expect(output.rootSessionID).toBe("ses_root")
    expect(output.runs).toEqual([])
    expect(output.summary.runsShown).toBe(0)
    expect([...harness.storage.values.keys()]).toEqual([])
  })
})

describe("execute guards", () => {
  test("orca_dispatch rejects every non-Orca agent before creating a run", async () => {
    const harness = await registerAll()
    const tool = harness.tools.get("orca_dispatch")
    expect(tool).toBeDefined()
    if (!tool) return

    const input = {
      orders: [{ id: "W1", goal: "change a", files: ["a.ts"], prompt: "Change a." }],
    }
    for (const agent of NON_ORCA_AGENTS) {
      await expect(tool.execute(input, execution(agent))).rejects.toThrow(
        "orca_dispatch is only available to the Orca agent.",
      )
    }
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("orca_verify rejects every non-Orca agent before reading or writing a run", async () => {
    const harness = await registerAll()
    const tool = harness.tools.get("orca_verify")
    expect(tool).toBeDefined()
    if (!tool) return

    for (const agent of NON_ORCA_AGENTS) {
      await expect(tool.execute({}, execution(agent))).rejects.toThrow(
        "orca_verify is only available to the Orca agent.",
      )
    }
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("orca_dispatch rejects an Orca-labelled child session", async () => {
    const harness = await registerAll()
    harness.session.parentID = "ses_parent"
    const tool = harness.tools.get("orca_dispatch")
    expect(tool).toBeDefined()
    if (!tool) return

    await expect(
      tool.execute(
        { orders: [{ goal: "g", files: ["a.ts"], prompt: "p" }] },
        execution("orca"),
      ),
    ).rejects.toThrow("orca_dispatch is only available to the Orca agent.")
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("the guards accept the Orca agent instead of rejecting every caller", async () => {
    const harness = await registerAll()

    const dispatch = harness.tools.get("orca_dispatch")
    const verify = harness.tools.get("orca_verify")
    expect(dispatch).toBeDefined()
    expect(verify).toBeDefined()
    if (!dispatch || !verify) return

    // Empty orders fail validation after the guard; that proves the agent check passed.
    await expect(dispatch.execute({ orders: [] }, execution("orca"))).rejects.toThrow(
      "Orca dispatch needs at least one order.",
    )
    // No active run fails lookup after the guard, again proving the agent check passed.
    await expect(verify.execute({}, execution("orca"))).rejects.toThrow(
      "No active Orca run to verify for this session.",
    )
  })
})

describe("real Agent.Info registration", () => {
  test("every registered agent decodes as a valid Agent.Info with permission entries", async () => {
    const harness = await registerAll()
    expect(harness.agents.size).toBe(5)
    for (const agent of harness.agents.values()) assertRealAgentInfo(agent)
  })
})

describe("read-only roster guardrails", () => {
  test("reviewer and researcher are hidden subagents with a deny-all baseline", async () => {
    const harness = await registerAll()

    for (const id of READ_ONLY_IDS) {
      const agent = harness.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.mode).toBe("subagent")
      expect(agent.hidden).toBe(true)
      expect(agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
      // The deny-all baseline is the only wildcard-action entry.
      expect(agent.permissions.filter((permission) => permission.action === "*")).toEqual([
        { action: "*", resource: "*", effect: "deny" },
      ])
    }
  })

  test("reviewer and researcher have only read/search/web allows and no dangerous grant", async () => {
    const harness = await registerAll()

    for (const id of READ_ONLY_IDS) {
      const agent = harness.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      const allows = agent.permissions.filter((permission) => permission.effect === "allow")
      expect(allows.map((permission) => permission.action).sort()).toEqual(
        [...SAFE_READ_ONLY_ACTIONS].sort(),
      )
      // Code Mode is reached through `execute`; a read-only worker never gets it.
      expect(allows.map((permission) => permission.action)).not.toContain("execute")
      for (const permission of allows) {
        expect(permission.resource).toBe("*")
        expect(FORBIDDEN_ALLOW_ACTIONS).not.toContain(permission.action)
      }

      // A denied close-out remains: the master owns user interaction and nesting.
      expect(agent.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" })
      expect(agent.permissions).toContainEqual({ action: "question", resource: "*", effect: "deny" })
      expect(agent.permissions).toContainEqual({ action: "skill", resource: "orca", effect: "deny" })

      // Every entry has the real Agent.Info permission shape.
      for (const permission of agent.permissions) {
        expect(Object.keys(permission).sort()).toEqual(["action", "effect", "resource"])
        expect(["allow", "deny", "ask"]).toContain(permission.effect)
      }

      expect(typeof agent.instructions).toBe("string")
      if (typeof agent.instructions === "string") {
        expect(agent.instructions).toContain("no shell, write, edit, execute, or subagent capability")
      }
    }
  })

  test("builder and general keep write, shell and read capabilities", async () => {
    const harness = await registerAll()

    for (const id of WRITER_IDS) {
      const agent = harness.agents.get(id)
      expect(agent).toBeDefined()
      if (!agent) continue

      expect(agent.mode).toBe("subagent")
      expect(agent.hidden).toBe(true)

      // No deny-all baseline and no denial of the tools these roles are meant to use.
      expect(agent.permissions.some((permission) => permission.action === "*")).toBe(false)
      for (const action of ["read", "grep", "glob", "edit", "write", "shell", "execute"]) {
        expect(
          agent.permissions.some(
            (permission) => permission.action === action && permission.effect === "deny",
          ),
        ).toBe(false)
      }

      // The worker close-out still applies.
      expect(agent.permissions).toEqual([
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: "skill", resource: "orca", effect: "deny" },
      ])
      expect(typeof agent.instructions).toBe("string")
      if (typeof agent.instructions === "string") {
        expect(agent.instructions).not.toContain("no shell, write, edit, execute, or subagent capability")
      }
    }
  })
})

describe("reviewerAgent read-only trust", () => {
  const READ_ONLY_REJECTION = "An order with no files is read-only"

  test("accepts an empty-file order on a custom reviewer alias registration created", async () => {
    const harness = await registerAll({ reviewerAgent: "acme-reviewer" })

    const reviewer = harness.agents.get("acme-reviewer")
    expect(reviewer).toBeDefined()
    expect(reviewer?.mode).toBe("subagent")
    expect(reviewer?.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })

    const output = await executeDispatch(harness, "acme-reviewer")

    expect(output.orders).toEqual([
      { id: "W1", stage: "running", childSessionID: "ses_child" },
    ])
    expect([...harness.storage.values.keys()].length).toBeGreaterThan(0)
  })

  test("does not treat a canonical writable agent named as reviewerAgent as read-only", async () => {
    for (const id of WRITER_IDS) {
      const harness = await registerAll({ reviewerAgent: id })

      await expect(executeDispatch(harness, id)).rejects.toThrow(READ_ONLY_REJECTION)
      expect([...harness.storage.values.keys()]).toEqual([])
    }
  })

  test("does not rewrite or trust a pre-existing custom agent named as reviewerAgent", async () => {
    const harness = await registerAll({ reviewerAgent: "acme-reviewer" }, undefined, {
      "acme-reviewer": { mode: "subagent", hidden: false, permissions: [] },
    })

    // The user's agent keeps its own shape; the plugin only adds the root grant.
    const reviewer = harness.agents.get("acme-reviewer")
    expect(reviewer?.permissions).toEqual([])
    expect(reviewer?.hidden).toBe(false)

    await expect(executeDispatch(harness, "acme-reviewer")).rejects.toThrow(
      READ_ONLY_REJECTION,
    )
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("fails closed when defaultAgent and reviewerAgent claim the same custom id", async () => {
    const harness = await registerAll({
      defaultAgent: "acme-worker",
      reviewerAgent: "acme-worker",
    })

    const worker = harness.agents.get("acme-worker")
    expect(worker).toBeDefined()
    // The writable claim wins, so this alias must not carry a deny-all baseline.
    expect(worker?.permissions.some((permission) => permission.action === "*")).toBe(false)
    expect(worker?.instructions).not.toContain(
      "no shell, write, edit, execute, or subagent capability",
    )

    await expect(executeDispatch(harness, "acme-worker")).rejects.toThrow(
      READ_ONLY_REJECTION,
    )
    expect([...harness.storage.values.keys()]).toEqual([])
  })

  test("keeps the canonical read-only roles usable beside a custom reviewerAgent", async () => {
    const harness = await registerAll({ reviewerAgent: "acme-reviewer" })

    for (const id of READ_ONLY_IDS) {
      const output = await executeDispatch(harness, id)
      expect(output.orders).toEqual([
        { id: "W1", stage: "running", childSessionID: "ses_child" },
      ])
    }
  })
})

describe("diagnostics neutrality", () => {
  function snapshot(harness: Harness): unknown {
    const agents = [...harness.agents.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        mode: agent.mode,
        hidden: agent.hidden,
        instructions: agent.instructions,
        system: agent.system,
        model: agent.model,
        permissions: agent.permissions.map((permission) => ({ ...permission })),
      }))
    const tools = [...harness.tools.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        input: tool.input,
        output: tool.output,
        options: tool.options,
      }))
    const skills = harness.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      autoinvoke: skill.autoinvoke,
      path: skill.path,
    }))
    return { agents, tools, skills }
  }

  test("enabling diagnostics does not alter agents, permissions or tools", async () => {
    const disabled = await registerAll({}, {})
    const enabled = await registerAll({}, { enabled: true })

    expect(snapshot(enabled)).toEqual(snapshot(disabled))
    expect([...enabled.tools.keys()].sort()).toEqual([...disabled.tools.keys()].sort())
    expect(enabled.agents.size).toBe(disabled.agents.size)
    expect(enabled.skills).toHaveLength(disabled.skills.length)
  })
})
