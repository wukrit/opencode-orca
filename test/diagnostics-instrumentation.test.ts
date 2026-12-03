import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { MissionLookup } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  configureDiagnostics,
  diagnosticsHealth,
  exportDiagnostics,
  hashSessionID,
  resetDiagnosticsForTests,
} from "../src/orca/diagnostics.ts"
import { registerDispatch } from "../src/orca/dispatch.ts"
import { registerVerify } from "../src/orca/verify.ts"
import type {
  CreateRunInput,
  LedgerStore,
  Order,
  Run,
  VerifyOutput,
} from "../src/orca/types.ts"

const LIVE_MISSIONS: MissionLookup = {
  findByCoordinator: async (sessionID: string) => ({
    id: "mission_test",
    mainSessionID: "ses_main",
    coordinatorSessionID: sessionID,
    state: "running",
    goal: "diagnostics mission",
    updatedAt: 0,
  }),
  listByMain: async () => [],
}

function makeOrder(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: "secret goal",
    files: ["src/a.ts"],
    acceptance: ["bun test"],
    agent: "orca-general",
    prompt: "secret prompt",
    stage: "returned",
    createdAt: 1,
    ...overrides,
  }
}

function makeRun(orders: Order[], overrides: Partial<Run> = {}): Run {
  return {
    id: "run_test",
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
    baseline: {
      capturedAt: 1,
      paths: [],
      untracked: [],
      diffHash: "x",
      entries: [],
    },
    orders,
    decisions: [],
    notified: {},
    ...overrides,
  }
}

function diffEntry(file: string, patch = `@@ ${file} @@\n+changed`) {
  return { file, patch, additions: 1, deletions: 0, status: "modified" }
}

function statusEntry(file: string, status = "modified") {
  return { file, status }
}

function eventsOf(ctx: OrcaContext) {
  return exportDiagnostics(ctx, { order: "oldest" }).events
}

afterEach(() => {
  resetDiagnosticsForTests()
})

interface DispatchHarnessOptions {
  createError?: Error
  subagent?: (input: any) => unknown
}

async function makeDispatchHarness(options: DispatchHarnessOptions = {}) {
  let tool: any
  const stages: { orderID: string; stage: string; patch?: Partial<Order> }[] = []
  const spawns: { name: string; input: any }[] = []
  const run = makeRun([])

  const store = {
    create: async (input: CreateRunInput) => {
      if (options.createError) throw options.createError
      run.orders = input.orders.map((order) => ({ ...order, stage: "queued" as const }))
      run.baseline = input.baseline
      return run
    },
    get: async () => run,
    setStage: async (
      _runID: string,
      orderID: string,
      stage: string,
      patch?: Partial<Order>,
    ) => {
      stages.push({ orderID, stage, ...(patch ? { patch } : {}) })
      const order = run.orders.find((candidate) => candidate.id === orderID)
      if (order) Object.assign(order, patch, { stage })
      return run
    },
  } as unknown as LedgerStore

  const ctx = {
    tool: {
      transform: async (
        callback: (editor: { add: (value: unknown) => void }) => void,
      ) => {
        callback({ add: (value) => (tool = value) })
        return { dispose: async () => {} }
      },
    },
    session: { get: async () => ({ id: "ses_root" }) },
    vcs: { status: async () => [], diff: async () => [] },
  } as unknown as OrcaContext

  await registerDispatch(ctx, store, {}, [], LIVE_MISSIONS)
  if (!tool) throw new Error("orca_dispatch was not registered")

  const execute = async (
    orders: unknown[] = [
      {
        id: "W1",
        goal: "secret goal",
        prompt: "secret prompt",
        files: ["src/secret.ts"],
      },
    ],
  ) => {
    const handler = options.subagent ?? (() => ({ metadata: { sessionID: "ses_child" } }))
    const executed = (await tool.execute(
      { orders },
      {
        agent: "orca-coordinator",
        sessionID: "ses_root",
        tool: {
          call: (name: string, input: any) => {
            spawns.push({ name, input })
            return Effect.tryPromise({
              try: () => Promise.resolve(handler(input)),
              catch: (error) =>
                error instanceof Error ? error : new Error(String(error)),
            })
          },
        },
      },
    )) as any
    return (executed?.output ?? executed) as {
      runID: string
      orders: { id: string; agent: string; stage: string; childSessionID?: string }[]
    }
  }

  return { ctx, execute, run, stages, spawns }
}

describe("dispatch diagnostics", () => {
  test("records start, bind and completion with hashed correlation", async () => {
    const harness = await makeDispatchHarness()
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.orders).toEqual([
      { id: "W1", agent: "orca-general", stage: "running", childSessionID: "ses_child" },
    ])
    expect(events.map((event) => event.event)).toEqual([
      "dispatch.start",
      "order.stage",
      "dispatch.ok",
    ])

    const [start, stage, ok] = events
    expect(start).toMatchObject({
      rootSessionIDHash: hashSessionID("ses_root"),
      data: { orders: 1 },
    })
    expect(start!.runID).toBeUndefined()
    expect(start!.orderID).toBeUndefined()

    expect(stage).toMatchObject({
      runID: "run_test",
      orderID: "W1",
      rootSessionIDHash: hashSessionID("ses_root"),
      childSessionIDHash: hashSessionID("ses_child"),
      outcome: "ok",
      data: { stage: "running" },
    })
    expect(stage!.durationMs).toBeGreaterThanOrEqual(0)

    expect(ok).toMatchObject({
      runID: "run_test",
      rootSessionIDHash: hashSessionID("ses_root"),
      outcome: "ok",
      data: { orders: 1, spawned: 1 },
    })
    expect(ok!.durationMs).toBeGreaterThanOrEqual(0)

    const serialized = JSON.stringify(events)
    for (const secret of [
      "secret goal",
      "secret prompt",
      "src/secret.ts",
      "ses_root",
      "ses_child",
    ]) {
      expect(serialized).not.toContain(secret)
    }
  })

  test("records a validation rejection without content or counts drifting", async () => {
    const harness = await makeDispatchHarness()
    configureDiagnostics(harness.ctx, { enabled: true })

    await expect(
      harness.execute([{ goal: "secret goal", prompt: "   ", files: [] }]),
    ).rejects.toThrow("orca_dispatch rejected")

    const events = eventsOf(harness.ctx)
    expect(events.map((event) => event.event)).toEqual([
      "dispatch.start",
      "dispatch.error",
    ])
    expect(events[1]).toMatchObject({
      rootSessionIDHash: hashSessionID("ses_root"),
      outcome: "error",
      errorKind: "validation",
      errorCode: "invalid_input",
      data: { orders: 1, phase: "validate" },
    })
    expect(events[1]!.runID).toBeUndefined()
    expect(harness.run.orders).toEqual([])
    expect(harness.stages).toEqual([])
    expect(JSON.stringify(events)).not.toContain("secret goal")
  })

  test("records a spawn failure as an order stage without the raw error", async () => {
    const harness = await makeDispatchHarness({
      subagent: () => {
        throw new Error("secret child exploded")
      },
    })
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.orders).toEqual([{ id: "W1", agent: "orca-general", stage: "failed" }])
    expect(events.map((event) => event.event)).toEqual([
      "dispatch.start",
      "order.stage",
      "dispatch.ok",
    ])
    expect(events[1]).toMatchObject({
      runID: "run_test",
      orderID: "W1",
      outcome: "error",
      errorKind: "unknown",
      errorCode: "spawn_failed",
      data: { stage: "failed" },
    })
    expect(events[2]).toMatchObject({
      runID: "run_test",
      outcome: "ok",
      data: { orders: 1, spawned: 0 },
    })
    expect(JSON.stringify(events)).not.toContain("secret child exploded")
    expect(harness.run.orders[0]!.note).toContain("secret child exploded")
  })

  test("records a bind failure when the child returns no session id", async () => {
    const harness = await makeDispatchHarness({
      subagent: () => ({ metadata: {} }),
    })
    configureDiagnostics(harness.ctx, { enabled: true })

    await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(events.map((event) => event.event)).toEqual([
      "dispatch.start",
      "order.stage",
      "dispatch.ok",
    ])
    expect(events[1]).toMatchObject({
      runID: "run_test",
      orderID: "W1",
      outcome: "error",
      errorKind: "unavailable",
      errorCode: "no_session_id",
      data: { stage: "failed" },
    })
    expect(events[1]!.childSessionIDHash).toBeUndefined()
  })

  test("disabled diagnostics are silent and leave results unchanged", async () => {
    const enabled = await makeDispatchHarness()
    configureDiagnostics(enabled.ctx, { enabled: true })
    const enabledOutput = await enabled.execute()

    const disabled = await makeDispatchHarness()
    configureDiagnostics(disabled.ctx, { enabled: false })
    const disabledOutput = await disabled.execute()

    expect(eventsOf(enabled.ctx).length).toBeGreaterThan(0)
    expect(eventsOf(disabled.ctx)).toEqual([])
    expect(diagnosticsHealth(disabled.ctx)).toMatchObject({ enabled: false, emitted: 0 })
    expect(disabledOutput).toEqual(enabledOutput)
    expect(disabled.stages).toEqual(enabled.stages)
    expect(disabled.spawns).toEqual(enabled.spawns)
  })
})

interface VerifyHarnessOptions {
  status?: readonly unknown[] | ((call: number) => unknown)
  diff?: readonly unknown[] | ((call: number) => unknown)
  shell?: (input: any) => unknown
  provider?: string | null
}

async function makeVerifyHarness(run: Run | undefined, options: VerifyHarnessOptions = {}) {
  let tool: any
  let current = run
  let statusCalls = 0
  let diffCalls = 0
  const shell = options.shell ?? (() => ({ output: { exitCode: 0, output: "" } }))
  const valueAt = (source: readonly unknown[] | ((call: number) => unknown) | undefined, call: number) =>
    typeof source === "function" ? source(call) : source ?? []

  const toolCall = (name: string, input: any) => {
    void name
    return Effect.tryPromise(async () => shell(input))
  }

  const store = {
    get: async (id: string) => (current && current.id === id ? current : undefined),
    active: async () => current,
    update: async (id: string, mutate: (run: Run) => void) => {
      if (!current || current.id !== id) return undefined
      const next = structuredClone(current)
      mutate(next)
      current = next
      return next
    },
    setStage: async () => current,
  } as unknown as LedgerStore

  const ctx = {
    tool: {
      transform: async (
        callback: (editor: { add: (value: unknown) => void }) => void,
      ) => {
        callback({ add: (value) => (tool = value) })
        return { dispose: async () => {} }
      },
      call: toolCall,
    },
    vcs: {
      get: async () =>
        options.provider === null
          ? { branch: {} }
          : { provider: options.provider ?? "git", branch: {} },
      status: async () => {
        statusCalls += 1
        return { data: valueAt(options.status, statusCalls) }
      },
      diff: async () => {
        diffCalls += 1
        return { data: valueAt(options.diff, diffCalls) }
      },
    },
    worktree: { list: async () => ({ data: [] }) },
    session: { get: async () => undefined },
    location: {
      directory: "/repo",
      project: { id: "project", directory: "/repo", canonical: "/repo" },
    },
  } as unknown as OrcaContext

  await registerVerify(ctx, store, {}, [], LIVE_MISSIONS)
  if (!tool) throw new Error("orca_verify was not registered")

  const execute = async (input: Record<string, unknown> = {}) => {
    const result = await tool.execute(input, {
      agent: "orca-coordinator",
      sessionID: "ses_root",
      tool: { call: toolCall },
    })
    return result.output as VerifyOutput
  }

  return { ctx, execute }
}

describe("verify diagnostics", () => {
  test("records fail-closed verification as an incomplete verdict", async () => {
    const harness = await makeVerifyHarness(
      makeRun([makeOrder("W1")], { baseline: undefined }),
    )
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["no baseline evidence"])
    expect(events.map((event) => event.event)).toEqual(["verify.start", "verify.ok"])

    expect(events[0]).toMatchObject({
      runID: "run_test",
      rootSessionIDHash: hashSessionID("ses_root"),
      data: { orders: 1 },
    })
    expect(events[1]).toMatchObject({
      runID: "run_test",
      rootSessionIDHash: hashSessionID("ses_root"),
      outcome: "incomplete",
      errorKind: "unavailable",
      errorCode: "no_baseline",
      data: { orders: 1, verdict: "unverified" },
    })
    expect(events[1]!.durationMs).toBeGreaterThanOrEqual(0)

    const serialized = JSON.stringify(events)
    for (const secret of ["src/a.ts", "bun test", "secret goal", "secret prompt", "ses_root"]) {
      expect(serialized).not.toContain(secret)
    }
  })

  test("records an acceptance failure as a failed verdict", async () => {
    const harness = await makeVerifyHarness(makeRun([makeOrder("W1")]), {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => ({ output: { exitCode: 1, output: "secret check output" } }),
    })
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.verdict).toBe("failed")
    expect(output.orders[0]!.reasons).toContain("check failed: bun test")
    expect(events.map((event) => event.event)).toEqual(["verify.start", "verify.ok"])
    expect(events[1]).toMatchObject({
      runID: "run_test",
      outcome: "error",
      errorKind: "unknown",
      errorCode: "acceptance_failed",
      data: { orders: 1, verdict: "failed" },
    })
    expect(JSON.stringify(events)).not.toContain("secret check output")
  })

  test("records a tree mutation during checks as fail-closed", async () => {
    const original = diffEntry("src/a.ts", "@@ a @@\n+original")
    const rewritten = diffEntry("src/a.ts", "@@ a @@\n+rewritten")
    const harness = await makeVerifyHarness(makeRun([makeOrder("W1")]), {
      status: [statusEntry("src/a.ts")],
      diff: (call) => [call === 1 ? original : rewritten],
    })
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual([
      "acceptance checks changed the working tree",
    ])
    expect(events.map((event) => event.event)).toEqual(["verify.start", "verify.ok"])
    expect(events[1]).toMatchObject({
      runID: "run_test",
      outcome: "incomplete",
      errorKind: "unavailable",
      errorCode: "tree_changed",
      data: { orders: 1, verdict: "unverified" },
    })
  })

  test("records an incomplete check without its command text or output", async () => {
    const harness = await makeVerifyHarness(makeRun([makeOrder("W1")]), {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => ({ output: { shellID: "sh_1", output: "secret background output" } }),
    })
    configureDiagnostics(harness.ctx, { enabled: true })

    const output = await harness.execute()
    const events = eventsOf(harness.ctx)

    expect(output.verdict).toBe("unverified")
    expect(output.checks[0]).toMatchObject({ incomplete: true })
    expect(events.map((event) => event.event)).toEqual(["verify.start", "verify.ok"])
    expect(events[1]).toMatchObject({
      outcome: "incomplete",
      errorKind: "timeout",
      errorCode: "check_incomplete",
      data: { orders: 1, verdict: "unverified" },
    })
    expect(JSON.stringify(events)).not.toContain("bun test")
    expect(JSON.stringify(events)).not.toContain("secret background output")
  })

  test("records a missing run as verify.error before start", async () => {
    const harness = await makeVerifyHarness(undefined)
    configureDiagnostics(harness.ctx, { enabled: true })

    await expect(harness.execute()).rejects.toThrow(
      "No active Orca run to verify for this session.",
    )

    const events = eventsOf(harness.ctx)
    expect(events.map((event) => event.event)).toEqual(["verify.error"])
    expect(events[0]).toMatchObject({
      rootSessionIDHash: hashSessionID("ses_root"),
      outcome: "error",
      errorKind: "validation",
      errorCode: "no_active_run",
    })
    expect(events[0]!.runID).toBeUndefined()
  })

  test("disabled diagnostics are silent and leave results unchanged", async () => {
    const options: VerifyHarnessOptions = {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => ({ output: { exitCode: 0, output: "ok" } }),
    }

    const enabled = await makeVerifyHarness(makeRun([makeOrder("W1")]), options)
    configureDiagnostics(enabled.ctx, { enabled: true })
    const enabledOutput = await enabled.execute()

    const disabled = await makeVerifyHarness(makeRun([makeOrder("W1")]), options)
    configureDiagnostics(disabled.ctx, { enabled: false })
    const disabledOutput = await disabled.execute()

    expect(enabledOutput.verdict).toBe("verified")
    expect(eventsOf(enabled.ctx).length).toBeGreaterThan(0)
    expect(eventsOf(disabled.ctx)).toEqual([])
    expect(diagnosticsHealth(disabled.ctx)).toMatchObject({ enabled: false, emitted: 0 })
    expect(disabledOutput).toEqual(enabledOutput)
  })
})
