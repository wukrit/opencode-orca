import { describe, expect, test } from "bun:test"
import { disposeRegistrations } from "../src/orca/context.ts"
import { configureDiagnostics, exportDiagnostics } from "../src/orca/diagnostics.ts"
import { MissionStore, registerMissions } from "../src/orca/mission.ts"
import { currentTreeFingerprint } from "../src/orca/verify.ts"

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, label: string, attempts = 300): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

interface SessionInfo {
  id: string
  parentID?: string
  agent?: string
  model?: Record<string, unknown>
  metadata?: Record<string, unknown>
  time?: { busy?: number; idle?: number }
}

interface PromptCall {
  sessionID: string
  text: string
}

interface StorageCounts {
  get: number
  set: number
  remove: number
  scan: number
}

interface Harness {
  ctx: any
  values: Map<string, unknown>
  tools: Map<string, any>
  prompts: PromptCall[]
  sessions: Map<string, SessionInfo>
  creates: any[]
  counts: StorageCounts
  hooks: Array<(input: any) => unknown>
  subscriptions: Array<{ types: string[]; signal: AbortSignal }>
  disposals: string[]
  feed: (event: unknown) => void
  setPromptImpl: (impl: (input: any) => Promise<unknown>) => void
  setScanImpl: (impl: (input: any) => Promise<any>) => void
  setSessionGetImpl: (impl: ((input: { sessionID: string }) => Promise<any>) | undefined) => void
  setAgentListImpl: (impl: (() => Promise<any>) | undefined) => void
}

/** A distinct storage object over the same values, for simulating another process. */
function crashStorage(harness: Harness): any {
  const storage = harness.ctx.storage
  return {
    get: (key: string) => storage.get(key),
    set: (key: string, value: unknown) => storage.set(key, value),
    remove: (key: string) => storage.remove(key),
    scan: (input: any) => storage.scan(input),
  }
}

/** Mark the next store as a new process generation (a real crash/restart). */
function restartProcess(harness: Harness): void {
  harness.values.set("orca/mission/process", `proc_crash_${Date.now()}_${Math.random()}`)
}

function verifiedLedger(verified: boolean, fingerprint?: string) {
  return {
    list: async (rootSessionID: string) => [
      {
        id: "run_verified",
        rootSessionID,
        orders: [
          verified
            ? {
                files: ["src/a.ts"],
                stage: "verified",
                verify: {
                  verdict: "verified",
                  ...(fingerprint !== undefined ? { fingerprint } : {}),
                },
              }
            : { files: ["src/a.ts"], stage: "returned" },
        ],
      },
    ],
  }
}

function createHarness(): Harness {
  const values = new Map<string, unknown>()
  const tools = new Map<string, any>()
  const prompts: PromptCall[] = []
  const sessions = new Map<string, SessionInfo>()
  const creates: any[] = []
  const hooks: Array<(input: any) => unknown> = []
  const subscriptions: Array<{ types: string[]; signal: AbortSignal }> = []
  const disposals: string[] = []
  const counts: StorageCounts = { get: 0, set: 0, remove: 0, scan: 0 }

  let promptImpl: (input: any) => Promise<unknown> = async () => ({ id: "inbox" })
  let scanImpl: ((input: any) => Promise<any>) | undefined
  let sessionGetImpl: ((input: { sessionID: string }) => Promise<any>) | undefined
  let agentListImpl: (() => Promise<any>) | undefined

  const storage: any = {
    async get(key: string) {
      counts.get += 1
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      counts.set += 1
      values.set(key, value)
    },
    async remove(key: string) {
      counts.remove += 1
      values.delete(key)
    },
  }
  storage.scan = async (input: any) => {
    counts.scan += 1
    if (scanImpl) return scanImpl(input)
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

  const editor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: () => {},
    add: (tool: any) => {
      tools.set(tool.name, { ...tool })
    },
    update: (id: string, update: (tool: any) => void) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
    remove: (id: string) => {
      tools.delete(id)
    },
  }

  const registration = (kind: string) => ({
    dispose: async () => {
      disposals.push(kind)
      if (kind === "tool") tools.clear()
    },
  })

  let created = 0
  const session = {
    get: async (input: { sessionID: string }) => {
      if (sessionGetImpl) return sessionGetImpl(input)
      const found = sessions.get(input.sessionID)
      return found ?? { id: input.sessionID }
    },
    create: async (input: any) => {
      created += 1
      const id = `ses_coordinator_${created}`
      creates.push({ ...input })
      sessions.set(id, {
        id,
        agent: input?.agent,
        ...(input?.model !== undefined ? { model: input.model } : {}),
        ...(input?.parentID !== undefined ? { parentID: input.parentID } : {}),
        ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
      })
      return { id, agent: input?.agent }
    },
    remove: async (input: { sessionID: string }) => {
      sessions.delete(input.sessionID)
      return { id: input.sessionID }
    },
    prompt: async (input: any) => {
      prompts.push({ sessionID: input.sessionID, text: input.text })
      return promptImpl(input)
    },
    synthetic: async (input: any) => {
      prompts.push({ sessionID: input.sessionID, text: input.text })
      return { id: "inbox" }
    },
    hook: async (_name: string, callback: (input: any) => unknown) => {
      hooks.push(callback)
      return registration("session-hook")
    },
    context: async () => [],
  }

  const queue: unknown[] = []
  let wake: (() => void) | undefined
  const event = {
    subscribe: (input: { types?: readonly string[]; signal: AbortSignal }) => {
      subscriptions.push({ types: [...(input.types ?? [])], signal: input.signal })
      const signal = input.signal
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              for (;;) {
                if (signal.aborted) return { done: true, value: undefined }
                if (queue.length > 0) return { done: false, value: queue.shift() }
                await new Promise<void>((resolve) => {
                  wake = resolve
                  signal.addEventListener("abort", () => resolve(), { once: true })
                })
                if (signal.aborted) return { done: true, value: undefined }
              }
            },
          }
        },
      }
    },
  }

  const agent = {
    // This process loaded Orca, so the coordinator is registered unless a test
    // simulates an unregistered agent or a failing listing.
    list: async () => {
      if (agentListImpl) return agentListImpl()
      return { data: [{ id: "orca" }, { id: "orca-coordinator" }] }
    },
  }

  const ctx = {
    options: {},
    storage,
    session,
    event,
    agent,
    vcs: {
      status: async () => [{ file: "src/a.ts", status: "modified" }],
      diff: async () => [
        {
          file: "src/a.ts",
          patch: "@@ a @@\n+working",
          additions: 1,
          deletions: 0,
          status: "modified",
        },
      ],
    },
    tool: {
      transform: async (callback: (input: any) => void) => {
        callback(editor)
        return registration("tool")
      },
    },
    rpc: { register: async () => ({ events: { emit: async () => {} }, dispose: async () => {} }) },
    location: { directory: process.cwd() },
  }

  return {
    ctx,
    values,
    tools,
    prompts,
    sessions,
    creates,
    counts,
    hooks,
    subscriptions,
    disposals,
    feed: (entry: unknown) => {
      queue.push(entry)
      wake?.()
      wake = undefined
    },
    setPromptImpl: (impl) => {
      promptImpl = impl
    },
    setScanImpl: (impl) => {
      scanImpl = impl
    },
    setSessionGetImpl: (impl) => {
      sessionGetImpl = impl
    },
    setAgentListImpl: (impl) => {
      agentListImpl = impl
    },
  }
}

interface Runtime {
  missions: MissionStore
  stop: () => Promise<void>
  registrations: any[]
}

async function setup(
  harness: Harness,
  missions?: MissionStore,
  options?: { ledger?: { list: (root: string) => Promise<any[]> }; coordinatorParent?: boolean },
): Promise<Runtime> {
  const store = missions ?? new MissionStore(harness.ctx.storage as any)
  const registrations: any[] = []
  const runtime = await registerMissions(harness.ctx, store, registrations, options)
  return { missions: store, stop: runtime.stop, registrations }
}

async function delegate(harness: Harness, runtime: Runtime, goal = "Ship the thing") {
  const tool = harness.tools.get("orca_delegate")
  if (!tool) throw new Error("orca_delegate missing")
  return tool.execute(
    { goal, brief: `Do ${goal}`, acceptance: ["bun test"] },
    { agent: "orca", sessionID: "ses_main" },
  )
}

async function escalate(
  harness: Harness,
  coord: string,
  input: Record<string, unknown>,
) {
  const tool = harness.tools.get("orca_escalate")
  if (!tool) throw new Error("orca_escalate missing")
  return tool.execute(input, { agent: "orca-coordinator", sessionID: coord })
}

async function answer(
  harness: Harness,
  input: Record<string, unknown>,
  sessionID = "ses_main",
  agent = "orca",
) {
  const tool = harness.tools.get("orca_answer")
  if (!tool) throw new Error("orca_answer missing")
  return tool.execute(input, { agent, sessionID })
}

function mainPrompts(harness: Harness): PromptCall[] {
  return harness.prompts.filter((prompt) => prompt.sessionID === "ses_main")
}

function coordinatorPrompts(harness: Harness, coord: string): PromptCall[] {
  return harness.prompts.filter((prompt) => prompt.sessionID === coord)
}

async function idle(
  harness: Harness,
  sessionID: string,
  ...args: [unknown[]?]
) {
  const callback = harness.hooks[0]
  if (!callback) throw new Error("idle hook missing")
  // No argument means an empty list; an explicit `undefined` models a host
  // that does not expose background at all.
  const list = args.length === 0 ? [] : args[0]
  await callback(list === undefined ? { sessionID } : { sessionID, background: list })
  await sleep(1)
}

function nudgePrompts(harness: Harness, coord: string): PromptCall[] {
  return coordinatorPrompts(harness, coord).filter((prompt) =>
    prompt.text.startsWith("[orca] Coordinator check"),
  )
}

describe("orca_delegate", () => {
  test("guards the main Orca agent and top-level session, then returns before the coordinator finishes", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const tool = harness.tools.get("orca_delegate")
      await expect(
        tool.execute({ goal: "x", brief: "y" }, { agent: "orca-general", sessionID: "ses_main" }),
      ).rejects.toThrow(/main Orca agent/)

      harness.sessions.set("ses_child", { id: "ses_child", parentID: "ses_main" })
      await expect(
        tool.execute({ goal: "x", brief: "y" }, { agent: "orca", sessionID: "ses_child" }),
      ).rejects.toThrow(/top-level/)

      // Keep the coordinator's first execution pending: delegation must not block on it.
      harness.setPromptImpl(() => new Promise(() => {}))
      const result = await delegate(harness, runtime)
      expect(result.output.missionID).toStartWith("mis_")
      expect(result.output.coordinatorSessionID).toBe("ses_coordinator_1")

      const mission = await runtime.missions.get(result.output.missionID)
      expect(mission?.coordinatorSessionID).toBe("ses_coordinator_1")
      expect(mission?.state).toBe("running")
      expect(harness.prompts).toHaveLength(1)
      expect(harness.prompts[0]!.text).toContain("Goal: Ship the thing")
      expect(harness.prompts[0]!.text).toContain("Do Ship the thing")
      expect(harness.prompts[0]!.text).toContain("Acceptance:")
      expect(harness.prompts[0]!.text).toContain("- bun test")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects a coordinator session", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, runtime)
      const coord = result.output.coordinatorSessionID
      const tool = harness.tools.get("orca_delegate")
      await expect(
        tool.execute({ goal: "again", brief: "again" }, { agent: "orca", sessionID: coord }),
      ).rejects.toThrow(/coordinator session/)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("orca_escalate", () => {
  test("rejects non-coordinator callers", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      await expect(
        escalate(harness, "ses_main", {
          kind: "decision",
          question: "Ship?",
          options: ["yes"],
        }),
      ).rejects.toThrow(/mission coordinator/)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("delivers one decision across repeated calls and a simulated restart", async () => {
    const harness = createHarness()
    let runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      const first = await escalate(harness, coord, {
        kind: "decision",
        question: "Publish the package?",
        options: ["yes", "no"],
        recommendation: "yes",
      })
      expect(first.output.delivered).toBe(true)
      expect(first.output.duplicate).toBe(false)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(mainPrompts(harness)[0]!.text).toContain("Publish the package?")
      expect(mainPrompts(harness)[0]!.text).toContain(first.output.id)

      // An identical open question is the same decision, not a second wake-up.
      const retry = await escalate(harness, coord, {
        kind: "decision",
        question: "Publish the package?",
        options: ["yes", "no"],
      })
      expect(retry.output.duplicate).toBe(true)
      expect(retry.output.id).toBe(first.output.id)
      expect(retry.output.delivered).toBe(false)
      expect(mainPrompts(harness)).toHaveLength(1)

      // A second, different open decision is stored and delivered.
      const second = await escalate(harness, coord, {
        kind: "decision",
        question: "Which registry?",
        options: ["npm", "internal"],
      })
      expect(second.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(2)

      // Restart: the persisted delivered flags prevent any replay.
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness)
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(2)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("releases a failed delivery claim so a retry can deliver once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      let fail = true
      harness.setPromptImpl(async () => {
        if (fail) {
          fail = false
          throw new Error("temporary host failure")
        }
        return { id: "inbox" }
      })

      await expect(
        escalate(harness, coord, {
          kind: "decision",
          question: "Proceed?",
          options: ["yes"],
        }),
      ).rejects.toThrow(/temporary host failure/)
      expect(mainPrompts(harness)).toHaveLength(1) // the failed attempt

      const retry = await escalate(harness, coord, {
        kind: "decision",
        question: "Proceed?",
        options: ["yes"],
      })
      expect(retry.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(2)

      const again = await escalate(harness, coord, {
        kind: "decision",
        question: "Proceed?",
        options: ["yes"],
      })
      expect(again.output.delivered).toBe(false)
      expect(mainPrompts(harness)).toHaveLength(2)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("final escalation", () => {
  test("delivers the first final once and never replays it after a restart", async () => {
    const harness = createHarness()
    let runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const first = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Implemented, one check incomplete.",
        evidence: ["bun run typecheck"],
      })
      expect(first.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(mainPrompts(harness)[0]!.text).toContain("unverified")

      const repeated = await escalate(harness, coord, {
        kind: "final",
        outcome: "verified",
        summary: "A retry must not replace the first final.",
      })
      expect(repeated.output.duplicate).toBe(true)
      expect(repeated.output.delivered).toBe(false)
      expect(mainPrompts(harness)).toHaveLength(1)

      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness)
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(1)
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.final?.outcome).toBe("unverified")
      expect(mission?.state).toBe("done")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("attaches plugin-computed worker and coordinator usage, not the summary's numbers", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (rootSessionID: string) => [
        {
          id: "run_usage",
          rootSessionID,
          orders: [
            {
              id: "W1",
              usage: {
                input: 1_200_000,
                output: 300_000,
                reasoning: 10_000,
                cacheRead: 48_600_000,
                cacheWrite: 0,
              },
              cost: 3.42,
            },
            {
              id: "W2",
              usage: {
                input: 0,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              cost: 0,
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.setSessionGetImpl(async ({ sessionID }) =>
        sessionID === coord
          ? {
              id: coord,
              tokens: {
                input: 2_000,
                output: 1_000,
                reasoning: 0,
                cache: { read: 4_000, write: 0 },
              },
              cost: 0.25,
            }
          : { id: sessionID },
      )

      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Used 999M tokens and cost $999.",
      })
      expect(final.output.delivered).toBe(true)

      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain(
        "Usage (2 workers): input 1.2M · output 310k · cache read 48.6M · cost $3.42",
      )
      expect(text).toContain(
        "Coordinator: input 2k · output 1k · cache read 4k · cost $0.25",
      )
      // Usage sits after Summary and before Action, so the outer clip can only
      // ever cut evidence.
      const summaryAt = text.indexOf("Summary:")
      const usageAt = text.indexOf("Usage (")
      const actionAt = text.indexOf("Action:")
      expect(summaryAt).toBeGreaterThanOrEqual(0)
      expect(usageAt).toBeGreaterThan(summaryAt)
      expect(actionAt).toBeGreaterThan(usageAt)
      expect(text.slice(usageAt, actionAt)).not.toContain("999")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a hung coordinator read still delivers within the deadline as unknown", async () => {
    const harness = createHarness()
    const ledger = { list: async () => [] }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.setSessionGetImpl(({ sessionID }) =>
        sessionID === coord ? new Promise(() => undefined) : Promise.resolve({ id: sessionID }),
      )

      const started = Date.now()
      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Delivered despite a hung usage read.",
      })
      expect(final.output.delivered).toBe(true)
      expect(Date.now() - started).toBeLessThan(2_500)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("Usage: no workers")
      expect(text).toContain("Coordinator: unknown")
      expect(text).toContain("Action:")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a failing coordinator read still delivers as unknown", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.setSessionGetImpl(async ({ sessionID }) => {
        if (sessionID === coord) throw new Error("get failed")
        return { id: sessionID }
      })

      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Delivered despite a failing usage read.",
      })
      expect(final.output.delivered).toBe(true)
      expect(mainPrompts(harness)[0]!.text).toContain("Coordinator: unknown")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("redelivers a final after a failed send with the same ledger usage", async () => {
    const harness = createHarness()
    let fail = true
    const ledger = {
      list: async (rootSessionID: string) => [
        {
          id: "run_retry",
          rootSessionID,
          orders: [
            {
              id: "W1",
              usage: {
                input: 1_000,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              cost: 0.1,
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.setPromptImpl(async () => {
        if (fail) {
          fail = false
          throw new Error("host down")
        }
        return { id: "inbox" }
      })

      await expect(
        escalate(harness, coord, {
          kind: "final",
          outcome: "unverified",
          summary: "First attempt fails.",
        }),
      ).rejects.toThrow(/host down/)
      expect((await runtime.missions.get(delegated.output.missionID))?.final?.delivery).toBe(
        "pending",
      )

      const retried = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "First attempt fails.",
      })
      expect(retried.output.delivered).toBe(true)
      expect((await runtime.missions.get(delegated.output.missionID))?.final?.delivery).toBe(
        "delivered",
      )
      const delivered = mainPrompts(harness).at(-1)!.text
      expect(delivered).toContain("Usage (1 worker): input 1k · output 0 · cost $0.10")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a hung ledger keeps the final deliverable with Usage: unknown", async () => {
    const harness = createHarness()
    const ledger = { list: () => new Promise<any[]>(() => undefined) }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const started = Date.now()
      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Delivered despite a hung ledger.",
      })
      expect(final.output.delivered).toBe(true)
      expect(Date.now() - started).toBeLessThan(2_500)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("Usage: unknown")
      expect(text).not.toContain("Usage: no workers")
      expect(text).toContain("Action:")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a rejecting ledger keeps the final deliverable with Usage: unknown", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (): Promise<any[]> => {
        throw new Error("ledger offline")
      },
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Delivered despite a failed ledger.",
      })
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("Usage: unknown")
      expect(text).not.toContain("Usage: no workers")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("reads the coordinator session exactly once per delivery attempt", async () => {
    const harness = createHarness()
    const ledger = { list: async () => [] }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      let gets = 0
      harness.setSessionGetImpl(async ({ sessionID }) => {
        if (sessionID === coord) gets += 1
        return { id: sessionID }
      })

      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "One coordinator read.",
      })
      expect(final.output.delivered).toBe(true)
      expect(gets).toBe(1)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a maximum-length final still carries usage and action", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (rootSessionID: string) => [
        {
          id: "run_long",
          rootSessionID,
          orders: [
            {
              id: "W1",
              usage: {
                input: 1_000,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              cost: 0.1,
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const evidence = Array.from(
        { length: 8 },
        (_, index) => `evidence ${index} ${"x".repeat(280)}`,
      )
      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "s".repeat(5_000),
        evidence,
      })
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text.length).toBeLessThanOrEqual(6_000)
      expect(text).toContain("Usage (1 worker): input 1k · output 0 · cost $0.10")
      expect(text).toContain("Action:")
      expect(text.indexOf("Usage (")).toBeLessThan(text.indexOf("Action:"))
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("orca_answer", () => {  test("records the answer and resumes the coordinator exactly once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const decision = await escalate(harness, coord, {
        kind: "decision",
        question: "Ship it?",
        options: ["yes", "no"],
      })

      await expect(
        answer(
          harness,
          { missionID: delegated.output.missionID, decisionID: decision.output.id, answer: "yes" },
          "ses_other",
        ),
      ).rejects.toThrow(/mission's main session/)

      const first = await answer(harness, {
        missionID: delegated.output.missionID,
        decisionID: decision.output.id,
        answer: "yes",
      })
      expect(first.output.changed).toBe(true)
      const answerPrompts = coordinatorPrompts(harness, coord).filter((prompt) =>
        prompt.text.includes("Answer for decision"),
      )
      expect(answerPrompts).toHaveLength(1)
      expect(answerPrompts[0]!.text).toContain("yes")

      const second = await answer(harness, {
        missionID: delegated.output.missionID,
        decisionID: decision.output.id,
        answer: "yes",
      })
      expect(second.output.changed).toBe(false)
      expect(
        coordinatorPrompts(harness, coord).filter((prompt) =>
          prompt.text.includes("Answer for decision"),
        ),
      ).toHaveLength(1)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("coordinator lifecycle", () => {
  test("worker completions and idle-with-background never wake the main session", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      for (let index = 0; index < 10; index += 1) {
        harness.feed({
          type: "session.synthetic",
          data: {
            sessionID: coord,
            text: `<background-result state="completed">worker ${index}</background-result>`,
            metadata: { source: "subagent", childID: `ses_child_${index}` },
          },
        })
      }
      for (let index = 0; index < 10; index += 1) {
        await idle(harness, coord, [
          {
            kind: "subagent",
            sessionID: coord,
            childSessionID: `ses_child_${index}`,
            agent: "orca-general",
            description: "worker",
          },
        ])
      }
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(0)
      expect(coordinatorPrompts(harness, coord)).toHaveLength(1) // only the brief
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("nudges once, then marks the mission stalled and notifies main once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      await idle(harness, coord)
      const nudges = coordinatorPrompts(harness, coord).filter((prompt) =>
        prompt.text.startsWith("[orca] Coordinator check"),
      )
      expect(nudges).toHaveLength(1)
      expect(mainPrompts(harness)).toHaveLength(0)

      await idle(harness, coord)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(mainPrompts(harness)[0]!.text).toContain("stalled")

      await idle(harness, coord)
      expect(mainPrompts(harness)).toHaveLength(1)

      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("stalled")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("marks a failed coordinator execution failed and notifies main once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: { message: "provider exploded" } },
      })
      await waitFor(() => mainPrompts(harness).length === 1, "failed notice")
      expect(mainPrompts(harness)[0]!.text).toContain("failed")
      expect(mainPrompts(harness)[0]!.text).toContain("provider exploded")

      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: { message: "provider exploded again" } },
      })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(1)

      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("failed")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("keeps a healthy mission running when a foreign process reports the coordinator agent missing", async () => {
    const harness = createHarness()
    configureDiagnostics(harness.ctx, { enabled: true })
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const foreign = {
        _tag: "AgentNotFoundError",
        agentID: "orca-coordinator",
        message: 'Agent not found: "orca-coordinator"',
      }

      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: foreign },
      })
      await waitFor(
        () =>
          exportDiagnostics(harness.ctx, { order: "oldest" }).events.some(
            (event) => event.errorCode === "foreign_agent_not_found",
          ),
        "foreign agent diagnostic",
      )

      expect(mainPrompts(harness)).toHaveLength(0)
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("running")
      expect(mission?.notices.failed).toBeUndefined()

      const diagnostic = exportDiagnostics(harness.ctx, { order: "oldest" }).events.find(
        (event) => event.errorCode === "foreign_agent_not_found",
      )
      expect(diagnostic?.event).toBe("mission.reconcile.error")
      expect(diagnostic?.outcome).toBe("skipped")
      expect(diagnostic?.errorKind).toBe("unavailable")

      // A repeated foreign failure is still not a mission failure.
      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: foreign },
      })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(0)
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("running")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("fails once when the coordinator agent is genuinely not registered", async () => {
    const harness = createHarness()
    harness.setAgentListImpl(async () => ({ data: [{ id: "orca" }] }))
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const missing = {
        _tag: "AgentNotFoundError",
        agentID: "orca-coordinator",
        message: 'Agent not found: "orca-coordinator"',
      }

      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: missing },
      })
      await waitFor(() => mainPrompts(harness).length === 1, "failed notice")
      expect(mainPrompts(harness)[0]!.text).toContain("failed")
      expect(mainPrompts(harness)[0]!.text).toContain("orca-coordinator")

      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: missing },
      })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("failed")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("treats a failed agent listing as a genuine failure", async () => {
    const harness = createHarness()
    harness.setAgentListImpl(async () => {
      throw new Error("agent listing unavailable")
    })
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      harness.feed({
        type: "session.execution.failed",
        data: {
          sessionID: delegated.output.coordinatorSessionID,
          error: {
            _tag: "AgentNotFoundError",
            agentID: "orca-coordinator",
            message: 'Agent not found: "orca-coordinator"',
          },
        },
      })
      await waitFor(() => mainPrompts(harness).length === 1, "failed notice")
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("failed")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("ignores a shutdown interruption", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      harness.feed({
        type: "session.execution.interrupted",
        data: { sessionID: delegated.output.coordinatorSessionID, reason: "shutdown" },
      })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("cleanup aborts reconciliation and disposes tools and hooks", async () => {
    const harness = createHarness()
    harness.setScanImpl(() => new Promise(() => {}))
    const runtime = await setup(harness)
    const tool = harness.tools.get("orca_delegate")
    expect(tool).toBeDefined()

    runtime.stop()
    await disposeRegistrations(runtime.registrations)

    expect(harness.subscriptions[0]!.signal.aborted).toBe(true)
    expect(harness.disposals).toContain("tool")
    expect(harness.disposals).toContain("session-hook")
    expect(harness.tools.has("orca_delegate")).toBe(false)
  })
})

describe("delivery durability", () => {
  test("reclaims a decision claim left sending by a crashed process", async () => {
    const harness = createHarness()
    const crashed = new MissionStore(crashStorage(harness))
    const mission = await crashed.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_crashed",
      goal: "Recover the decision",
    })
    const added = await crashed.addDecision(mission.id, {
      question: "Proceed after the crash?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    await crashed.claimDecisionDelivery(mission.id, added.decision.id)
    expect((await crashed.get(mission.id))?.decisions[0]?.delivery).toBe("sending")

    // A new store is a new process generation, so the stale claim is reclaimable.
    restartProcess(harness)
    const runtime = await setup(harness)
    try {
      await waitFor(() => mainPrompts(harness).length === 1, "reconciled decision")
      expect(mainPrompts(harness)[0]!.text).toContain(mission.id)
      expect(mainPrompts(harness)[0]!.text).toContain(added.decision.id)
      const recovered = await runtime.missions.get(mission.id)
      expect(recovered?.decisions[0]?.delivery).toBe("delivered")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("reclaims answer, final and notice claims left sending by a crashed process", async () => {
    const harness = createHarness()
    const crashed = new MissionStore(crashStorage(harness))
    const mission = await crashed.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_all",
      goal: "Recover every delivery kind",
    })
    const added = await crashed.addDecision(mission.id, {
      question: "Answered before the crash?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    await crashed.claimDecisionDelivery(mission.id, added.decision.id)
    await crashed.markDecisionDelivered(mission.id, added.decision.id)
    await crashed.answerDecision(mission.id, added.decision.id, "yes")
    await crashed.claimAnswerDelivery(mission.id, added.decision.id)

    const finalMission = await crashed.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_final",
      goal: "Recover a final",
    })
    await crashed.escalateFinal(finalMission.id, {
      outcome: "unverified",
      summary: "Final left in flight",
    })
    await crashed.claimFinalDelivery(finalMission.id)

    const stalled = await crashed.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_stalled",
      goal: "Recover a notice",
    })
    await crashed.update(stalled.id, (record) => {
      record.state = "stalled"
      record.notices.stalled = { at: Date.now(), delivery: "pending" }
    })
    await crashed.claimNoticeDelivery(stalled.id, "stalled")

    restartProcess(harness)
    const runtime = await setup(harness)
    try {
      await waitFor(() => mainPrompts(harness).length === 2, "reconciled final and notice")
      await waitFor(
        () =>
          coordinatorPrompts(harness, "ses_coord_all").filter((prompt) =>
            prompt.text.includes("Answer for decision"),
          ).length === 1,
        "reconciled answer",
      )
      const recovered = await runtime.missions.get(mission.id)
      expect(recovered?.decisions[0]?.answerDelivery).toBe("delivered")
      expect((await runtime.missions.get(finalMission.id))?.final?.delivery).toBe("delivered")
      expect((await runtime.missions.get(stalled.id))?.notices.stalled?.delivery).toBe("delivered")
      expect(
        mainPrompts(harness).filter((prompt) => prompt.text.includes("Final left in flight")),
      ).toHaveLength(1)
      expect(mainPrompts(harness).filter((prompt) => prompt.text.includes("stalled"))).toHaveLength(1)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("retries a failed send on the next reconcile and never marks it delivered", async () => {
    const harness = createHarness()
    let fail = true
    let runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.setPromptImpl(async () => {
        if (fail) {
          fail = false
          throw new Error("host down")
        }
        return { id: "inbox" }
      })
      await expect(
        escalate(harness, coord, {
          kind: "decision",
          question: "Survive a host failure?",
          options: ["yes"],
        }),
      ).rejects.toThrow(/host down/)

      const afterFailure = await runtime.missions.get(delegated.output.missionID)
      expect(afterFailure?.decisions[0]?.delivery).toBe("pending")
      expect(mainPrompts(harness)).toHaveLength(1) // the recorded failed attempt

      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness)
      await waitFor(() => mainPrompts(harness).length === 2, "reconciled retry")
      const afterRestart = await runtime.missions.get(delegated.output.missionID)
      expect(afterRestart?.decisions[0]?.delivery).toBe("delivered")

      // A later restart must not replay the now-delivered decision.
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness)
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(2)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("concurrent escalations of the same decision send once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      let release: (() => void) | undefined
      harness.setPromptImpl(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ id: "inbox" })
          }),
      )

      const first = escalate(harness, coord, {
        kind: "decision",
        question: "Race?",
        options: ["yes"],
      })
      const second = escalate(harness, coord, {
        kind: "decision",
        question: "Race?",
        options: ["yes"],
      })
      await waitFor(() => mainPrompts(harness).length === 1, "first claim")
      release?.()
      const [left, right] = await Promise.all([first, second])
      expect(left.output.id).toBe(right.output.id)
      expect([left.output.delivered, right.output.delivered].filter(Boolean)).toHaveLength(1)
      expect(mainPrompts(harness)).toHaveLength(1)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("migrates legacy delivered booleans on read", async () => {
    const harness = createHarness()
    await harness.ctx.storage.set("orca/mission/rec/mis_legacy", {
      id: "mis_legacy",
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_legacy",
      goal: "Old mission",
      state: "needs-decision",
      decisions: [
        {
          id: "dec_open",
          question: "Open?",
          options: ["yes"],
          status: "open",
          delivered: false,
          at: 1,
        },
        {
          id: "dec_answered",
          question: "Answered?",
          options: ["yes"],
          status: "answered",
          answer: "yes",
          delivered: true,
          answerDelivered: false,
          at: 2,
        },
      ],
      final: { outcome: "unverified", summary: "Old final", delivered: true, at: 3 },
      notices: { stalled: { at: 4, delivered: false } },
      createdAt: 1,
      updatedAt: 4,
      revision: 1,
    })

    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.get("mis_legacy")
    expect(mission?.decisions[0]?.delivery).toBe("pending")
    expect(mission?.decisions[1]?.delivery).toBe("delivered")
    expect(mission?.decisions[1]?.answerDelivery).toBe("pending")
    expect(mission?.final?.delivery).toBe("delivered")
    expect(mission?.notices.stalled?.delivery).toBe("pending")
  })

  test("keeps open decisions and undelivered finals readable while delivery is in flight", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_visible",
      goal: "Stay visible",
    })
    const added = await store.addDecision(mission.id, {
      question: "Still visible?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    await store.claimDecisionDelivery(mission.id, added.decision.id)
    await store.escalateFinal(mission.id, {
      outcome: "unverified",
      summary: "Awaiting delivery",
    })
    await store.claimFinalDelivery(mission.id)

    const visible = await store.get(mission.id)
    expect(visible?.decisions[0]?.status).toBe("superseded")
    expect(visible?.decisions[0]?.delivery).toBe("sending")
    expect(visible?.final?.summary).toBe("Awaiting delivery")
    expect(visible?.final?.delivery).toBe("sending")
  })
})

describe("headline acceptance", () => {  test("decision, ten worker completions, restart, answer, final: exactly one of each delivery", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = verifiedLedger(true, fingerprint)
    let runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const missionID = delegated.output.missionID

      const decision = await escalate(harness, coord, {
        kind: "decision",
        question: "May I publish to the public registry?",
        options: ["publish", "hold"],
        recommendation: "hold",
      })
      expect(decision.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(1)

      for (let index = 0; index < 10; index += 1) {
        harness.feed({
          type: "session.synthetic",
          data: {
            sessionID: coord,
            text: `<background-result state="completed">worker ${index} done</background-result>`,
            metadata: { source: "subagent", childID: `ses_worker_${index}` },
          },
        })
        await idle(harness, coord, [
          {
            kind: "subagent",
            sessionID: coord,
            childSessionID: `ses_worker_${index}`,
            agent: "orca-general",
            description: "worker",
          },
        ])
      }
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(harness.prompts.filter((prompt) => prompt.text.includes("Coordinator check"))).toHaveLength(0)

      // Restart the plugin against the same storage.
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness, undefined, { ledger })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(1)

      const answered = await answer(harness, {
        missionID,
        decisionID: decision.output.id,
        answer: "publish",
      })
      expect(answered.output.changed).toBe(true)
      const answerPrompts = coordinatorPrompts(harness, coord).filter((prompt) =>
        prompt.text.includes("Answer for decision"),
      )
      expect(answerPrompts).toHaveLength(1)
      expect(answerPrompts[0]!.text).toContain("publish")

      // Answering twice after the restart stays a no-op.
      const again = await answer(harness, {
        missionID,
        decisionID: decision.output.id,
        answer: "publish",
      })
      expect(again.output.changed).toBe(false)
      expect(
        coordinatorPrompts(harness, coord).filter((prompt) =>
          prompt.text.includes("Answer for decision"),
        ),
      ).toHaveLength(1)

      const final = await escalate(harness, coord, {
        kind: "final",
        outcome: "verified",
        summary: "Published and verified.",
        evidence: ["bun test"],
      })
      expect(final.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(2)
      expect(mainPrompts(harness)[1]!.text).toContain("verified")

      runtime.stop()
      await disposeRegistrations(runtime.registrations)
      runtime = await setup(harness, undefined, { ledger })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(2)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("nudge lifecycle", () => {
  test("own background is progress, so a quiet idle nudges again instead of stalling", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      await idle(harness, coord)
      expect(nudgePrompts(harness, coord)).toHaveLength(1)

      await idle(harness, coord, [{ kind: "subagent", sessionID: coord, childSessionID: "w1" }])
      let mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.nudgedAt).toBeUndefined()
      expect(mission?.state).toBe("running")

      await idle(harness, coord)
      expect(nudgePrompts(harness, coord)).toHaveLength(2)
      expect(mainPrompts(harness)).toHaveLength(0)
      mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("running")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("an open decision keeps an empty idle silent", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await escalate(harness, coord, {
        kind: "decision",
        question: "Wait for the human?",
        options: ["yes"],
      })
      await idle(harness, coord)
      expect(nudgePrompts(harness, coord)).toHaveLength(0)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("needs-decision")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("descendant-owned background follows the nudge path", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await idle(harness, coord, [
        { kind: "shell", sessionID: "ses_worker", shellID: "sh_1", command: "sleep 100" },
      ])
      expect(nudgePrompts(harness, coord)).toHaveLength(1)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("an undefined background is unknown-host silence", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await idle(harness, coord, undefined)
      expect(nudgePrompts(harness, coord)).toHaveLength(0)
      expect(mainPrompts(harness)).toHaveLength(0)
      expect((await runtime.missions.get(delegated.output.missionID))?.nudgedAt).toBeUndefined()
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a stalled mission revives on progress and can stall again later", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID

      await idle(harness, coord)
      await idle(harness, coord)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("stalled")

      await idle(harness, coord, [{ kind: "shell", sessionID: coord, shellID: "sh_1", command: "x" }])
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("running")

      await idle(harness, coord)
      expect(nudgePrompts(harness, coord)).toHaveLength(2)
      await idle(harness, coord)
      expect(mainPrompts(harness)).toHaveLength(2)
      expect((await runtime.missions.get(delegated.output.missionID))?.state).toBe("stalled")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a failed nudge send releases the nudge state", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      let fail = true
      harness.setPromptImpl(async () => {
        if (fail) {
          fail = false
          throw new Error("host down")
        }
        return { id: "inbox" }
      })

      await idle(harness, coord)
      expect((await runtime.missions.get(delegated.output.missionID))?.nudgedAt).toBeUndefined()
      await idle(harness, coord)
      expect(nudgePrompts(harness, coord)).toHaveLength(2)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("terminal invariants", () => {
  test("a final closes open decisions and rejects later decisions and answers", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_terminal",
      goal: "Close cleanly",
    })
    const added = await store.addDecision(mission.id, {
      question: "Still open?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    await store.escalateFinal(mission.id, {
      outcome: "unverified",
      summary: "Done.",
    })

    const closed = await store.get(mission.id)
    expect(closed?.decisions[0]?.status).toBe("superseded")
    expect(closed?.state).toBe("done")
    const claim = await store.claimDecisionDelivery(mission.id, added.decision.id)
    expect(claim?.deliver).toBe(false)
    await expect(
      store.addDecision(mission.id, { question: "Too late?", options: ["yes"] }),
    ).rejects.toThrow(/already finished/)
    await expect(store.answerDecision(mission.id, added.decision.id, "yes")).rejects.toThrow(
      /already finished/,
    )
  })

  test("a final after a failure is rejected with an honest error", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: { message: "provider exploded" } },
      })
      await waitFor(() => mainPrompts(harness).length === 1, "failed notice")
      await expect(
        escalate(harness, coord, {
          kind: "final",
          outcome: "unverified",
          summary: "Too late.",
        }),
      ).rejects.toThrow(/already failed/)
      expect(mainPrompts(harness)).toHaveLength(1)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("parallel decision and final leave no open decision", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await Promise.allSettled([
        escalate(harness, coord, {
          kind: "decision",
          question: "Race the final?",
          options: ["yes", "no"],
        }),
        escalate(harness, coord, {
          kind: "final",
          outcome: "unverified",
          summary: "Finished.",
        }),
      ])
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.final?.summary).toBe("Finished.")
      expect(mission?.decisions.every((decision) => decision.status !== "open")).toBe(true)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("parallel answer and final cannot flip the mission back to running", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const decision = await escalate(harness, coord, {
        kind: "decision",
        question: "Answer and finish together?",
        options: ["yes", "no"],
      })
      await Promise.allSettled([
        answer(harness, {
          missionID: delegated.output.missionID,
          decisionID: decision.output.id,
          answer: "yes",
        }),
        escalate(harness, coord, {
          kind: "final",
          outcome: "unverified",
          summary: "Finished together.",
        }),
      ])
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.final).toBeDefined()
      expect(mission?.state).toBe("done")
      expect(mission?.decisions.every((entry) => entry.status !== "open")).toBe(true)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("orca_delegate isolation default", () => {
  test("defaults to shared isolation and records it additively", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      expect(delegated.output.isolation).toBe("shared")
      expect(delegated.output.worktree).toBeUndefined()
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.isolation).toBe("shared")
      expect(mission?.worktree).toBeUndefined()
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("verified finals", () => {
  test("rejects verified when no run is rooted at the coordinator", async () => {
    const harness = createHarness()
    const runtime = await setup(harness, undefined, { ledger: verifiedLedger(false) })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Claimed.",
        }),
      ).rejects.toThrow(/orca_verify/)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified with zero orders", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (root: string) => [{ id: "run_empty", rootSessionID: root, orders: [] }],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Nothing proven.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when a verdict or fingerprint is missing", async () => {
    for (const order of [
      { files: ["src/a.ts"], stage: "verified" },
      { files: ["src/a.ts"], stage: "verified", verify: { verdict: "verified" } },
    ]) {
      const harness = createHarness()
      const ledger = {
        list: async (root: string) => [{ id: "run_incomplete", rootSessionID: root, orders: [order] }],
      }
      const runtime = await setup(harness, undefined, { ledger })
      try {
        const delegated = await delegate(harness, runtime)
        await expect(
          escalate(harness, delegated.output.coordinatorSessionID, {
            kind: "final",
            outcome: "verified",
            summary: "Incomplete proof.",
          }),
        ).rejects.toThrow(/orca_verify/)
      } finally {
        await runtime.stop()
        await disposeRegistrations(runtime.registrations)
      }
    }
  })

  test("rejects verified when the working tree changed", async () => {
    const harness = createHarness()
    const runtime = await setup(harness, undefined, {
      ledger: verifiedLedger(true, "fingerprint_from_an_older_tree"),
    })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Stale proof.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when the current tree cannot be read", async () => {
    const harness = createHarness()
    harness.ctx.vcs = undefined
    const runtime = await setup(harness, undefined, { ledger: verifiedLedger(true, "any") })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Unreadable proof.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("accepts verified when every order and fingerprint matches", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const runtime = await setup(harness, undefined, {
      ledger: verifiedLedger(true, fingerprint),
    })
    try {
      const delegated = await delegate(harness, runtime)
      const final = await escalate(harness, delegated.output.coordinatorSessionID, {
        kind: "final",
        outcome: "verified",
        summary: "Proven.",
      })
      expect(final.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(mainPrompts(harness)[0]!.text).toContain("finished: verified")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when only a fan-out run is rooted at the coordinator", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_fanout",
          rootSessionID: root,
          fanout: true,
          orders: [{ stage: "returned" }],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Fan-out is not proof.",
        }),
      ).rejects.toThrow(/orca_verify/)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a fan-out run neither proves nor blocks a verified write run", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
        {
          id: "run_fanout",
          rootSessionID: root,
          fanout: true,
          orders: [{ stage: "running" }, { stage: "returned" }],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const final = await escalate(harness, delegated.output.coordinatorSessionID, {
        kind: "final",
        outcome: "verified",
        summary: "Proven by the write run.",
      })
      expect(final.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(1)
      expect(mainPrompts(harness)[0]!.text).toContain("finished: verified")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("accepts verified with a reviewed report-only run alongside a proof write run", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
        {
          id: "run_reports",
          rootSessionID: root,
          orders: [
            {
              files: [],
              stage: "returned",
              verify: { verdict: "reviewed", fingerprint },
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const final = await escalate(harness, delegated.output.coordinatorSessionID, {
        kind: "final",
        outcome: "verified",
        summary: "Proven by writes, reports reviewed.",
      })
      expect(final.output.delivered).toBe(true)
      expect(mainPrompts(harness)[0]!.text).toContain("finished: verified")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when only reviewed report-only runs exist", async () => {
    const harness = createHarness()
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_reports",
          rootSessionID: root,
          orders: [
            { files: [], stage: "returned", verify: { verdict: "reviewed" } },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Reviews are not proof.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when a report-only order in a proof run is not reviewed", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_mixed",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
            { files: [], stage: "returned", verify: { verdict: "unverified" } },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "One report was not reviewed.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects verified when a blocking report-only run is rooted at the coordinator", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
        {
          id: "run_report_failed",
          rootSessionID: root,
          orders: [{ files: [], stage: "failed" }],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "A blocking report exists.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("accepts a reviewed run whose evidence is current and inside a write scope", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
        {
          id: "run_review",
          rootSessionID: root,
          orders: [
            {
              files: [],
              stage: "returned",
              verify: {
                verdict: "reviewed",
                fingerprint,
                unattributed: ["src/a.ts"],
              },
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      const final = await escalate(harness, delegated.output.coordinatorSessionID, {
        kind: "final",
        outcome: "verified",
        summary: "Review evidence is current.",
      })
      expect(final.output.delivered).toBe(true)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects a reviewed run whose unattributed path no write order covers", async () => {
    const harness = createHarness()
    const fingerprint = await currentTreeFingerprint(harness.ctx)
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["src/a.ts"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
        {
          id: "run_review",
          rootSessionID: root,
          orders: [
            {
              files: [],
              stage: "returned",
              verify: {
                verdict: "reviewed",
                fingerprint,
                unattributed: ["stray.txt"],
              },
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "Review evidence contains a stray path.",
        }),
      ).rejects.toThrow(/stray\.txt/)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects a reviewed run with a stale or missing evidence fingerprint", async () => {
    for (const verify of [
      { verdict: "reviewed", unattributed: [] },
      { verdict: "reviewed", fingerprint: "old_tree", unattributed: [] },
    ]) {
      const harness = createHarness()
      const fingerprint = await currentTreeFingerprint(harness.ctx)
      const ledger = {
        list: async (root: string) => [
          {
            id: "run_write",
            rootSessionID: root,
            orders: [
              {
                files: ["src/a.ts"],
                stage: "verified",
                verify: { verdict: "verified", fingerprint },
              },
            ],
          },
          {
            id: "run_review",
            rootSessionID: root,
            orders: [{ files: [], stage: "returned", verify }],
          },
        ],
      }
      const runtime = await setup(harness, undefined, { ledger })
      try {
        const delegated = await delegate(harness, runtime)
        await expect(
          escalate(harness, delegated.output.coordinatorSessionID, {
            kind: "final",
            outcome: "verified",
            summary: "Review evidence is stale.",
          }),
        ).rejects.toThrow(/run_review|orca_verify/)
      } finally {
        await runtime.stop()
        await disposeRegistrations(runtime.registrations)
      }
    }
  })

  test("rejects verified when no ledger is wired", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      await expect(
        escalate(harness, delegated.output.coordinatorSessionID, {
          kind: "final",
          outcome: "verified",
          summary: "No proof.",
        }),
      ).rejects.toThrow(/orca_verify/)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("delegation failure and reconciliation", () => {
  test("a failed first prompt marks the mission failed and sends one notice", async () => {
    const harness = createHarness()
    let prompts = 0
    harness.setPromptImpl(async () => {
      prompts += 1
      if (prompts === 1) throw new Error("coordinator prompt failed")
      return { id: "inbox" }
    })
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      await waitFor(() => mainPrompts(harness).length === 1, "first-prompt failure notice")
      expect(mainPrompts(harness)[0]!.text).toContain("failed")
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("failed")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("reconciliation continues past a deleted coordinator session", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_dead",
      goal: "The coordinator is gone",
    })
    const survivor = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_alive",
      goal: "The coordinator survives",
    })
    await store.addDecision(survivor.id, {
      question: "Survive?",
      options: ["yes"],
    })
    harness.setSessionGetImpl(async ({ sessionID }) => {
      if (sessionID === "ses_dead") {
        const error = new Error(`Session ${sessionID} not found`)
        error.name = "SessionNotFoundError"
        throw error
      }
      return { id: sessionID }
    })
    const runtime = await setup(harness)
    try {
      await waitFor(() => mainPrompts(harness).length === 2, "deleted-session notice and survivor")
      expect(mainPrompts(harness).some((prompt) => prompt.text.includes("ses_dead"))).toBe(false)
      expect(mainPrompts(harness).some((prompt) => prompt.text.includes("The coordinator is gone"))).toBe(true)
      expect(mainPrompts(harness).some((prompt) => prompt.text.includes("Survive?"))).toBe(true)
      const survivorMission = await runtime.missions.get(survivor.id)
      expect(survivorMission?.decisions[0]?.delivery).toBe("delivered")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("store overlap and read cost", () => {
  test("two stores over one storage do not double-nudge or double-claim", async () => {
    const harness = createHarness()
    const first = new MissionStore(harness.ctx.storage as any)
    const second = new MissionStore(harness.ctx.storage as any)
    const mission = await first.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_shared",
      goal: "Share a store",
    })

    const notes = await Promise.all([
      first.noteCoordinatorIdle(mission.id),
      second.noteCoordinatorIdle(mission.id),
    ])
    expect(notes.filter((note) => note?.action === "nudge")).toHaveLength(1)

    const added = await first.addDecision(mission.id, {
      question: "Deliver once?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    const claims = await Promise.all([
      first.claimDecisionDelivery(mission.id, added.decision.id),
      second.claimDecisionDelivery(mission.id, added.decision.id),
    ])
    expect(claims.filter((claim) => claim?.deliver)).toHaveLength(1)
  })

  test("a coordinator lookup and a non-coordinator idle do no writes and no scan", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await sleep(20)

      harness.counts.get = 0
      harness.counts.set = 0
      harness.counts.remove = 0
      harness.counts.scan = 0
      const ref = await runtime.missions.findByCoordinator(coord)
      expect(ref?.id).toBe(delegated.output.missionID)
      expect(harness.counts.set).toBe(0)
      expect(harness.counts.remove).toBe(0)
      expect(harness.counts.scan).toBe(0)

      harness.counts.get = 0
      harness.counts.set = 0
      harness.counts.remove = 0
      harness.counts.scan = 0
      await idle(harness, "ses_unknown", [])
      // One keyed read primes the negative cache; no scan and no write.
      expect(harness.counts.get).toBe(1)
      expect(harness.counts.set).toBe(0)
      expect(harness.counts.remove).toBe(0)
      expect(harness.counts.scan).toBe(0)

      // The miss is cached: a second unknown idles with no storage read.
      harness.counts.get = 0
      harness.counts.set = 0
      harness.counts.remove = 0
      harness.counts.scan = 0
      await idle(harness, "ses_unknown", [])
      expect(harness.counts.get).toBe(0)
      expect(harness.counts.set).toBe(0)
      expect(harness.counts.remove).toBe(0)
      expect(harness.counts.scan).toBe(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("stop aborts an in-flight delivery promptly and releases its claim", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_slow",
      goal: "Slow delivery",
    })
    const added = await store.addDecision(mission.id, {
      question: "Wait for me?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")

    harness.setPromptImpl(() => new Promise(() => {}))
    const runtime = await setup(harness)
    await waitFor(() => mainPrompts(harness).length === 1, "in-flight delivery")

    let stopped = false
    const stopPromise = runtime.stop().then(() => {
      stopped = true
    })
    await stopPromise
    expect(stopped).toBe(true)
    const released = await store.get(mission.id)
    expect(released?.decisions[0]?.delivery).toBe("pending")
  })

  test("hook and event storage errors are contained", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    const originalGet = harness.ctx.storage.get
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await sleep(20)
      harness.ctx.storage.get = async () => {
        throw new Error("storage offline")
      }
      await expect(idle(harness, coord, [])).resolves.toBeUndefined()
      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: { message: "boom" } },
      })
      await sleep(20)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      harness.ctx.storage.get = originalGet
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("inherits the main model and tags coordinator metadata", async () => {
    const harness = createHarness()
    const model = { providerID: "opencode-go", id: "test-model" }
    harness.sessions.set("ses_main", { id: "ses_main", model })
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const created = harness.creates[harness.creates.length - 1]!
      expect(created.model).toEqual(model)
      expect(created.metadata?.orcaMissionID).toBe(delegated.output.missionID)
      expect(created.parentID).toBeUndefined()
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("coordinatorParent opt-in passes parentID", async () => {
    const harness = createHarness()
    const runtime = await setup(harness, undefined, { coordinatorParent: true })
    try {
      await delegate(harness, runtime)
      const created = harness.creates[harness.creates.length - 1]!
      expect(created.parentID).toBe("ses_main")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("mission review follow-ups", () => {
  test("a duplicate final retries a send that previously failed", async () => {
    const harness = createHarness()
    let failMainSend = true
    harness.setPromptImpl(async (input: any) => {
      if (input.sessionID === "ses_main" && failMainSend) {
        failMainSend = false
        throw new Error("send failed")
      }
      return { id: "inbox" }
    })
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await expect(
        escalate(harness, coord, {
          kind: "final",
          outcome: "unverified",
          summary: "First send fails.",
        }),
      ).rejects.toThrow(/send failed/)
      expect(mainPrompts(harness)).toHaveLength(1)

      const retried = await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "First send fails.",
      })
      expect(retried.output.duplicate).toBe(true)
      expect(retried.output.delivered).toBe(true)
      expect(mainPrompts(harness)).toHaveLength(2)
      expect(mainPrompts(harness)[1]!.text).toContain("finished: unverified")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("stale decisions and revived stall notices are not sent", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const done = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_done_decision",
      goal: "Finished mission keeps a decision pending",
    })
    await store.addDecision(done.id, { question: "Too late?", options: ["yes"] })
    await store.update(done.id, (mission) => {
      mission.state = "done"
    })

    const revived = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_revived_notice",
      goal: "Revived before its stall notice went out",
    })
    await store.update(revived.id, (mission) => {
      mission.state = "running"
      mission.notices.stalled = { at: Date.now(), delivery: "pending" }
    })

    const runtime = await setup(harness)
    try {
      await sleep(30)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a failed mission supersedes every open decision", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await escalate(harness, coord, {
        kind: "decision",
        question: "Still answerable?",
        options: ["yes", "no"],
      })
      harness.feed({
        type: "session.execution.failed",
        data: { sessionID: coord, error: { message: "coordinator crashed" } },
      })
      await sleep(30)
      const mission = await runtime.missions.get(delegated.output.missionID)
      expect(mission?.state).toBe("failed")
      expect(mission?.decisions.every((decision) => decision.status !== "open")).toBe(true)
      expect(mainPrompts(harness).some((prompt) => prompt.text.includes("Still answerable?"))).toBe(
        true,
      )
      expect(mainPrompts(harness).some((prompt) => prompt.text.includes("failed"))).toBe(true)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("an answer accepted before a final is not delivered after it", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_answer_after_final",
      goal: "Answer raced the final",
    })
    const added = await store.addDecision(mission.id, {
      question: "Continue?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    await store.answerDecision(mission.id, added.decision.id, "yes")
    await store.escalateFinal(mission.id, {
      outcome: "unverified",
      summary: "Finished first.",
    })

    restartProcess(harness)
    const runtime = await setup(harness)
    try {
      await sleep(40)
      expect(
        coordinatorPrompts(harness, "ses_answer_after_final").filter((prompt) =>
          prompt.text.includes("Answer for decision"),
        ),
      ).toHaveLength(0)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("the final action line survives evidence clipping", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      const evidence = Array.from({ length: 40 }, (_, index) => `${index}: ${"x".repeat(500)}`)
      await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Done.",
        evidence,
      })
      const text = mainPrompts(harness)[0]!.text
      expect(text.startsWith(`[orca] Mission ${delegated.output.missionID} finished: unverified`)).toBe(
        true,
      )
      expect(text).toContain("Action: Report the outcome and summary to the human.")
      expect(text.indexOf("Action:")).toBeLessThan(text.indexOf("Evidence:"))
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a decision is capped at five options and the ref reports the exact count", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const coord = delegated.output.coordinatorSessionID
      await expect(
        escalate(harness, coord, {
          kind: "decision",
          question: "Pick one",
          options: ["1", "2", "3", "4", "5", "6"],
        }),
      ).rejects.toThrow(/at most 5 options/)

      const added = await runtime.missions.addDecision(delegated.output.missionID, {
        question: "Six stored directly",
        options: ["1", "2", "3", "4", "5", "6"],
      })
      expect(added).toBeDefined()
      for (let index = 0; index < 5; index += 1) {
        await runtime.missions.addDecision(delegated.output.missionID, {
          question: `Extra decision ${index}`,
          options: ["yes"],
        })
      }
      const ref = await runtime.missions.findByCoordinator(coord)
      expect(ref?.openDecisionCount).toBe(6)
      expect(ref?.openDecisions).toHaveLength(5)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("delegate description names every wake-up source", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const description = String(harness.tools.get("orca_delegate")?.description ?? "")
      expect(description).toContain("decision")
      expect(description).toContain("stalled")
      expect(description).toContain("failed")
      expect(description).toContain("final report")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("two parallel delegates keep both index entries", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const [first, second] = await Promise.all([
        delegate(harness, runtime, "First mission"),
        delegate(harness, runtime, "Second mission"),
      ])
      const missions = await runtime.missions.listByMain("ses_main")
      expect(missions.map((mission) => mission.id).sort()).toEqual(
        [first.output.missionID, second.output.missionID].sort(),
      )
      expect((harness.values.get("orca/mission/index") as string[]).sort()).toEqual(
        [first.output.missionID, second.output.missionID].sort(),
      )
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("one corrupt record does not block reconciliation", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const survivor = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_survivor",
      goal: "Survive a corrupt neighbour",
    })
    await store.addDecision(survivor.id, { question: "Survive?", options: ["yes"] })
    harness.values.set("orca/mission/rec/mis_corrupt", "{not json")
    harness.values.set("orca/mission/index", [survivor.id, "mis_corrupt"])

    const runtime = await setup(harness)
    try {
      await waitFor(() => mainPrompts(harness).length === 1, "survivor decision")
      expect(mainPrompts(harness)[0]!.text).toContain("Survive?")
      expect((await runtime.missions.get(survivor.id))?.decisions[0]?.delivery).toBe(
        "delivered",
      )
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("startup liveness does not nudge while the ledger has open orders", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_open_orders",
      goal: "Workers still running",
    })
    harness.sessions.set("ses_open_orders", {
      id: "ses_open_orders",
      time: { idle: Date.now(), busy: 1 },
    })
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_open",
          rootSessionID: root,
          orders: [{ stage: "running" }],
        },
      ],
    }
    const runtime = await setup(harness, undefined, { ledger })
    try {
      await sleep(50)
      expect(nudgePrompts(harness, "ses_open_orders")).toHaveLength(0)
      expect((await runtime.missions.get(mission.id))?.state).toBe("running")
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("an unsent nudge after a crash is retried instead of stalling", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_nudge_crash",
      goal: "Nudge lost in the crash",
    })
    const noted = await store.noteCoordinatorIdle(mission.id)
    expect(noted?.action).toBe("nudge")
    expect((await store.get(mission.id))?.nudgeDelivery).toBe("pending")
    harness.sessions.set("ses_nudge_crash", {
      id: "ses_nudge_crash",
      time: { idle: Date.now(), busy: 1 },
    })

    restartProcess(harness)
    const runtime = await setup(harness, undefined, { ledger: verifiedLedger(false) })
    try {
      await waitFor(() => nudgePrompts(harness, "ses_nudge_crash").length === 1, "retried nudge")
      await sleep(10)
      expect(nudgePrompts(harness, "ses_nudge_crash")).toHaveLength(1)
      expect(
        mainPrompts(harness).filter((prompt) => prompt.text.includes("stalled")),
      ).toHaveLength(0)
      const recovered = await runtime.missions.get(mission.id)
      expect(recovered?.state).toBe("running")
      expect(recovered?.nudgedAt).toBeDefined()
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("stop returns when a storage read hangs", async () => {
    const harness = createHarness()
    const originalGet = harness.ctx.storage.get
    harness.ctx.storage.get = async (key: string) => {
      if (key === "orca/mission/index") return new Promise(() => {})
      return originalGet(key)
    }
    const runtime = await setup(harness)
    try {
      await sleep(10)
      const start = Date.now()
      await runtime.stop()
      expect(Date.now() - start).toBeLessThan(3_500)
    } finally {
      harness.ctx.storage.get = originalGet
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("two storage wrappers over one backing map do not double-send", async () => {
    const harness = createHarness()
    const wrapperA = {
      get: (key: string) => harness.ctx.storage.get(key),
      set: (key: string, value: unknown) => harness.ctx.storage.set(key, value),
      remove: (key: string) => harness.ctx.storage.remove(key),
      scan: (input: any) => harness.ctx.storage.scan(input),
    }
    const first = new MissionStore(wrapperA as any)
    const wrapperB = {
      get: (key: string) => harness.ctx.storage.get(key),
      set: (key: string, value: unknown) => harness.ctx.storage.set(key, value),
      remove: (key: string) => harness.ctx.storage.remove(key),
      scan: (input: any) => harness.ctx.storage.scan(input),
    }
    const second = new MissionStore(wrapperB as any)
    const mission = await first.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_wrapped",
      goal: "One process, two wrappers",
    })
    const added = await first.addDecision(mission.id, {
      question: "Deliver once?",
      options: ["yes"],
    })
    if (!added) throw new Error("decision missing")
    const claims = await Promise.all([
      first.claimDecisionDelivery(mission.id, added.decision.id),
      second.claimDecisionDelivery(mission.id, added.decision.id),
    ])
    expect(claims.filter((claim) => claim?.deliver)).toHaveLength(1)
  })

  test("orca_resume guards its caller and revives a stalled mission once", async () => {
    const harness = createHarness()
    const runtime = await setup(harness)
    try {
      const delegated = await delegate(harness, runtime)
      const missionID = delegated.output.missionID
      const coord = delegated.output.coordinatorSessionID
      const tool = harness.tools.get("orca_resume")
      await expect(
        tool.execute({ missionID, note: "go" }, { agent: "orca-general", sessionID: "ses_main" }),
      ).rejects.toThrow(/main Orca agent/)
      harness.sessions.set("ses_child", { id: "ses_child", parentID: "ses_main" })
      const childMission = await runtime.missions.create({
        mainSessionID: "ses_child",
        coordinatorSessionID: "ses_child_coord",
        goal: "Child-owned mission",
      })
      await expect(
        tool.execute(
          { missionID: childMission.id, note: "go" },
          { agent: "orca", sessionID: "ses_child" },
        ),
      ).rejects.toThrow(/top-level/)
      await expect(
        tool.execute({ missionID, note: "go" }, { agent: "orca", sessionID: "ses_other" }),
      ).rejects.toThrow(/main session/)

      await runtime.missions.update(missionID, (mission) => {
        mission.state = "stalled"
        mission.nudgedAt = Date.now()
        mission.nudgeDelivery = "sent"
      })
      const resumed = await tool.execute(
        { missionID, note: "continue from here" },
        { agent: "orca", sessionID: "ses_main" },
      )
      expect(resumed.output.state).toBe("running")
      const revived = await runtime.missions.get(missionID)
      expect(revived?.nudgedAt).toBeUndefined()
      expect(
        coordinatorPrompts(harness, coord).filter((prompt) =>
          prompt.text.includes("continue from here"),
        ),
      ).toHaveLength(1)

      await escalate(harness, coord, {
        kind: "final",
        outcome: "unverified",
        summary: "Finished.",
      })
      await expect(
        tool.execute({ missionID, note: "again" }, { agent: "orca", sessionID: "ses_main" }),
      ).rejects.toThrow(/already done/)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("noteProgress revives a stall and is a no-op for unknown or terminal missions", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_progress",
      goal: "Progress by coordinator id",
    })
    await store.update(mission.id, (record) => {
      record.state = "stalled"
      record.nudgedAt = Date.now()
      record.nudgeDelivery = "sent"
      record.notices.stalled = { at: Date.now(), delivery: "pending" }
    })
    await store.noteProgress("ses_progress")
    const revived = await store.get(mission.id)
    expect(revived?.state).toBe("running")
    expect(revived?.nudgedAt).toBeUndefined()
    expect(revived?.notices.stalled?.delivery).toBe("delivered")

    await expect(store.noteProgress("ses_unknown")).resolves.toBeUndefined()

    await store.escalateFinal(mission.id, { outcome: "unverified", summary: "Done." })
    await store.noteProgress("ses_progress")
    expect((await store.get(mission.id))?.state).toBe("done")
  })
})

describe("liveness not-found matching", () => {
  test("a generic 404 message does not fail a live mission", async () => {
    const harness = createHarness()
    const store = new MissionStore(harness.ctx.storage as any)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_generic_404",
      goal: "A provider said not found",
    })
    harness.setSessionGetImpl(async () => {
      throw new Error("upstream 404: not found")
    })
    const runtime = await setup(harness)
    try {
      await sleep(40)
      expect((await runtime.missions.get(mission.id))?.state).toBe("running")
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("mission change observer", () => {
  function memory(): { storage: any; values: Map<string, unknown> } {
    const values = new Map<string, unknown>()
    return {
      values,
      storage: {
        async get(key: string) {
          return values.get(key)
        },
        async set(key: string, value: unknown) {
          values.set(key, value)
        },
        async remove(key: string) {
          values.delete(key)
        },
      },
    }
  }

  test("fires on create, decision, answer, final and resume", async () => {
    const { storage } = memory()
    const changes: string[] = []
    const store = new MissionStore(storage, (mission) => {
      changes.push(`${mission.id}:${mission.state}:${mission.revision}`)
    })
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord",
      goal: "goal",
    })
    const decision = await store.addDecision(mission.id, {
      question: "Ship?",
      options: ["yes", "no"],
    })
    await store.answerDecision(mission.id, decision!.decision.id, "yes")
    await store.update(mission.id, (record) => {
      record.state = "stalled"
    })
    await store.recordProgress(mission.id)
    await store.escalateFinal(mission.id, { outcome: "verified", summary: "done" })

    expect(changes.length).toBeGreaterThanOrEqual(5)
    expect(changes[0]).toBe(`${mission.id}:running:0`)
    expect(changes.at(-1)).toContain(":done:")
  })

  test("a throwing observer never fails the mutation", async () => {
    const { storage } = memory()
    const store = new MissionStore(storage, () => {
      throw new Error("observer down")
    })
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord",
      goal: "goal",
    })
    expect(mission.id).toBeString()
    expect((await store.get(mission.id))?.goal).toBe("goal")
  })

  test("a resume timestamp is persisted and read back", async () => {
    const { storage } = memory()
    const store = new MissionStore(storage)
    const mission = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord",
      goal: "goal",
    })
    await store.update(mission.id, (record) => {
      record.state = "stalled"
    })
    await store.recordProgress(mission.id)

    const reopened = new MissionStore(storage)
    const stored = await reopened.get(mission.id)
    expect(stored?.state).toBe("running")
    expect(stored?.resumedAt).toHaveLength(1)
    expect(typeof stored?.resumedAt?.[0]).toBe("number")
  })
})

describe("releaseSendingClaims", () => {
  test("only rewrites and announces missions that hold a sending claim", async () => {
    const values = new Map<string, unknown>()
    const storage = {
      async get(key: string) {
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        values.set(key, value)
      },
      async remove(key: string) {
        values.delete(key)
      },
    }
    const changes: string[] = []
    const store = new MissionStore(storage, (mission) => changes.push(mission.id))
    const claimed = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_a",
      goal: "claimed",
    })
    const quiet = await store.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord_b",
      goal: "quiet",
    })
    const decision = await store.addDecision(claimed.id, {
      question: "Ship?",
      options: ["yes"],
    })
    await store.claimDecisionDelivery(claimed.id, decision!.decision.id)
    changes.length = 0
    const quietRevision = (await store.get(quiet.id))!.revision

    await store.releaseSendingClaims()

    expect(changes).toEqual([claimed.id])
    expect((await store.get(claimed.id))!.decisions[0]!.delivery).toBe("pending")
    expect((await store.get(quiet.id))!.revision).toBe(quietRevision)
  })
})
