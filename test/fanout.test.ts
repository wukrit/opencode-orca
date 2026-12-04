import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { MissionLookup, MissionRef } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import { registerDispatch, runWave } from "../src/orca/dispatch.ts"
import {
  FANOUT_CODEMODE_PATH,
  FANOUT_EFFECTIVE_NAME,
  FANOUT_HARD_MAX_ORDERS,
  FANOUT_MAX_OUTPUT_CHARS,
  FANOUT_MAX_SUMMARY_CHARS,
  FANOUT_MAX_WAIT_MS,
  buildFanoutOutput,
  fanoutWaitMs,
  registerFanout,
  validateFanoutInput,
} from "../src/orca/fanout.ts"
import { StorageLedger } from "../src/orca/ledger.ts"
import { fanoutCollectedKey } from "../src/orca/mission/delivery.ts"
import { isReturnedUnhandled, scanReturnedOrders } from "../src/orca/mission/lifecycle.ts"
import { trackSessions } from "../src/orca/track.ts"
import { registerVerify } from "../src/orca/verify.ts"
import type { Order, Run, Stage, StorageLike } from "../src/orca/types.ts"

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
}

interface RegisteredTool {
  id: string
  name: string
  description: string
  input: any
  output: any
  options?: { namespace?: string; codemode?: unknown }
  execute: (input: unknown, context: unknown) => Promise<unknown>
}

interface Harness {
  ctx: OrcaContext
  storage: MemoryStorage
  ledger: StorageLedger
  tools: Map<string, RegisteredTool>
  namespaces: Array<{ name: string; description: string }>
  missions: FakeMissions
  spawns: Array<{ agent: string; prompt: string; description?: string }>
  readonly spawnHandler: (args: any) => unknown
  setSpawn: (handler: (args: any) => unknown) => void
}

class FakeMissions implements MissionLookup {
  entries: MissionRef[] = []
  fail = false

  async findByCoordinator(sessionID: string): Promise<MissionRef | undefined> {
    if (this.fail) throw new Error("mission lookup down")
    return this.entries.find((mission) => mission.coordinatorSessionID === sessionID)
  }

  async listByMain(mainSessionID: string): Promise<MissionRef[]> {
    if (this.fail) throw new Error("mission lookup down")
    return this.entries.filter((mission) => mission.mainSessionID === mainSessionID)
  }
}

function makeHarness(): Harness {
  const storage = new MemoryStorage()
  const tools = new Map<string, RegisteredTool>()
  const namespaces: Array<{ name: string; description: string }> = []
  const missions = new FakeMissions()
  const spawns: Harness["spawns"] = []
  let spawnHandler: (args: any) => unknown = () => ({
    metadata: { sessionID: `ses_child_${spawns.length}` },
  })

  const editor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace(namespace: { name: string; description: string }) {
      namespaces.push(namespace)
    },
    add(tool: RegisteredTool) {
      const namespace = tool.options?.namespace
      const id =
        namespace === undefined
          ? tool.name
          : `${String(namespace).replaceAll(".", "_")}_${tool.name}`
      tools.set(id, { ...tool, id })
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
    tool: {
      transform: async (callback: (value: unknown) => void) => {
        callback(editor)
        return { dispose: async () => {} }
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
    },
    vcs: {
      status: async () => [],
      diff: async () => [],
      get: async () => ({ data: { provider: "git" } }),
    },
    location: {
      directory: process.cwd(),
      project: {
        id: "project_fanout",
        canonical: process.cwd(),
        directory: process.cwd(),
      },
    },
  } as unknown as OrcaContext

  return {
    ctx,
    storage,
    ledger: new StorageLedger(storage),
    tools,
    namespaces,
    missions,
    spawns,
    get spawnHandler() {
      return spawnHandler
    },
    setSpawn(handler) {
      spawnHandler = handler
    },
  }
}

function execution(
  agent: unknown,
  sessionID: string,
  spawns: Harness["spawns"],
  handler: (args: any) => unknown,
  signal: AbortSignal = new AbortController().signal,
): any {
  return {
    agent,
    sessionID,
    signal,
    tool: {
      call: (_name: string, args: any) => {
        spawns.push(args)
        return Effect.tryPromise({
          try: () => Promise.resolve(handler(args)),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        })
      },
    },
  }
}

function mission(patch: Partial<MissionRef> = {}): MissionRef {
  return {
    id: "mission_1",
    mainSessionID: "ses_main",
    coordinatorSessionID: "ses_coord",
    state: "running",
    goal: "fan out",
    updatedAt: 1,
    ...patch,
  }
}

async function setup(missionRef: MissionRef | undefined = mission()): Promise<{
  harness: Harness
  tool: RegisteredTool
}> {
  const harness = makeHarness()
  if (missionRef) harness.missions.entries = [missionRef]
  await registerFanout(harness.ctx, harness.ledger, {}, [], harness.missions)
  const tool = harness.tools.get(FANOUT_EFFECTIVE_NAME)
  if (!tool) throw new Error("orca_fanout was not registered")
  return { harness, tool }
}

async function run(
  tool: RegisteredTool,
  harness: Harness,
  input: unknown,
  agent: unknown = "orca-coordinator",
  sessionID = "ses_coord",
  signal?: AbortSignal,
): Promise<any> {
  const executed = (await tool.execute(
    input,
    execution(agent, sessionID, harness.spawns, harness.spawnHandler, signal),
  )) as any
  return executed?.output ?? executed
}

function makeFeed() {
  const queue: any[] = []
  let resolveNext: ((result: IteratorResult<any>) => void) | undefined
  let done = false
  const iterator: AsyncIterator<any> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (done) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    return() {
      done = true
      const resolve = resolveNext
      resolveNext = undefined
      resolve?.({ value: undefined, done: true })
      return Promise.resolve({ value: undefined, done: true })
    },
  }
  return {
    iterable: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<any>,
    push(event: any) {
      if (done) return
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    end() {
      void iterator.return?.()
    },
  }
}

function trackerContext(feed: ReturnType<typeof makeFeed>): OrcaContext {
  return {
    event: {
      subscribe: (options: any) => {
        options?.signal?.addEventListener("abort", () => feed.end())
        return feed.iterable
      },
    },
  } as unknown as OrcaContext
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const startedAt = Date.now()
  while (!(await predicate())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function order(index: number, patch: Partial<Order> = {}): Order {
  return {
    id: `W${index + 1}`,
    goal: `read ${index}`,
    files: [],
    acceptance: [],
    agent: "orca-researcher",
    prompt: `Investigate ${index}`,
    stage: "running",
    createdAt: 1,
    ...patch,
  }
}

describe("orca_fanout registration", () => {
  test("is the second namespace orca Code Mode tool", async () => {
    const { harness, tool } = await setup()

    expect(tool.name).toBe("fanout")
    expect(tool.id).toBe("orca_fanout")
    expect(FANOUT_CODEMODE_PATH).toBe("tools.orca.fanout")
    expect(tool.options).toEqual({ namespace: "orca", codemode: true })
    expect(tool.description).toContain("orca_fanout")
    expect(tool.description).toContain("read-only")
    expect(tool.description).toContain("not verification evidence")
    expect(tool.description.length).toBeGreaterThanOrEqual(350)
    expect(tool.description.length).toBeLessThanOrEqual(400)
    expect(harness.namespaces).toContainEqual({
      name: "orca",
      description: "Orca read-only fan-out: researcher and reviewer waves in Code Mode",
    })
  })

  test("orca_dispatch keeps its direct-only description, schema and output", async () => {
    const harness = makeHarness()
    harness.missions.entries = [mission()]
    await registerDispatch(harness.ctx, harness.ledger, {}, [], harness.missions)
    const dispatch = harness.tools.get("orca_dispatch")
    expect(dispatch).toBeDefined()
    if (!dispatch) return

    expect(dispatch.options).toEqual({ codemode: false })
    expect(dispatch.description).toBe(
      [
        "Dispatch one parallel wave of Orca subagents as a single run; each order gets its own",
        "child session. Write orders must declare disjoint files; an order with no files is",
        "read-only (report-only), may overlap, and must use a read-only agent (orca-reviewer or",
        "orca-researcher). A files scope is a project-relative exact file (`src/a.ts`), a directory",
        "prefix (`src` or `src/`), or a simple glob (`src/**`, `src/*.ts`, `src/**/*.ts`,",
        "`*.ts`); `*` stays inside one segment, `**` must be a whole segment, and a scope must",
        "start with a literal segment (bare `*`/`**` and a leading `**/` are rejected). Braces,",
        "`?`, `[]`, `!` negation, absolute paths and `..` are rejected.",
        "Roster: orca-builder (one- or two-file edits and their checks), orca-general (multi-step",
        "work and tests), orca-reviewer (read-only review), orca-researcher (long investigation).",
        "Returns the run id and each order's id, agent and stage once its child is spawned.",
        "Resume a returned child with subagent({ agent, description, prompt, sessionID: childSessionID }).",
      ].join(" "),
    )
    expect(dispatch.input.required).toEqual(["orders"])
    expect(dispatch.input.properties.orders.items.required).toEqual(["goal", "prompt"])
    expect(dispatch.output.required).toEqual(["runID", "orders"])
    expect(dispatch.output.properties.orders.items.required).toEqual(["id", "agent", "stage"])
  })
})

describe("orca_fanout authority", () => {
  test("rejects the main session, workers and unbound coordinators before creating a run", async () => {
    const { harness, tool } = await setup()
    const orders = [{ goal: "g", agent: "orca-researcher", prompt: "p" }]

    await expect(run(tool, harness, { orders }, "orca", "ses_main")).rejects.toThrow(
      "orca_fanout is only available to the Orca coordinator",
    )
    for (const agent of ["orca-general", "orca-builder", "orca-reviewer", "build"]) {
      await expect(run(tool, harness, { orders }, agent)).rejects.toThrow(
        "orca_fanout is only available to the Orca coordinator agent",
      )
    }
    harness.missions.entries = []
    await expect(run(tool, harness, { orders })).rejects.toThrow(
      "orca_fanout requires an active Orca mission bound to this coordinator session.",
    )
    expect(harness.storage.values.size).toBe(0)
    expect(harness.spawns).toHaveLength(0)
  })

  test("rejects a terminal mission and fails closed on lookup failures or no lookup", async () => {
    for (const state of ["done", "failed", "cancelled", "aborted"]) {
      const { harness, tool } = await setup(mission({ state }))
      await expect(
        run(tool, harness, {
          orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
        }),
      ).rejects.toThrow("the mission bound to this coordinator session is finished")
      expect(harness.spawns).toHaveLength(0)
    }

    const failing = await setup()
    failing.harness.missions.fail = true
    await expect(
      run(failing.tool, failing.harness, {
        orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
      }),
    ).rejects.toThrow("no live Orca mission lookup")
  })

  test("records a failed order when the child spawn returns no session or throws", async () => {
    const noSession = await setup()
    noSession.harness.setSpawn(() => ({}))
    const first = await run(noSession.tool, noSession.harness, {
      orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
    })
    expect(first.orders[0]).toMatchObject({
      status: "failed",
      childSessionID: null,
      timedOut: false,
    })
    const firstStored = await noSession.harness.ledger.get(first.runID)
    expect(firstStored?.orders[0]?.note).toBe("subagent returned no session id")

    const thrown = await setup()
    thrown.harness.setSpawn(() => {
      throw new Error("spawn exploded")
    })
    const second = await run(thrown.tool, thrown.harness, {
      orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
    })
    expect(second.orders[0]).toMatchObject({ status: "failed", childSessionID: null })
    const secondStored = await thrown.harness.ledger.get(second.runID)
    expect(secondStored?.orders[0]?.stage).toBe("failed")
    expect(secondStored?.orders[0]?.note).toContain("spawn exploded")
  })

  test("accepts a live bound coordinator and records a fan-out run rooted at it", async () => {
    const { harness, tool } = await setup()
    harness.setSpawn(() => ({ metadata: { sessionID: "ses_child_a" } }))

    const output = await run(tool, harness, {
      orders: [
        { id: "R1", goal: "review a", agent: "orca-reviewer", prompt: "Review a" },
        { goal: "research b", agent: "orca-researcher", prompt: "Research b" },
      ],
    })

    expect(output.mode).toBe("start")
    expect(output.runID).toMatch(/^run_/)
    expect(output.hint).toContain("Collect this run again")
    expect(output.orders).toEqual([
      expect.objectContaining({
        id: "R1",
        agent: "orca-reviewer",
        childSessionID: "ses_child_a",
        status: "running",
        timedOut: false,
      }),
      expect.objectContaining({
        id: "W2",
        agent: "orca-researcher",
        childSessionID: "ses_child_a",
        status: "running",
      }),
    ])
    const stored = await harness.ledger.get(output.runID)
    expect(stored?.rootSessionID).toBe("ses_coord")
    expect(stored?.fanout).toBe(true)
    expect(stored?.orders).toHaveLength(2)
    expect(stored?.orders.map((entry) => entry.agent)).toEqual([
      "orca-reviewer",
      "orca-researcher",
    ])
    expect(stored?.orders.every((entry) => entry.files.length === 0)).toBe(true)
    expect(stored?.orders.every((entry) => entry.acceptance.length === 0)).toBe(true)
  })
})

describe("orca_fanout input bounds and trusted read-only agents", () => {
  test("rejects writable agents, files, acceptance and model overrides", async () => {
    const { harness, tool } = await setup()

    await expect(
      run(tool, harness, {
        orders: [{ goal: "write", agent: "orca-builder", prompt: "Change it" }],
      }),
    ).rejects.toThrow('"orca-builder" is not a trusted read-only agent')

    for (const extra of [
      { files: ["a.ts"] },
      { acceptance: ["bun test"] },
      { model: "provider/model" },
    ]) {
      await expect(
        run(tool, harness, {
          orders: [
            { goal: "g", agent: "orca-researcher", prompt: "p", ...extra },
          ],
        }),
      ).rejects.toThrow("is not allowed; fan-out orders accept only id, goal, agent and prompt")
    }
    expect(harness.spawns).toHaveLength(0)
  })

  test("rejects an empty read-only trust set and unknown input fields", () => {
    const trusted = new Set(["orca-researcher", "orca-reviewer"])
    const empty = validateFanoutInput(
      { orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }] },
      {},
      new Set(),
    )
    expect(empty.errors.join("\n")).toContain("Read-only agent trust is unavailable")

    const unknown = validateFanoutInput(
      { orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }], runID: "run_x" },
      {},
      trusted,
    )
    expect(unknown.errors.join("\n")).toContain('Unexpected input field "runID"')

    const both = validateFanoutInput(
      {
        orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
        collect: "run_x",
      },
      {},
      trusted,
    )
    expect(both.errors.join("\n")).toContain("exactly one of `orders` or `collect`")
  })

  test("accepts a custom trusted reviewer alias and rejects top-level identity fields", () => {
    const alias = validateFanoutInput(
      { orders: [{ goal: "g", agent: "my-reviewer", prompt: "p" }] },
      {},
      new Set(["my-reviewer"]),
    )
    expect(alias.errors).toEqual([])
    expect(alias.orders[0]?.agent).toBe("my-reviewer")

    for (const field of ["agent", "sessionID"]) {
      const rejected = validateFanoutInput(
        {
          orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
          [field]: "spoof",
        },
        {},
        new Set(["orca-researcher"]),
      )
      expect(rejected.errors.join("\n")).toContain(`Unexpected input field "${field}"`)
    }
  })

  test("rejects collect ids that are not safe ledger run ids", () => {
    for (const bad of ["../x", "run_x/y", "run_..", "not-a-run", "run_\n1"]) {
      const result = validateFanoutInput(
        { collect: bad },
        {},
        new Set(["orca-researcher"]),
      )
      expect(result.errors.join("\n")).toContain("run_<token>")
    }
    const good = validateFanoutInput({ collect: "run_0123456789ab" }, {}, new Set())
    expect(good.errors).toEqual([])
    expect(good.runID).toBe("run_0123456789ab")
  })

  test("clamps the collect wait to the hard maximum", () => {
    expect(fanoutWaitMs(undefined, {})).toBe(0)
    expect(fanoutWaitMs(undefined, { fanoutWaitMs: 50 })).toBe(50)
    expect(fanoutWaitMs(999_999, {})).toBe(FANOUT_MAX_WAIT_MS)
    expect(fanoutWaitMs(-5, { fanoutWaitMs: 50 })).toBe(0)
    expect(fanoutWaitMs(Number.NaN, { fanoutWaitMs: 50 })).toBe(0)
  })

  test("bounds the order count by maxOrders and the hard fan-out ceiling", () => {
    const orders = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        goal: `g${index}`,
        agent: "orca-researcher",
        prompt: `p${index}`,
      }))

    const tooMany = validateFanoutInput(
      { orders: orders(2) },
      { maxOrders: 1 },
      new Set(["orca-researcher"]),
    )
    expect(tooMany.errors.join("\n")).toContain("the limit is 1")

    const hard = validateFanoutInput(
      { orders: orders(FANOUT_HARD_MAX_ORDERS + 1) },
      { maxOrders: 999 },
      new Set(["orca-researcher"]),
    )
    expect(hard.errors.join("\n")).toContain(`the limit is ${FANOUT_HARD_MAX_ORDERS}`)

    const atLimit = validateFanoutInput(
      { orders: orders(FANOUT_HARD_MAX_ORDERS) },
      { maxOrders: 999 },
      new Set(["orca-researcher"]),
    )
    expect(atLimit.errors).toEqual([])
    expect(atLimit.orders).toHaveLength(FANOUT_HARD_MAX_ORDERS)
  })
})

describe("shared wave invariants and trust revalidation", () => {
  test("fan-out orders stay report-only and carry no write scope", () => {
    const validated = validateFanoutInput(
      { orders: [{ goal: "review", agent: "orca-reviewer", prompt: "p" }] },
      {},
      new Set(["orca-reviewer"]),
    )

    expect(validated.errors).toEqual([])
    expect(validated.orders[0]!.files).toEqual([])
    expect(validated.orders[0]!.reportOnly).toBe(true)
  })

  test("a write order cannot be marked as a fan-out run", async () => {
    const harness = makeHarness()
    harness.missions.entries = [mission()]
    const spawns: string[] = []
    await expect(
      runWave(harness.ctx, harness.ledger, harness.missions, {
        rootSessionID: "ses_coord",
        agent: "orca-coordinator",
        orders: [order(0, { files: ["src/a.ts"] })],
        fanout: true,
        toolName: "orca_fanout",
        callTool: async () => {
          spawns.push("spawned")
          return {}
        },
        trustedAgent: () => true,
      }),
    ).rejects.toThrow("declares files")
    expect(spawns).toHaveLength(0)
    expect(await harness.ledger.list("ses_coord")).toEqual([])
  })

  test("trust revocation after validation prevents the spawn and fails closed", async () => {
    const harness = makeHarness()
    harness.missions.entries = [mission()]
    let checks = 0
    const spawns: string[] = []
    const result = await runWave(harness.ctx, harness.ledger, harness.missions, {
      rootSessionID: "ses_coord",
      agent: "orca-coordinator",
      orders: [order(0)],
      fanout: true,
      toolName: "orca_fanout",
      callTool: async () => {
        spawns.push("spawned")
        return { metadata: { sessionID: "ses_child" } }
      },
      // True for the invariant pass, false immediately before the spawn.
      trustedAgent: () => {
        checks += 1
        return checks === 1
      },
    })
    expect(spawns).toHaveLength(0)
    expect(result.orders[0]?.stage).toBe("failed")
    const stored = await harness.ledger.get(result.runID)
    expect(stored?.orders[0]?.note).toBe("agent is not a trusted read-only agent")
  })

  test("orca_dispatch never marks its run as fan-out", async () => {
    const harness = makeHarness()
    harness.missions.entries = [mission()]
    await registerDispatch(harness.ctx, harness.ledger, {}, [], harness.missions)
    const dispatch = harness.tools.get("orca_dispatch")
    if (!dispatch) throw new Error("orca_dispatch was not registered")
    const output = await run(
      dispatch,
      harness,
      { orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }] },
    )
    const stored = await harness.ledger.get(output.runID)
    expect(stored?.fanout).toBeUndefined()
    expect(stored?.orders[0]?.files).toEqual(["src/a.ts"])
  })
})

describe("orca_fanout report collection", () => {
  test("collects ledger reports, bounds summaries and keeps late children tracked", async () => {
    const { harness, tool } = await setup()
    harness.setSpawn((args) => ({
      metadata: {
        sessionID: args.prompt.includes("B") ? "ses_child_b" : "ses_child_a",
      },
    }))
    const started = await run(tool, harness, {
      orders: [
        { id: "A", goal: "review A", agent: "orca-reviewer", prompt: "Review A" },
        { id: "B", goal: "research B", agent: "orca-researcher", prompt: "Research B" },
      ],
    })

    await harness.ledger.setStage(started.runID, "A", "returned", {
      report: {
        status: "done",
        summary: "A".repeat(FANOUT_MAX_SUMMARY_CHARS + 200),
        files: [],
        checks: [],
        followups: [],
      },
    })

    const early = await run(tool, harness, { collect: started.runID, waitMs: 1 })
    expect(early.mode).toBe("collect")
    expect(early.orders[0]).toMatchObject({
      id: "A",
      agent: "orca-reviewer",
      childSessionID: "ses_child_a",
      status: "done",
      timedOut: false,
    })
    expect(early.orders[0].summary.length).toBeLessThanOrEqual(FANOUT_MAX_SUMMARY_CHARS)
    expect(early.orders[1]).toMatchObject({ id: "B", status: "running", timedOut: true })
    expect(early.timedOut).toBe(true)
    expect(early.aborted).toBe(false)
    expect(early.hint).toContain("Collect this run again")

    // The collect records what it read, so a later restart can tell this
    // returned report from one that was never collected.
    let collected = await harness.ledger.get(started.runID)
    expect(
      Object.keys(collected?.notified ?? {}).some((key) =>
        key.startsWith("orca.fanout.collect:A:"),
      ),
    ).toBe(true)
    expect(
      Object.keys(collected?.notified ?? {}).some((key) =>
        key.startsWith("orca.fanout.collect:B:"),
      ),
    ).toBe(false)

    // The late child is still a normal tracked order, so a later read sees it.
    await harness.ledger.setStage(started.runID, "B", "returned", {
      report: {
        status: "done",
        summary: "Late but tracked.",
        files: [],
        checks: [],
        followups: [],
      },
    })
    const late = await run(tool, harness, { collect: started.runID })
    expect(late.orders[1]).toMatchObject({
      id: "B",
      status: "done",
      summary: "Late but tracked.",
      timedOut: false,
    })
    expect(late.timedOut).toBe(false)
    expect(late.hint).toBeUndefined()

    const stored = await harness.ledger.get(started.runID)
    expect(stored?.orders.map((entry) => entry.stage)).toEqual(["returned", "returned"])
    expect(stored?.fanout).toBe(true)
    collected = stored
    expect(
      Object.keys(collected?.notified ?? {}).some((key) =>
        key.startsWith("orca.fanout.collect:B:"),
      ),
    ).toBe(true)
  })

  test("collect reads the real tracker note and footer status", async () => {
    const { harness, tool } = await setup()
    harness.setSpawn(() => ({ metadata: { sessionID: "ses_tracked" } }))
    const started = await run(tool, harness, {
      orders: [
        { id: "R1", goal: "review", agent: "orca-reviewer", prompt: "Review" },
      ],
    })

    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), harness.ledger)
    try {
      feed.push({
        type: "session.synthetic",
        data: {
          metadata: { source: "subagent", childID: "ses_tracked" },
          text: "Reviewed the change and found one concern.\n\nstatus: needs-review",
        },
      })
      await waitFor(async () => {
        const stored = await harness.ledger.get(started.runID)
        return stored?.orders[0]?.stage === "needs-input"
      }, "real tracker report")

      const output = await run(tool, harness, { collect: started.runID })
      expect(output.orders[0].summary).toContain("Reviewed the change")
      expect(output.orders[0].status).toBe("needs-review")
      expect(output.orders[0].timedOut).toBe(false)
      const stored = await harness.ledger.get(started.runID)
      expect(stored?.orders[0]?.report).toBeUndefined()
      expect(stored?.orders[0]?.note).toContain("status: needs-review")
    } finally {
      stop()
    }
  })

  test("rejects when the mission goes terminal during a collect wait", async () => {
    const { harness, tool } = await setup()
    const started = await run(tool, harness, {
      orders: [{ goal: "hunt", agent: "orca-researcher", prompt: "Hunt" }],
    })

    let lookups = 0
    harness.missions.findByCoordinator = async () => {
      lookups += 1
      return mission({ state: lookups >= 2 ? "done" : "running" })
    }
    await expect(
      run(tool, harness, { collect: started.runID, waitMs: 20 }),
    ).rejects.toThrow("finished")
  })

  test("a small waitMs does not shrink the first ledger read budget", async () => {
    const { harness, tool } = await setup()
    const started = await run(tool, harness, {
      orders: [{ goal: "hunt", agent: "orca-researcher", prompt: "Hunt" }],
    })
    const get = harness.ledger.get.bind(harness.ledger)
    harness.ledger.get = async (runID: string) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return get(runID)
    }

    const beganAt = Date.now()
    const output = await run(tool, harness, { collect: started.runID, waitMs: 1 })
    expect(output.orders[0]).toMatchObject({ status: "running", timedOut: true })
    expect(output.timedOut).toBe(true)
    expect(Date.now() - beganAt).toBeLessThan(500)
  })

  test("a never-resolving ledger read times out instead of hanging", async () => {
    const { harness, tool } = await setup()
    const started = await run(tool, harness, {
      orders: [{ goal: "hunt", agent: "orca-researcher", prompt: "Hunt" }],
    })
    harness.ledger.get = () => new Promise(() => {})

    const beganAt = Date.now()
    await expect(
      run(tool, harness, { collect: started.runID, waitMs: 30 }),
    ).rejects.toThrow("timed out reading the run")
    expect(Date.now() - beganAt).toBeLessThan(2000)
  })

  test("honours an aborted signal with a bounded error instead of waiting", async () => {
    const { harness, tool } = await setup()
    const started = await run(tool, harness, {
      orders: [{ goal: "hunt", agent: "orca-researcher", prompt: "Hunt" }],
    })
    const controller = new AbortController()
    controller.abort()
    const beganAt = Date.now()
    await expect(
      run(
        tool,
        harness,
        { collect: started.runID, waitMs: 60_000 },
        "orca-coordinator",
        "ses_coord",
        controller.signal,
      ),
    ).rejects.toThrow("aborted before reading the run")
    expect(Date.now() - beganAt).toBeLessThan(1000)
  })

  test("collect rejects foreign, missing and non-fan-out runs", async () => {
    const { harness, tool } = await setup()
    const started = await run(tool, harness, {
      orders: [{ goal: "g", agent: "orca-researcher", prompt: "p" }],
    })

    await expect(
      run(tool, harness, { collect: "run_missing" }),
    ).rejects.toThrow("no fan-out run with that id belongs to this coordinator")

    const foreign = await harness.ledger.create({
      rootSessionID: "ses_other",
      orders: [order(0)],
      fanout: true,
    })
    await expect(
      run(tool, harness, { collect: foreign.id }),
    ).rejects.toThrow("no fan-out run with that id belongs to this coordinator")

    const writeRun = await harness.ledger.create({
      rootSessionID: "ses_coord",
      orders: [order(0)],
    })
    await expect(
      run(tool, harness, { collect: writeRun.id }),
    ).rejects.toThrow("that run was started by orca_dispatch")
    expect(started.runID).not.toBe(writeRun.id)
  })
})

describe("orca_fanout is not verification evidence", () => {
  test("orca_verify does not call a fan-out run verified", async () => {
    const harness = makeHarness()
    harness.missions.entries = [mission()]
    await registerFanout(harness.ctx, harness.ledger, {}, [], harness.missions)
    await registerVerify(harness.ctx, harness.ledger, {}, [], harness.missions)
    const fanout = harness.tools.get(FANOUT_EFFECTIVE_NAME)
    const verify = harness.tools.get("orca_verify")
    if (!fanout || !verify) throw new Error("tools were not registered")

    const started = await run(fanout, harness, {
      orders: [{ goal: "review", agent: "orca-reviewer", prompt: "Review" }],
    })
    await harness.ledger.setStage(started.runID, "W1", "returned", {
      report: {
        status: "done",
        summary: "Reviewed.",
        files: [],
        checks: [],
        followups: [],
      },
    })

    // A fan-out order has no acceptance checks. Current verify reports that
    // honestly as unverified; a later verify.ts change may instead reject the
    // run explicitly, which is equally acceptable.
    try {
      const result = await run(
        verify,
        harness,
        { runID: started.runID },
        "orca-coordinator",
        "ses_coord",
      )
      expect(result.verdict).toBe("unverified")
      expect(result.orders[0].reasons.join(" ")).toContain("no acceptance checks")
    } catch (error) {
      expect(String(error)).toMatch(/fan.?out|acceptance|verif/i)
    }

    // Verification must never turn a fan-out order into a verified write
    // order, which would make it eligible as a verified-final witness.
    const stored = await harness.ledger.get(started.runID)
    expect(stored?.orders[0]?.stage).not.toBe("verified")
  })
})

describe("orca_fanout output bounds", () => {
  test("clips report summaries to the per-report bound", () => {
    const run: Run = {
      id: "run_fanout",
      rootSessionID: "ses_coord",
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      fanout: true,
      decisions: [],
      notified: {},
      orders: [
        order(0, {
          stage: "returned",
          childSessionID: "ses_child",
          report: {
            status: "done",
            summary: "x".repeat(FANOUT_MAX_SUMMARY_CHARS * 3),
            files: [],
            checks: [],
            followups: [],
          },
        }),
      ],
    }
    const output = buildFanoutOutput(
      run.id,
      "collect",
      run,
      run.orders.map((entry) => ({
        id: entry.id,
        agent: entry.agent,
        stage: entry.stage as Stage,
        ...(entry.childSessionID ? { childSessionID: entry.childSessionID } : {}),
      })),
    )
    expect(output.orders[0]!.summary.length).toBeLessThanOrEqual(FANOUT_MAX_SUMMARY_CHARS)
    expect(output.truncated).toBe(false)
  })

  test("caps collected orders and clips long status/session fields under the budget", () => {
    const many = Array.from({ length: FANOUT_HARD_MAX_ORDERS + 12 }, (_, index) =>
      order(index, {
        stage: "returned",
        childSessionID: `ses_${"s".repeat(500)}_${index}`,
        note: "n".repeat(FANOUT_MAX_SUMMARY_CHARS * 2),
      }),
    )
    const run: Run = {
      id: "run_fanout",
      rootSessionID: "ses_coord",
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      fanout: true,
      decisions: [],
      notified: {},
      orders: many,
    }
    const output = buildFanoutOutput(
      run.id,
      "collect",
      run,
      many.map((entry) => ({
        id: entry.id,
        agent: entry.agent,
        stage: entry.stage,
        childSessionID: entry.childSessionID,
      })),
    )
    expect(output.orders).toHaveLength(FANOUT_HARD_MAX_ORDERS)
    expect(output.truncated).toBe(true)
    expect(JSON.stringify(output).length).toBeLessThanOrEqual(FANOUT_MAX_OUTPUT_CHARS)
    expect(output.orders[0]!.childSessionID!.length).toBeLessThanOrEqual(128)
    expect(output.orders.every((entry) => entry.summary.length <= FANOUT_MAX_SUMMARY_CHARS)).toBe(
      true,
    )
  })

  test("keeps the whole result inside the output budget", () => {
    const orders = Array.from({ length: FANOUT_HARD_MAX_ORDERS }, (_, index) =>
      order(index, {
        stage: "returned",
        childSessionID: `ses_child_${index}`,
        report: {
          status: "done",
          summary: `${index}:`.padEnd(FANOUT_MAX_SUMMARY_CHARS, "y"),
          files: [],
          checks: [],
          followups: [],
        },
      }),
    )
    const run: Run = {
      id: "run_fanout",
      rootSessionID: "ses_coord",
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      fanout: true,
      decisions: [],
      notified: {},
      orders,
    }
    const output = buildFanoutOutput(
      run.id,
      "collect",
      run,
      orders.map((entry) => ({
        id: entry.id,
        agent: entry.agent,
        stage: entry.stage,
        childSessionID: entry.childSessionID,
      })),
    )
    expect(JSON.stringify(output).length).toBeLessThanOrEqual(FANOUT_MAX_OUTPUT_CHARS)
    expect(output.orders).toHaveLength(FANOUT_HARD_MAX_ORDERS)
  })
})

describe("fan-out collect and startup recovery share one marker", () => {
  test("collecting a returned fan-out order makes startup recovery treat it as handled", async () => {
    const { harness, tool } = await setup()
    harness.setSpawn((args) => ({
      metadata: { sessionID: args.prompt.includes("B") ? "ses_child_b" : "ses_child_a" },
    }))
    const started = await run(tool, harness, {
      orders: [
        { id: "A", goal: "review A", agent: "orca-reviewer", prompt: "Review A" },
        { id: "B", goal: "research B", agent: "orca-researcher", prompt: "Research B" },
      ],
    })
    await harness.ledger.setStage(started.runID, "A", "returned", {
      report: { status: "done", summary: "Reviewed.", files: [], checks: [], followups: [] },
    })
    const root = "ses_coord"

    // Before the collect the returned report is unhandled for startup recovery.
    let runs = await harness.ledger.list(root)
    expect(scanReturnedOrders(runs, root).orders.map((order) => order.orderID)).toEqual(["A"])

    await run(tool, harness, { collect: started.runID, waitMs: 1 })

    // After the collect, the exact key the tool wrote is the key recovery reads.
    const stored = await harness.ledger.get(started.runID)
    const returned = stored?.orders.find((order) => order.id === "A")
    expect(returned?.returnedAt).toBeDefined()
    expect(stored?.notified?.[fanoutCollectedKey("A", returned?.returnedAt)]).toBe(true)

    runs = await harness.ledger.list(root)
    expect(scanReturnedOrders(runs, root).orders).toEqual([])
    const storedRun = runs.find((entry) => entry.id === started.runID)!
    expect(
      isReturnedUnhandled(storedRun, storedRun.orders.find((order) => order.id === "A")!),
    ).toBe(false)

    // A re-run of the same order returns at a new time, so it is unhandled again.
    const later = (returned?.returnedAt ?? 0) + 1_000
    await harness.ledger.setStage(started.runID, "A", "returned", {
      report: { status: "done", summary: "Re-ran.", files: [], checks: [], followups: [] },
      returnedAt: later,
    })
    runs = await harness.ledger.list(root)
    expect(scanReturnedOrders(runs, root).orders.map((order) => order.orderID)).toEqual(["A"])
  })
})
