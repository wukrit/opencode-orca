import { describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import plugin from "../src/index.ts"
import {
  diagnosticEventSchema,
  diagnosticsExportSchema,
  doctorReportSchema,
  missionsOutputSchema,
  runViewSchema,
} from "../src/rpc.ts"
import { DOCTOR_CHECK_NAMES } from "../src/orca/doctor.ts"
import { emitDiagnostic } from "../src/orca/diagnostics.ts"
import { MissionStore } from "../src/orca/mission.ts"
import { treeFingerprint } from "../src/orca/verify.ts"
import type { Run, Stage } from "../src/orca/types.ts"

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  check: () => boolean,
  label: string,
  attempts = 200,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function waitForAsync(
  check: () => Promise<boolean>,
  label: string,
  attempts = 200,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function setupWithDiagnostics(harness: Harness, diagnostics?: unknown) {
  harness.ctx.options =
    diagnostics === undefined ? {} : { diagnostics }
  const cleanup = await plugin.setup(harness.ctx)
  if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
  const handlers = harness.rpcRegistrations[0]!.handlers
  return { cleanup, handlers }
}

/**
 * A strict-enough JSON Schema check: required fields, types, enums and no extra
 * fields. An optional property may be absent, but when the key is present its
 * value must match the declared type: the host imports these schemas with
 * Effect's `optionalKey`, which rejects a present `undefined` exactly like a
 * wrong type. Never let an `undefined` value short-circuit validation.
 */
function assertSchema(schema: unknown, value: unknown, path = "$"): void {
  if (value === undefined) {
    throw new Error(`${path} must not be undefined`)
  }
  const node = schema as {
    type?: string
    properties?: Record<string, unknown>
    required?: readonly string[]
    additionalProperties?: boolean
    items?: unknown
    enum?: readonly unknown[]
  }

  if (node.enum && !node.enum.includes(value)) {
    throw new Error(`${path} is not one of ${node.enum.join(", ")}`)
  }

  switch (node.type) {
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${path} must be an object`)
      }
      const record = value as Record<string, unknown>
      for (const key of node.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
          throw new Error(`${path}.${key} is required`)
        }
      }
      const properties = node.properties ?? {}
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          if (node.additionalProperties === false) {
            throw new Error(`${path}.${key} is an unexpected field`)
          }
          continue
        }
        assertSchema(properties[key], record[key], `${path}.${key}`)
      }
      return
    }
    case "array": {
      if (!Array.isArray(value)) throw new Error(`${path} must be an array`)
      if (node.items !== undefined) {
        value.forEach((item, index) => assertSchema(node.items, item, `${path}[${index}]`))
      }
      return
    }
    case "string":
      if (typeof value !== "string") throw new Error(`${path} must be a string`)
      return
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${path} must be a number`)
      }
      return
    case "boolean":
      if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`)
      return
  }
}

interface HarnessOptions {
  /** Set false to model a storage backend without the optional scan capability. */
  scan?: boolean
}

interface Harness {
  ctx: any
  values: Map<string, unknown>
  scans: Array<Record<string, any>>
  storageCalls: Array<Record<string, any>>
  agentTransforms: unknown[]
  skillTransforms: unknown[]
  toolTransforms: unknown[]
  agents: Map<string, any>
  skills: any[]
  tools: Map<string, any>
  sessionCalls: Array<Record<string, any>>
  summaryWrites: any[]
  instructionEntries: Map<string, unknown>
  instructionLists: string[]
  instructionRemovals: any[]
  worktreeCalls: unknown[]
  subscriptions: Array<{ types: string[]; signal: AbortSignal }>
  emissions: Array<{ event: string; payload: any }>
  rpcRegistrations: Array<{ definition: any; handlers: any }>
  disposals: string[]
  vcsCalls: { status: number; diff: number }
  setEmit: (impl: (event: string, payload: unknown) => Promise<void>) => void
  setTree: (status: () => Promise<unknown>, diff: () => Promise<unknown>) => void
}

function createHarness(options: HarnessOptions = {}): Harness {
  const values = new Map<string, unknown>()
  const scans: Array<Record<string, any>> = []
  const storageCalls: Array<Record<string, any>> = []
  const disposals: string[] = []
  const vcsCalls = { status: 0, diff: 0 }
  const registration = (kind: string) => ({
    dispose: async () => {
      disposals.push(kind)
    },
  })

  const storage: any = {
    async get(key: string) {
      storageCalls.push({ method: "get", key })
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      storageCalls.push({ method: "set", key, value })
      values.set(key, value)
    },
    async remove(key: string) {
      storageCalls.push({ method: "remove", key })
      values.delete(key)
    },
  }

  if (options.scan !== false) {
    storage.scan = async (input: { prefix: string; after?: string; limit?: number }) => {
      scans.push(input)
      const after = input.after
      const keys = [...values.keys()]
        .filter((key) => key.startsWith(input.prefix))
        .filter((key) => after === undefined || key > after)
        .sort()
      const limit = input.limit ?? keys.length
      const page = keys.slice(0, limit)
      const last = page[page.length - 1]
      return {
        entries: page.map((key) => ({ key, value: values.get(key) })),
        ...(keys.length > page.length && last !== undefined ? { next: last } : {}),
      }
    }
  }

  const agents = new Map<string, any>()
  const agentTransforms: unknown[] = []
  const agentEditor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: (_id: string | undefined) => {},
    update: (id: string, update: (agent: any) => void) => {
      const agent = agents.get(id) ?? {
        id,
        name: id,
        permissions: [],
        mode: "primary",
        hidden: false,
      }
      agents.set(id, agent)
      update(agent)
    },
    remove: (id: string) => {
      agents.delete(id)
    },
  }

  const skills: any[] = []
  const skillTransforms: unknown[] = []
  const skillEditor = {
    list: () => [...skills],
    get: (id: string) => skills.find((skill) => skill.id === id),
    add: (skill: any) => {
      skills.push(skill)
    },
    update: (id: string, update: (skill: any) => void) => {
      const skill = skills.find((entry) => entry.id === id)
      if (skill) update(skill)
    },
    remove: (id: string) => {
      const index = skills.findIndex((entry) => entry.id === id)
      if (index >= 0) skills.splice(index, 1)
    },
  }

  const tools = new Map<string, any>()
  const toolTransforms: unknown[] = []
  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: (_namespace: { name: string; description: string }) => {},
    add: (tool: any) => {
      // The host keys a namespaced tool by its effective id.
      const namespace = tool.options?.namespace
      const name =
        typeof namespace === "string"
          ? `${namespace.replaceAll(".", "_")}_${String(tool.name).replace(/[^a-zA-Z0-9_-]/g, "_")}`
          : tool.name
      tools.set(name, { ...tool, name })
    },
    update: (id: string, update: (tool: any) => void) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
    remove: (id: string) => {
      tools.delete(id)
    },
  }

  const sessionCalls: Array<Record<string, any>> = []
  const summaryWrites: any[] = []
  const instructionEntries = new Map<string, unknown>()
  const instructionLists: string[] = []
  const instructionRemovals: any[] = []
  const session = {
    get: async (input: { sessionID: string }) => {
      sessionCalls.push({ method: "get", input })
      return { id: input.sessionID }
    },
    create: async (input: any) => {
      sessionCalls.push({ method: "create", input })
      return { id: "ses_coordinator", agent: input?.agent }
    },
    prompt: async (input: any) => {
      sessionCalls.push({ method: "prompt", input })
      return { id: "inbox_prompt" }
    },
    synthetic: async (input: any) => {
      sessionCalls.push({ method: "synthetic", input })
      return { id: "inbox_synthetic" }
    },
    hook: async (name: string, callback: (input: any) => unknown) => {
      sessionCalls.push({ method: "hook", name })
      return registration("session-hook")
    },
    context: async () => [],
    instructions: {
      entry: {
        list: async (input: { sessionID: string }) => {
          instructionLists.push(input.sessionID)
          return [...instructionEntries.entries()].map(([key, value]) => ({ key, value }))
        },
        put: async (input: any) => {
          summaryWrites.push(input)
          instructionEntries.set(input.key, input.value)
        },
        remove: async (input: any) => {
          instructionRemovals.push(input)
          instructionEntries.delete(input.key)
        },
      },
    },
  }

  let statusImpl: () => Promise<unknown> = async () => []
  let diffImpl: () => Promise<unknown> = async () => []
  const vcs = {
    status: async () => {
      vcsCalls.status += 1
      return statusImpl()
    },
    diff: async (_input: unknown) => {
      vcsCalls.diff += 1
      return diffImpl()
    },
    get: async () => ({ data: { provider: "git" } }),
  }

  const worktreeCalls: unknown[] = []
  const worktree = {
    list: async (input: unknown) => {
      worktreeCalls.push(input)
      return []
    },
  }

  const subscriptions: Array<{ types: string[]; signal: AbortSignal }> = []
  const event = {
    subscribe: (input: { types?: readonly string[]; signal: AbortSignal }) => {
      subscriptions.push({ types: [...(input.types ?? [])], signal: input.signal })
      const { signal } = input
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (signal.aborted) return { done: true, value: undefined }
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true })
              })
              return { done: true, value: undefined }
            },
          }
        },
      }
    },
  }

  const emissions: Array<{ event: string; payload: any }> = []
  const rpcRegistrations: Array<{ definition: any; handlers: any }> = []
  let emitImpl: (event: string, payload: unknown) => Promise<void> = async () => {}
  const emit = async (eventName: string, payload: unknown) => {
    emissions.push({ event: eventName, payload })
    await emitImpl(eventName, payload)
  }
  const rpc = {
    register: async (definition: any, handlers: any) => {
      rpcRegistrations.push({ definition, handlers })
      return {
        events: { emit },
        dispose: async () => {
          disposals.push("rpc")
        },
      }
    },
  }

  const ctx = {
    options: {},
    storage,
    agent: {
      transform: async (callback: (editor: any) => void) => {
        agentTransforms.push(callback)
        callback(agentEditor)
        return registration("agent")
      },
    },
    skill: {
      transform: async (callback: (editor: any) => void) => {
        skillTransforms.push(callback)
        callback(skillEditor)
        return registration("skill")
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        toolTransforms.push(callback)
        callback(toolEditor)
        return registration("tool")
      },
    },
    rpc,
    event,
    session,
    vcs,
    worktree,
    location: {
      directory: process.cwd(),
      project: {
        id: "project_test",
        canonical: process.cwd(),
        directory: process.cwd(),
      },
    },
  }

  return {
    ctx,
    values,
    scans,
    storageCalls,
    agentTransforms,
    skillTransforms,
    toolTransforms,
    agents,
    skills,
    tools,
    sessionCalls,
    summaryWrites,
    instructionEntries,
    instructionLists,
    instructionRemovals,
    worktreeCalls,
    subscriptions,
    emissions,
    rpcRegistrations,
    disposals,
    vcsCalls,
    setEmit: (impl) => {
      emitImpl = impl
    },
    setTree: (status, diff) => {
      statusImpl = status
      diffImpl = diff
    },
  }
}

function makeRun(input: {
  id: string
  stage?: Stage
  fingerprint?: string
  decision?: boolean
}): Run {
  const stage = input.stage ?? "returned"
  return {
    id: input.id,
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    baseline: {
      capturedAt: 1,
      paths: [],
      untracked: [],
      diffHash: "",
      entries: [],
    },
    orders: [
      {
        id: "W1",
        goal: "change a",
        files: ["a.ts"],
        acceptance: ["bun test"],
        agent: "orca-general",
        prompt: "Change a.",
        stage,
        createdAt: 1,
        ...(input.fingerprint !== undefined
          ? {
              verify: {
                verdict: "verified" as const,
                reasons: [],
                checks: [{ name: "bun test", passed: true, outputTail: "ok" }],
                attributed: ["a.ts"],
                unattributed: ["outside.ts"],
                fingerprint: input.fingerprint,
                at: 2,
              },
            }
          : {}),
      },
    ],
    decisions: input.decision
      ? [
          {
            id: "d_1",
            question: "Ship it?",
            options: ["Yes", "No"],
            status: "open",
            at: 1,
          },
        ]
      : [],
    notified: {},
  }
}

async function dispatch(harness: Harness): Promise<any> {
  const tool = harness.tools.get("orca_dispatch")
  if (!tool) throw new Error("orca_dispatch was not registered")
  // Dispatch is coordinator-only, so bind the session to a live mission first.
  const missions = new MissionStore(harness.ctx.storage)
  await missions.create({
    mainSessionID: "ses_main",
    coordinatorSessionID: "ses_root",
    goal: "test mission",
  })
  let child = 0
  return tool.execute(
    {
      orders: [
        {
          id: "W1",
          goal: "change a",
          files: ["a.ts"],
          acceptance: [],
          agent: "orca-general",
          prompt: "Change a.",
        },
      ],
    },
    {
      agent: "orca-coordinator",
      sessionID: "ses_root",
      tool: {
        call: (_name: string, _input: unknown) =>
          Effect.succeed({ metadata: { sessionID: `ses_child_${++child}` } }),
      },
    },
  )
}

function registerRun(harness: Harness, run: Run): void {
  harness.values.set(`orca/index/${run.rootSessionID}`, [run.id])
  harness.values.set(`orca/run/${run.id}`, run)
}

const ROSTER_IDS = ["orca-builder", "orca-general", "orca-reviewer", "orca-researcher"]

describe("plugin setup", () => {
  test("registers the Orca mode, roster, skill, tools, RPC and stops tracking on dispose", async () => {
    const harness = createHarness()
    const cleanup = await plugin.setup(harness.ctx)
    expect(typeof cleanup).toBe("function")

    expect([...harness.agents.keys()].sort()).toEqual(
      [...ROSTER_IDS, "orca", "orca-coordinator"].sort(),
    )
    expect(harness.agents.get("orca")?.mode).toBe("primary")
    expect(harness.agents.get("orca-coordinator")?.hidden).toBe(true)
    for (const id of ROSTER_IDS) {
      expect(harness.agents.get(id)?.mode).toBe("subagent")
      expect(harness.agents.get(id)?.hidden).toBe(true)
    }

    expect(harness.skills).toHaveLength(1)
    expect(harness.skills[0]).toMatchObject({
      id: "orca",
      name: "Orca",
      autoinvoke: false,
    })
    expect(harness.skills[0]!.content).toContain("Orca")

    expect([...harness.tools.keys()].sort()).toEqual([
      "orca_answer",
      "orca_delegate",
      "orca_dispatch",
      "orca_escalate",
      "orca_fanout",
      "orca_resume",
      "orca_status",
      "orca_verify",
    ])
    for (const name of [
      "orca_dispatch",
      "orca_verify",
      "orca_delegate",
      "orca_escalate",
      "orca_answer",
      "orca_resume",
    ]) {
      const tool = harness.tools.get(name)
      expect(tool).toBeDefined()
      expect(tool.options).toEqual({ codemode: false })
      expect(typeof tool.execute).toBe("function")
    }
    const status = harness.tools.get("orca_status")
    expect(status).toBeDefined()
    expect(status.options).toEqual({ namespace: "orca", codemode: true })
    expect(typeof status.execute).toBe("function")
    const fanout = harness.tools.get("orca_fanout")
    expect(fanout).toBeDefined()
    expect(fanout.options).toEqual({ namespace: "orca", codemode: true })
    expect(typeof fanout.execute).toBe("function")

    expect(harness.rpcRegistrations).toHaveLength(1)
    const registration = harness.rpcRegistrations[0]!
    expect(registration.definition.id).toBe("orca")
    expect(typeof registration.handlers.state).toBe("function")
    expect(registration.definition.events.changed.schema.required).toEqual([
      "rootSessionID",
      "runID",
      "revision",
    ])

    const tracking = harness.subscriptions.find((entry) =>
      entry.types.includes("session.synthetic"),
    )
    expect(tracking).toBeDefined()
    expect(harness.subscriptions.length).toBeGreaterThanOrEqual(2)
    expect(harness.subscriptions.every((entry) => entry.signal.aborted === false)).toBe(true)
    expect(harness.worktreeCalls).toEqual([])

    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    await cleanup()
    expect(harness.subscriptions.every((entry) => entry.signal.aborted === true)).toBe(true)
  })

  test("disposes every transform and the RPC registration on unload", async () => {
    const harness = createHarness()
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")

    expect(harness.disposals).toEqual([])
    await cleanup()
    expect([...harness.disposals].sort()).toEqual([
      "agent",
      "agent",
      "rpc",
      "session-hook",
      "skill",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
    ])

    // A second unload is a no-op rather than a second disposal.
    await cleanup()
    expect(harness.disposals).toHaveLength(10)
  })

  test("releases earlier registrations when a later setup phase fails", async () => {
    const harness = createHarness()
    harness.ctx.rpc.register = async () => {
      throw new Error("rpc registration failed")
    }
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(plugin.setup(harness.ctx)).rejects.toThrow("rpc registration failed")
      expect([...harness.disposals].sort()).toEqual([
        "agent",
        "agent",
        "session-hook",
        "skill",
        "tool",
        "tool",
        "tool",
        "tool",
        "tool",
      ])
    } finally {
      error.mockRestore()
    }
  })

  test("releases a transform registered before a sibling transform fails", async () => {
    const harness = createHarness()
    const transform = harness.ctx.agent.transform
    let calls = 0
    harness.ctx.agent.transform = async (callback: (editor: any) => void) => {
      calls += 1
      if (calls === 2) throw new Error("second agent transform failed")
      return transform(callback)
    }
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(plugin.setup(harness.ctx)).rejects.toThrow(
        "second agent transform failed",
      )
      expect(harness.disposals).toEqual(["agent"])
    } finally {
      error.mockRestore()
    }
  })

  test("reconciles open runs through storage.scan when it is available", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_open", stage: "queued" })
    harness.values.set(`orca/run/${run.id}`, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      await waitFor(
        () => harness.scans.some((scan) => scan.prefix === "orca/run/"),
        "run storage scan",
      )

      await waitFor(() => {
        const stored = harness.values.get(`orca/run/${run.id}`) as Run | undefined
        return stored?.orders[0]?.stage === "needs-input"
      }, "queued order reconciliation")

      const stored = harness.values.get(`orca/run/${run.id}`) as Run
      expect(stored.orders[0]!.note).toBe("dispatch interrupted; retry")
    } finally {
      await cleanup()
    }
  })

  test("leaves runs untouched when storage.scan is unavailable", async () => {
    const harness = createHarness({ scan: false })
    const run = makeRun({ id: "run_no_scan", stage: "queued" })
    harness.values.set(`orca/run/${run.id}`, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      await sleep(5)
      expect(harness.scans).toEqual([])
      const stored = harness.values.get(`orca/run/${run.id}`) as Run
      expect(stored.orders[0]!.stage).toBe("queued")
    } finally {
      await cleanup()
    }
  })
})

describe("orca.state RPC", () => {
  test("returns run views that conform to the existing schema with no extra fields", async () => {
    const harness = createHarness()
    const status = [{ file: "a.ts", status: "modified" }]
    const diff = [
      { file: "a.ts", patch: "@@ -1 +1 @@", additions: 1, deletions: 1, status: "modified" },
    ]
    harness.setTree(async () => status, async () => diff)
    const fingerprint = treeFingerprint(status, diff)
    expect(fingerprint).toBeDefined()

    const run = makeRun({
      id: "run_ok",
      stage: "verified",
      fingerprint: fingerprint!,
      decision: true,
    })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)

      expect(Object.keys(output)).toEqual(["runs"])
      expect(output.runs).toHaveLength(1)
      const view = output.runs[0]
      assertSchema(runViewSchema, view)
      expect(
        Object.keys(view).filter((key) => !(key in runViewSchema.properties)),
      ).toEqual([])
      expect(() => assertSchema(runViewSchema, { ...view, unexpected: true })).toThrow(
        "unexpected field",
      )

      expect(view.id).toBe("run_ok")
      expect(view.baselineAt).toBe(1)
      expect(view.orders[0].verdict).toBe("verified")
      expect(view.orders[0].stale).toBeUndefined()
      expect(view.orders[0].reasons).toEqual([])
      expect(view.decisions[0]).toMatchObject({ id: "d_1", status: "open" })
      expect(view.unattributed).toEqual(["outside.ts"])
      expect(harness.worktreeCalls).toEqual([])
    } finally {
      await cleanup()
    }
  })

  test("skips the tree read when no order carries a verdict", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_plain", stage: "returned" })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)

      expect(output.runs).toHaveLength(1)
      expect(output.runs[0].orders[0].verdict).toBeUndefined()
      expect("stale" in output.runs[0].orders[0]).toBe(false)
      expect(harness.vcsCalls).toEqual({ status: 0, diff: 0 })
    } finally {
      await cleanup()
    }
  })

  test("reuses one display tree read across rapid state requests", async () => {
    const harness = createHarness()
    const status = [{ file: "a.ts", status: "modified" }]
    const diff = [
      { file: "a.ts", patch: "@@ -1 +1 @@", additions: 1, deletions: 1, status: "modified" },
    ]
    harness.setTree(async () => status, async () => diff)
    const fingerprint = treeFingerprint(status, diff)
    expect(fingerprint).toBeDefined()

    const run = makeRun({
      id: "run_verified",
      stage: "verified",
      fingerprint: fingerprint!,
    })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const first = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const second = await handlers.state({ rootSessionID: "ses_root" }, {} as any)

      for (const output of [first, second]) {
        assertSchema(runViewSchema, output.runs[0])
        expect(output.runs[0].orders[0].verdict).toBe("verified")
        expect(output.runs[0].orders[0].stale).toBeUndefined()
      }
      expect(harness.vcsCalls).toEqual({ status: 1, diff: 1 })
    } finally {
      await cleanup()
    }
  })

  test("migrates legacy instruction entries once on ordinary state access", async () => {
    const harness = createHarness()
    const rootSessionID = "ses_warm_state"
    harness.instructionEntries.set(
      "orca.run.run_legacy",
      "Orca run run_legacy: 1 order (1 running). Re-read the orca skill after compaction.",
    )
    harness.instructionEntries.set("orca.run.user_note", "keep this")
    harness.instructionEntries.set("user.notes", "keep that")

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const [first, second] = await Promise.all([
        handlers.state({ rootSessionID }, {} as any),
        handlers.state({ rootSessionID }, {} as any),
      ])
      const third = await handlers.state({ rootSessionID }, {} as any)

      expect(first.runs).toEqual([])
      expect(second.runs).toEqual([])
      expect(third.runs).toEqual([])
      expect(harness.instructionEntries.has("orca.run.run_legacy")).toBe(false)
      expect(harness.instructionEntries.get("orca.run.user_note")).toBe("keep this")
      expect(harness.instructionEntries.get("user.notes")).toBe("keep that")
      // A legacy run rooted at the human's main session is not a mission
      // coordinator: its entries are scrubbed instead of injected.
      expect(harness.instructionEntries.has("orca.context")).toBe(false)
      // Two simultaneous reads share one warm request; the later read is a cache hit.
      expect(harness.instructionLists.filter((id) => id === rootSessionID)).toHaveLength(1)
      expect(harness.instructionRemovals.map((call) => call.key)).toEqual([
        "orca.run.run_legacy",
      ])
    } finally {
      await cleanup()
    }
  })

  test("marks a verified order stale when the current tree fingerprint differs", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const run = makeRun({ id: "run_stale", stage: "verified", fingerprint: "old" })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const view = output.runs[0]

      assertSchema(runViewSchema, view)
      expect(view.orders[0].stale).toBe(true)
      expect(view.orders[0].verdict).toBeUndefined()
      expect(view.orders[0].reasons).toContain("tree changed since verification")
    } finally {
      await cleanup()
    }
  })

  test("treats an unavailable current fingerprint as stale", async () => {
    const harness = createHarness()
    harness.setTree(
      async () => {
        throw new Error("vcs unavailable")
      },
      async () => [],
    )
    const run = makeRun({ id: "run_unavailable", stage: "verified", fingerprint: "old" })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const view = output.runs[0]

      assertSchema(runViewSchema, view)
      expect(view.orders[0].stale).toBe(true)
      expect(view.orders[0].verdict).toBeUndefined()
      expect(view.orders[0].reasons).toContain("current tree state unavailable")
    } finally {
      await cleanup()
    }
  })

  test("omits absent optional order and decision fields from schema-valid views", async () => {
    // Keep startup reconciliation out of this view test: a queued order with no
    // child would legitimately become needs-input before the RPC renders it.
    const harness = createHarness({ scan: false })
    harness.setTree(async () => [], async () => [])
    const run: Run = {
      id: "run_optionals",
      rootSessionID: "ses_root",
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      orders: [
        {
          id: "W1",
          goal: "queued work",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "Wait.",
          stage: "queued",
          createdAt: 1,
        },
        {
          id: "W2",
          goal: "running work",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "Run.",
          stage: "running",
          childSessionID: "ses_child_2",
          createdAt: 1,
          startedAt: 2,
        },
        {
          id: "W3",
          goal: "returned work",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "Return.",
          stage: "returned",
          createdAt: 1,
          returnedAt: 3,
        },
      ],
      decisions: [
        { id: "d_open", question: "Ship?", options: ["Yes", "No"], status: "open", at: 1 },
        {
          id: "d_answered",
          question: "Which?",
          options: ["A", "B"],
          recommendation: "A",
          status: "answered",
          answer: "A",
          at: 2,
        },
        {
          id: "d_recommended",
          question: "Recommend?",
          options: ["X"],
          recommendation: "X",
          status: "open",
          at: 3,
        },
      ],
      notified: {},
    }
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const view = output.runs[0]

      assertSchema(runViewSchema, view)

      const [queued, running, returned] = view.orders
      for (const order of [queued, running, returned]) {
        expect("verdict" in order).toBe(false)
        expect("note" in order).toBe(false)
        expect("stale" in order).toBe(false)
      }
      expect("returnedAt" in queued).toBe(false)
      expect("returnedAt" in running).toBe(false)
      expect(returned.returnedAt).toBe(3)
      expect("childSessionID" in queued).toBe(false)
      expect("childSessionID" in returned).toBe(false)
      expect(running.childSessionID).toBe("ses_child_2")
      expect(queued.checks).toEqual([])
      expect(queued.reasons).toEqual([])
      expect(queued.changedFiles).toEqual([])

      const [open, answered, recommended] = view.decisions
      expect("recommendation" in open).toBe(false)
      expect("answer" in open).toBe(false)
      expect(answered).toMatchObject({ recommendation: "A", answer: "A" })
      expect("answer" in recommended).toBe(false)

      // Every present key carries a value: the host Effect schema rejects a
      // present optional key whose value is `undefined` as invalid output.
      for (const value of [view, ...view.orders, ...view.decisions]) {
        for (const entry of Object.values(value)) {
          expect(entry).not.toBeUndefined()
        }
      }
    } finally {
      await cleanup()
    }
  })

  test("rejects a present optional field whose value is undefined", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const run = makeRun({ id: "run_optional_keys", stage: "queued" })
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const view = output.runs[0]
      assertSchema(runViewSchema, view)

      // A present `undefined` must fail even though the field is optional.
      const orderWithUndefined = { ...view.orders[0], verdict: undefined }
      expect(() =>
        assertSchema(runViewSchema, { ...view, orders: [orderWithUndefined] }),
      ).toThrow("must not be undefined")

      const decisionWithUndefined = {
        id: "d_1",
        question: "Ship?",
        options: ["Yes", "No"],
        status: "open",
        answer: undefined,
      }
      expect(() =>
        assertSchema(runViewSchema, {
          ...view,
          decisions: [decisionWithUndefined],
        }),
      ).toThrow("must not be undefined")
    } finally {
      await cleanup()
    }
  })
})

describe("orca.state usage hydration", () => {
  const tokenUsage = {
    input: 10,
    output: 20,
    reasoning: 30,
    cache: { read: 40, write: 50 },
  }

  test("fills a historical order from its child session, keeping the requested model separate", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_history", stage: "returned" })
    const order = run.orders[0]!
    order.childSessionID = "ses_child_usage"
    order.model = "requested/model#high"
    registerRun(harness, run)
    harness.ctx.session.list = async (input: any) => {
      expect(input.parentID).toBe("ses_root")
      return {
        data: [
          {
            id: "ses_child_usage",
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
            tokens: tokenUsage,
            cost: 0.25,
          },
        ],
        cursor: {},
      }
    }

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      const view = output.runs[0]
      assertSchema(runViewSchema, view)
      expect(view.orders[0]).toMatchObject({
        model: "opencode-go/deepseek-v4.1-flash",
        tokens: 150,
        usage: { input: 10, output: 20, reasoning: 30, cacheRead: 40, cacheWrite: 50 },
        cost: 0.25,
      })

      const stored = harness.values.get(`orca/run/${run.id}`) as Run
      expect(stored.orders[0]!.model).toBe("requested/model#high")
      expect(stored.orders[0]!.sessionModel).toBe("opencode-go/deepseek-v4.1-flash")
      expect(stored.orders[0]!.tokens).toBe(150)
      expect(stored.orders[0]!.usage).toEqual({
        input: 10,
        output: 20,
        reasoning: 30,
        cacheRead: 40,
        cacheWrite: 50,
      })
      expect(stored.orders[0]!.cost).toBe(0.25)
    } finally {
      await cleanup()
    }
  })

  test("leaves unavailable history absent and caches the miss instead of polling", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_missing", stage: "returned" })
    run.orders[0]!.childSessionID = "ses_child_deleted"
    run.orders[0]!.model = "requested/model"
    registerRun(harness, run)
    let listCalls = 0
    harness.ctx.session.list = async () => {
      listCalls += 1
      return { data: [], cursor: {} }
    }

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const first = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      assertSchema(runViewSchema, first.runs[0])
      expect("model" in first.runs[0].orders[0]).toBe(false)
      expect("tokens" in first.runs[0].orders[0]).toBe(false)

      const second = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      expect("tokens" in second.runs[0].orders[0]).toBe(false)
      // The negative cache keeps a refresh from re-reading a missing child.
      expect(listCalls).toBe(1)
    } finally {
      await cleanup()
    }
  })

  test("a hung hydration read cannot hold the state response open", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_hung", stage: "verified" })
    run.orders[0]!.childSessionID = "ses_child_hung"
    registerRun(harness, run)
    harness.ctx.session.list = () => new Promise(() => {})
    harness.ctx.session.get = () => new Promise(() => {})

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const started = Date.now()
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      expect(Date.now() - started).toBeLessThan(3_000)
      assertSchema(runViewSchema, output.runs[0])
      expect("tokens" in output.runs[0].orders[0]).toBe(false)
      expect("model" in output.runs[0].orders[0]).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("falls back to a direct child read when the host has no session list", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_direct", stage: "verified" })
    run.orders[0]!.childSessionID = "ses_child_direct"
    registerRun(harness, run)
    harness.ctx.session.get = async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID,
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      tokens: tokenUsage,
    })

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      assertSchema(runViewSchema, output.runs[0])
      expect(output.runs[0].orders[0]).toMatchObject({
        model: "opencode-go/deepseek-v4.1-flash",
        tokens: 150,
      })
    } finally {
      await cleanup()
    }
  })

  test("keeps a real zero total instead of treating it as unavailable", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_zero", stage: "returned" })
    run.orders[0]!.childSessionID = "ses_child_zero"
    registerRun(harness, run)
    harness.ctx.session.list = async () => ({
      data: [
        {
          id: "ses_child_zero",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        },
      ],
      cursor: {},
    })

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.state({ rootSessionID: "ses_root" }, {} as any)
      assertSchema(runViewSchema, output.runs[0])
      expect(output.runs[0].orders[0].tokens).toBe(0)
      expect(output.runs[0].orders[0].usage).toEqual({
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })
      expect(output.runs[0].orders[0].cost).toBe(0)
    } finally {
      await cleanup()
    }
  })

  test("clears old usage when an order is rebound to another child", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_usage_rebind", stage: "running" })
    run.orders[0]!.childSessionID = "ses_old_child"
    run.orders[0]!.sessionModel = "opencode-go/old-model"
    run.orders[0]!.tokens = 99
    run.orders[0]!.usage = {
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    }
    run.orders[0]!.cost = 0.5
    registerRun(harness, run)

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      // Bind a new child through the same `setStage` contract the dispatcher uses.
      const { StorageLedger } = await import("../src/orca/ledger.ts")
      const ledger = new StorageLedger(harness.ctx.storage)
      await ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_new_child" })

      const stored = harness.values.get(`orca/run/${run.id}`) as Run
      expect(stored.orders[0]!.childSessionID).toBe("ses_new_child")
      expect(stored.orders[0]!.tokens).toBeUndefined()
      expect(stored.orders[0]!.usage).toBeUndefined()
      expect(stored.orders[0]!.cost).toBeUndefined()
      expect(stored.orders[0]!.sessionModel).toBeUndefined()
    } finally {
      await cleanup()
    }
  })
})

describe("changed event", () => {
  test("a real dispatch emits changed events with the documented payload", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const result = await dispatch(harness)
      const runID = result.output.runID
      const changed = harness.emissions.filter((item) => item.event === "changed")

      expect(changed.length).toBeGreaterThan(0)
      for (const item of changed) {
        expect(Object.keys(item.payload).sort()).toEqual([
          "revision",
          "rootSessionID",
          "runID",
        ])
        expect(item.payload.rootSessionID).toBe("ses_root")
        expect(item.payload.runID).toBe(runID)
        expect(typeof item.payload.revision).toBe("number")
      }
      expect(harness.summaryWrites.length).toBeGreaterThan(0)
    } finally {
      await cleanup()
    }
  })

  test("a hung optional metadata read cannot hold a dispatch open", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    harness.ctx.session.get = ({ sessionID }: { sessionID: string }) =>
      sessionID === "ses_root" ? Promise.resolve({ id: sessionID }) : new Promise(() => {})

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const started = Date.now()
      const result = await dispatch(harness)

      expect(Date.now() - started).toBeLessThan(1_500)
      expect(result.output.orders[0].stage).toBe("running")
    } finally {
      await cleanup()
    }
  })

  test("a rejected emit is reported instead of being silently swallowed", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      harness.setEmit(async () => {
        throw new Error("event bus down")
      })

      const result = await dispatch(harness)
      expect(result.output.runID).toBeString()

      await waitFor(
        () => error.mock.calls.some((call) => String(call[0]).includes("changed")),
        "changed event emit failure to be reported",
      )
      const report = error.mock.calls.find((call) => String(call[0]).includes("changed"))
      expect(report).toBeDefined()
      expect(String(report?.[1])).toContain("event bus down")
    } finally {
      error.mockRestore()
      await cleanup()
    }
  })
})

describe("missions rpc and missionChanged event", () => {
  test("missions returns only the main session's missions and their coordinator runs", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const missions = new MissionStore(harness.ctx.storage)
      const created = await missions.create({
        mainSessionID: "ses_main",
        coordinatorSessionID: "ses_root",
        goal: "timeline mission",
      })
      registerRun(harness, makeRun({ id: "run_mission" }))
      const legacy = makeRun({ id: "run_legacy" })
      legacy.rootSessionID = "ses_main"
      registerRun(harness, legacy)

      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.missions({ mainSessionID: "ses_main" }, {} as any)
      assertSchema(missionsOutputSchema, output)
      expect(output.missions.map((entry: any) => entry.id)).toEqual([created.id])
      expect(output.missions[0].runs.map((entry: any) => entry.id)).toEqual(["run_mission"])

      const coordinator = await handlers.missions({ mainSessionID: "ses_root" }, {} as any)
      expect(coordinator).toEqual({ missions: [] })
    } finally {
      await cleanup()
    }
  })

  test("missions exposes the coordinator's own bounded host cost in the mission total", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const missions = new MissionStore(harness.ctx.storage)
      const created = await missions.create({
        mainSessionID: "ses_main",
        coordinatorSessionID: "ses_root",
        goal: "coordinator cost mission",
      })
      registerRun(harness, makeRun({ id: "run_coordinator_cost" }))
      harness.ctx.session.get = async ({ sessionID }: { sessionID: string }) =>
        sessionID === "ses_root"
          ? {
              id: sessionID,
              model: { providerID: "openai", id: "gpt-4o" },
              cost: 1.25,
            }
          : { id: sessionID }

      const handlers = harness.rpcRegistrations[0]!.handlers
      const output = await handlers.missions({ mainSessionID: "ses_main" }, {} as any)
      assertSchema(missionsOutputSchema, output)
      const mission = output.missions.find((entry: any) => entry.id === created.id)
      expect(mission.coordinator).toMatchObject({
        model: "openai/gpt-4o",
        cost: 1.25,
        costSource: "host",
      })
      expect(mission.total.includesCoordinator).toBe(true)
      expect(mission.total.cost).toBe(1.25)
    } finally {
      await cleanup()
    }
  })

  test("creating a mission emits missionChanged for its main session", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      const delegate = harness.tools.get("orca_delegate")
      const result = await delegate.execute(
        { goal: "goal", brief: "brief" },
        { agent: "orca", sessionID: "ses_main" },
      )
      const missionID = result.output.missionID
      await waitFor(
        () =>
          harness.emissions.some(
            (item) =>
              item.event === "missionChanged" &&
              item.payload.missionID === missionID,
          ),
        "missionChanged after create",
      )
      const event = harness.emissions.find(
        (item) =>
          item.event === "missionChanged" && item.payload.missionID === missionID,
      )!
      expect(Object.keys(event.payload).sort()).toEqual(["mainSessionID", "missionID"])
      expect(event.payload.mainSessionID).toBe("ses_main")
    } finally {
      await cleanup()
    }
  })

  test("run changes under a mission coordinator emit missionChanged, legacy roots do not", async () => {
    const harness = createHarness()
    const missions = new MissionStore(harness.ctx.storage)
    const mission = await missions.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_root",
      goal: "mission",
    })
    const missionRun = makeRun({ id: "run_mission_change", stage: "running" })
    missionRun.orders[0]!.childSessionID = "ses_child_mission"
    registerRun(harness, missionRun)
    const legacyRun = makeRun({ id: "run_legacy_change", stage: "running" })
    legacyRun.rootSessionID = "ses_legacy"
    legacyRun.orders[0]!.childSessionID = "ses_child_legacy"
    registerRun(harness, legacyRun)

    harness.ctx.session.get = async ({ sessionID }: { sessionID: string }) =>
      sessionID.startsWith("ses_child_")
        ? { id: sessionID, outcome: "succeeded", time: { busy: 1, idle: 2 } }
        : { id: sessionID }
    harness.ctx.session.context = async () => [
      { type: "assistant", content: [{ type: "text", text: "finished\n\nstatus: done" }] },
    ]

    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      await waitFor(
        () =>
          harness.emissions.some(
            (item) =>
              item.event === "missionChanged" && item.payload.missionID === mission.id,
          ),
        "missionChanged for a coordinator-rooted run",
      )
      expect(
        harness.emissions.some(
          (item) =>
            item.event === "missionChanged" &&
            item.payload.mainSessionID === "ses_main" &&
            item.payload.missionID !== mission.id,
        ),
      ).toBe(false)
      expect(
        harness.emissions.some(
          (item) => item.event === "changed" && item.payload.runID === "run_legacy_change",
        ),
      ).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("a run change under a cold coordinator map still emits missionChanged", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    try {
      // The plugin store did not create this mission in-process; its coordinator
      // map is cold until the run change falls back to the keyed lookup.
      const result = await dispatch(harness)
      expect(result.output.runID).toBeString()
      const missions = new MissionStore(harness.ctx.storage)
      const listed = await missions.listByMain("ses_main")
      expect(listed).toHaveLength(1)
      await waitFor(
        () =>
          harness.emissions.some(
            (item) =>
              item.event === "missionChanged" &&
              item.payload.mainSessionID === "ses_main" &&
              item.payload.missionID === listed[0]!.id,
          ),
        "missionChanged from a cold coordinator map",
      )
    } finally {
      await cleanup()
    }
  })

  test("the mission handlers tag their diagnostics with the method", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    try {
      await handlers.missions({ mainSessionID: "ses_main" }, {} as any)
      await handlers.missionList({ mainSessionID: "ses_main" }, {} as any)
      await handlers.missionDetail(
        { mainSessionID: "ses_main", missionID: "mis_unknown" },
        {} as any,
      )
      const exported = await handlers.diagnosticsExport({})
      for (const method of ["missions", "missionList", "missionDetail"] as const) {
        const request = exported.events.find(
          (event: any) => event.event === "rpc.request" && event.data?.method === method,
        )
        expect(request, method).toBeDefined()
        expect(request?.outcome).toBe("ok")
      }
    } finally {
      await cleanup()
    }
  })

  test("a rejected missionChanged emit is reported and never fails the mutation", async () => {
    const harness = createHarness()
    harness.setTree(async () => [], async () => [])
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("setup returned no disposer")
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      harness.setEmit(async (event: string) => {
        if (event === "missionChanged") throw new Error("event bus down")
      })
      const delegate = harness.tools.get("orca_delegate")
      const result = await delegate.execute(
        { goal: "goal", brief: "brief" },
        { agent: "orca", sessionID: "ses_main" },
      )
      const missionID = result.output.missionID
      expect(missionID).toBeString()
      await waitFor(
        () =>
          error.mock.calls.some((call) => String(call[0]).includes("missionChanged")),
        "missionChanged emit failure to be reported",
      )
      const report = error.mock.calls.find((call) =>
        String(call[0]).includes("missionChanged"),
      )
      expect(String(report?.[1])).toContain("event bus down")
    } finally {
      error.mockRestore()
      await cleanup()
    }
  })
})

describe("diagnostics setup events", () => {
  test("emits setup.start and setup.ok with safe counts", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    try {
      const exported = await handlers.diagnosticsExport({ order: "oldest", limit: 100 })
      assertSchema(diagnosticsExportSchema, exported)
      expect(exported.enabled).toBe(true)

      const names = exported.events.map((event: any) => event.event)
      expect(names[0]).toBe("setup.start")
      expect(names).toContain("ledger.reconcile.start")

      const ok = exported.events.find((event: any) => event.event === "setup.ok")
      expect(ok?.outcome).toBe("ok")
      expect(ok?.data).toEqual({ agents: 6, skills: 1, tools: 8 })
      expect(JSON.stringify(exported)).not.toContain(process.cwd())
    } finally {
      await cleanup()
    }
  })

  test("diagnosticsExport forwards filters and rejects unexpected fields", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, {
      enabled: true,
      level: "debug",
    })
    try {
      emitDiagnostic(harness.ctx, {
        event: "setup.start",
        runID: "run_alpha",
        level: "info",
      })
      emitDiagnostic(harness.ctx, {
        event: "track.error",
        runID: "run_alpha",
        level: "error",
        errorCode: "E_X",
        data: { phase: "parse" },
      })
      emitDiagnostic(harness.ctx, {
        event: "summary.sync",
        runID: "run_beta",
        level: "warn",
        data: { ok: false },
      })

      const filtered = await handlers.diagnosticsExport({
        runID: "run_alpha",
        minLevel: "warn",
        order: "oldest",
        limit: 5,
      })
      assertSchema(diagnosticsExportSchema, filtered)
      expect(Object.keys(filtered).sort()).toEqual([
        "dropped",
        "enabled",
        "events",
        "order",
        "total",
        "truncated",
        "v",
      ])
      expect(filtered.order).toBe("oldest")
      expect(filtered.events.map((event: any) => event.event)).toEqual(["track.error"])
      for (const event of filtered.events) assertSchema(diagnosticEventSchema, event)

      const limited = await handlers.diagnosticsExport({ limit: 1, order: "newest" })
      expect(limited.events).toHaveLength(1)
      expect(limited.truncated).toBe(limited.total > 1)

      expect(() =>
        assertSchema(diagnosticsExportSchema, { ...filtered, extra: true }),
      ).toThrow("unexpected field")
    } finally {
      await cleanup()
    }
  })

  test("disabled diagnostics export is empty and doctor still responds", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness)
    try {
      await handlers.state({ rootSessionID: "ses_root" }, {})

      const exported = await handlers.diagnosticsExport({})
      expect(exported).toEqual({
        v: 1,
        enabled: false,
        order: "newest",
        events: [],
        total: 0,
        truncated: false,
        dropped: 0,
      })

      const report = await handlers.doctor({})
      assertSchema(doctorReportSchema, report)
      expect(report.ok).toBe(true)
    } finally {
      await cleanup()
    }
  })
})

describe("doctor", () => {
  test("reports every check healthy and cleans its storage probe", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    try {
      const report = await handlers.doctor({})
      assertSchema(doctorReportSchema, report)
      expect(report.ok).toBe(true)
      expect(report.checks.map((check: any) => check.name)).toEqual([...DOCTOR_CHECK_NAMES])
      expect(report.checks.every((check: any) => check.ok)).toBe(true)
      expect(report.checks.every((check: any) => check.code === undefined)).toBe(true)

      expect(
        [...harness.values.keys()].filter((key) => key.startsWith("orca/doctor/")),
      ).toEqual([])
    } finally {
      await cleanup()
    }
  })

  test("a failing check keeps the report and never leaks errors or paths", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    try {
      const secret = "SECRET /home/krit/project failure"
      harness.ctx.storage.get = async () => {
        throw new Error(secret)
      }

      const report = await handlers.doctor({})
      assertSchema(doctorReportSchema, report)
      expect(report.ok).toBe(false)
      expect(report.checks).toHaveLength(DOCTOR_CHECK_NAMES.length)

      const storage = report.checks.find((check: any) => check.name === "storage")
      expect(storage).toMatchObject({ ok: false })
      expect(["unavailable", "write_failed", "read_failed", "remove_failed"]).toContain(
        storage?.code as string,
      )

      const serialized = JSON.stringify(report)
      expect(serialized).not.toContain("SECRET")
      expect(serialized).not.toContain(process.cwd())
      expect(
        [...harness.values.keys()].filter((key) => key.startsWith("orca/doctor/")),
      ).toEqual([])
    } finally {
      await cleanup()
    }
  })
})

describe("diagnostics tracking correlation", () => {
  test("correlates startup reconciliation, report delivery and summary sync by run", async () => {
    const harness = createHarness()
    const run = makeRun({ id: "run_track_diag", stage: "running" })
    run.orders[0]!.childSessionID = "ses_child_diag"
    harness.values.set(`orca/run/${run.id}`, run)
    harness.values.set(`orca/index/${run.rootSessionID}`, [run.id])

    harness.ctx.session.get = async ({ sessionID }: { sessionID: string }) =>
      sessionID === "ses_child_diag"
        ? { id: sessionID, outcome: "succeeded", time: { busy: 1, idle: 2 } }
        : { id: sessionID }
    harness.ctx.session.context = async () => [
      { type: "assistant", content: [{ type: "text", text: "finished\n\nstatus: done" }] },
    ]

    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    try {
      await waitFor(
        () =>
          (harness.values.get(`orca/run/${run.id}`) as Run).orders[0]?.stage === "returned",
        "reconciled report",
      )

      await waitForAsync(async () => {
        const exported = await handlers.diagnosticsExport({ runID: run.id })
        const names = exported.events.map((event: any) => event.event)
        return names.includes("track.report") && names.includes("order.stage")
      }, "tracking events")

      const tracked = await handlers.diagnosticsExport({ runID: run.id, order: "oldest" })
      const report = tracked.events.find((event: any) => event.event === "track.report")
      expect(report?.outcome).toBe("ok")
      expect(report?.data).toEqual({ status: "done" })
      const stage = tracked.events.find((event: any) => event.event === "order.stage")
      expect(stage?.data).toEqual({ stage: "returned" })
      expect(JSON.stringify(tracked)).not.toContain("finished")

      const dispatched = await dispatch(harness)
      await waitForAsync(async () => {
        const exported = await handlers.diagnosticsExport({
          runID: dispatched.output.runID,
        })
        return exported.events.some((event: any) => event.event === "summary.sync")
      }, "summary event")

      const summary = await handlers.diagnosticsExport({ runID: dispatched.output.runID })
      expect(
        summary.events.find((event: any) => event.event === "summary.sync")?.data,
      ).toEqual({ ok: true })
    } finally {
      await cleanup()
    }
  })
})

describe("diagnostics disposer", () => {
  test("stops tracking and does not report normal teardown as an error", async () => {
    const harness = createHarness()
    const { cleanup, handlers } = await setupWithDiagnostics(harness, { enabled: true })
    const subscription = harness.subscriptions[0]!

    expect(subscription.signal.aborted).toBe(false)
    await cleanup()
    await cleanup()
    expect(subscription.signal.aborted).toBe(true)

    const exported = await handlers.diagnosticsExport({})
    expect(
      exported.events.filter((event: any) => event.errorCode === "subscription_ended"),
    ).toEqual([])
  })
})
