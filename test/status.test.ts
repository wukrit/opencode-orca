import { describe, expect, test } from "bun:test"
import type { MissionLookup, MissionRef } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  STATUS_RUN_HARD_CAP,
  STATUS_RUN_LIMIT,
  StorageLedger,
} from "../src/orca/ledger.ts"
import type {
  StatusLedgerSnapshot,
  StatusLedgerStore,
  StatusReadPageOptions,
} from "../src/orca/ledger.ts"
import { MissionStore } from "../src/orca/mission.ts"
import { ratesFromCatalog } from "../src/orca/pricing.ts"
import type { StatusRegistrationOptions } from "../src/orca/status.ts"
import {
  STATUS_ACTIVE_MISSION_RUN_CAP,
  STATUS_CODEMODE_PATH,
  STATUS_COORDINATOR_READ_CONCURRENCY,
  STATUS_COORDINATOR_READ_TIMEOUT_MS,
  STATUS_EFFECTIVE_NAME,
  STATUS_MAX_GOAL_CHARS,
  STATUS_MAX_OPEN_DECISIONS,
  STATUS_MAX_OPTIONS,
  STATUS_MAX_ORDERS_PER_RUN,
  STATUS_MAX_QUESTION_CHARS,
  STATUS_MISSION_LIMIT,
  STATUS_READ_DEADLINE_MS,
  STATUS_TOTAL_RUN_BUDGET,
  buildMainStatusOutput,
  buildStatusOutput,
  registerStatus,
  validateStatusInput,
} from "../src/orca/status.ts"
import { toView } from "../src/orca/types.ts"
import type { Decision, Order, Run, StorageLike } from "../src/orca/types.ts"

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, unknown>()
  readonly gets: string[] = []
  readonly sets: string[] = []
  readonly removes: string[] = []
  scans = 0
  failPrefix: string | undefined

  async get(key: string): Promise<unknown> {
    this.gets.push(key)
    if (this.failPrefix !== undefined && key.startsWith(this.failPrefix)) {
      throw new Error("storage down")
    }
    return this.values.get(key)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.sets.push(key)
    this.values.set(key, value)
  }

  async remove(key: string): Promise<void> {
    this.removes.push(key)
    this.values.delete(key)
  }

  async scan(): Promise<{ entries: { key: string; value: unknown }[] }> {
    this.scans += 1
    return { entries: [] }
  }

  resetCalls(): void {
    this.gets.length = 0
    this.sets.length = 0
    this.removes.length = 0
    this.scans = 0
  }

  snapshot(): string {
    return JSON.stringify([...this.values.entries()])
  }
}

interface RegisteredTool {
  id: string
  name: string
  description: string
  input: unknown
  output: unknown
  options?: { namespace?: string; codemode?: unknown }
  execute: (input: unknown, context: unknown) => Promise<unknown>
}

interface ToolHarness {
  ctx: OrcaContext
  storage: MemoryStorage
  ledger: StorageLedger
  tools: Map<string, RegisteredTool>
  namespaces: Array<{ name: string; description: string }>
  disposals: string[]
  session: { parentID?: string }
  sessionListCalls: number
  vcsCalls: number
}

function makeHarness(storage = new MemoryStorage()): ToolHarness {
  const tools = new Map<string, RegisteredTool>()
  const namespaces: Array<{ name: string; description: string }> = []
  const disposals: string[] = []
  const session: { parentID?: string } = {}
  let sessionListCalls = 0
  let vcsCalls = 0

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
          : `${namespace.replaceAll(".", "_")}_${tool.name}`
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
    storage,
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback(editor)
        return {
          dispose: async () => {
            disposals.push("tool")
            for (const [id, tool] of [...tools]) {
              if (tool.options?.namespace === "orca") tools.delete(id)
            }
          },
        }
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
      }),
      list: async () => {
        sessionListCalls += 1
        throw new Error("status must not list children")
      },
    },
    vcs: {
      status: async () => {
        vcsCalls += 1
        throw new Error("status must not read the tree")
      },
      diff: async () => {
        vcsCalls += 1
        throw new Error("status must not read the tree")
      },
      get: async () => {
        vcsCalls += 1
        throw new Error("status must not read the tree")
      },
    },
  } as unknown as OrcaContext

  return {
    ctx,
    storage,
    ledger: new StorageLedger(storage),
    tools,
    namespaces,
    disposals,
    session,
    get sessionListCalls() {
      return sessionListCalls
    },
    get vcsCalls() {
      return vcsCalls
    },
  } as ToolHarness
}

function execution(agent: unknown = "orca", sessionID = "ses_root"): any {
  return {
    agent,
    sessionID,
    tool: {
      call: () => {
        throw new Error("status must not call another tool")
      },
    },
  }
}

function makeOrder(id: string, patch: Partial<Order> = {}): Order {
  return {
    id,
    goal: `do ${id}`,
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: `SECRET PROMPT ${id}`,
    stage: "queued",
    createdAt: 1,
    ...patch,
  }
}

function makeRun(
  rootSessionID: string,
  id: string,
  orders: Order[],
  patch: Partial<Run> = {},
): Run {
  return {
    id,
    rootSessionID,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    orders,
    decisions: [],
    notified: {},
    ...patch,
  }
}

function seed(
  storage: MemoryStorage,
  rootSessionID: string,
  runs: readonly Run[],
  options: { activeID?: string; index?: string[] } = {},
): void {
  const ids = options.index ?? runs.map((run) => run.id)
  storage.values.set(`orca/index/${rootSessionID}`, ids)
  for (const run of runs) storage.values.set(`orca/run/${run.id}`, run)
  if (options.activeID !== undefined) {
    storage.values.set(`orca/active/${rootSessionID}`, options.activeID)
  }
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

function mission(id: string, coordinatorSessionID: string, patch: Partial<MissionRef> = {}): MissionRef {
  return {
    id,
    mainSessionID: "ses_root",
    coordinatorSessionID,
    state: "running",
    goal: `goal ${id}`,
    updatedAt: 1,
    ...patch,
  }
}

/**
 * A status-only fake that reproduces the real ledger's `listForStatus` contract:
 * default per-call clamp to 1..STATUS_RUN_LIMIT, opt-in `maxLimit` up to
 * STATUS_RUN_HARD_CAP with `offset` paging, active-first then panel-open then
 * index candidate order, and root ownership filtering. Only `listForStatus` is
 * exposed through {@link readOnlyStatusStore}; any other store method throws.
 */
class FakeStatusLedger {
  readonly storage: MemoryStorage
  readonly calls: Array<{
    root: string
    limit: number
    offset: number
    maxLimit?: number
  }> = []
  readonly bodyReads: Array<{ root: string; id: string }> = []
  readonly hanging = new Set<string>()
  readonly delayedReject = new Map<string, { ms: number; error: unknown }>()
  readonly foreignRuns = new Map<string, Run[]>()
  otherCalls = 0

  constructor(storage = new MemoryStorage()) {
    this.storage = storage
  }

  async listForStatus(
    rootSessionID: string,
    limit = STATUS_RUN_LIMIT,
    options: StatusReadPageOptions = {},
  ): Promise<StatusLedgerSnapshot> {
    this.calls.push({
      root: rootSessionID,
      limit,
      offset: options.offset ?? 0,
      ...(options.maxLimit !== undefined ? { maxLimit: options.maxLimit } : {}),
    })
    if (this.hanging.has(rootSessionID)) {
      return new Promise<StatusLedgerSnapshot>(() => {})
    }
    const delayed = this.delayedReject.get(rootSessionID)
    if (delayed) {
      return new Promise<StatusLedgerSnapshot>((_, reject) => {
        setTimeout(() => reject(delayed.error), delayed.ms)
      })
    }

    const ceiling =
      options.maxLimit === undefined
        ? STATUS_RUN_LIMIT
        : Math.max(
            1,
            Math.min(
              STATUS_RUN_HARD_CAP,
              Number.isFinite(options.maxLimit) ? Math.floor(options.maxLimit) : STATUS_RUN_LIMIT,
            ),
          )
    const bounded = Math.max(
      1,
      Math.min(ceiling, Number.isFinite(limit) ? Math.floor(limit) : STATUS_RUN_LIMIT),
    )
    const offset =
      options.offset === undefined
        ? 0
        : Math.max(0, Number.isFinite(options.offset) ? Math.floor(options.offset) : 0)
    const ids = ((await this.storage.get(`orca/index/${rootSessionID}`)) as string[] | undefined) ?? []
    const activeID = (await this.storage.get(`orca/active/${rootSessionID}`)) as string | undefined
    const panel = (await this.storage.get(`orca/panel/${rootSessionID}`)) as
      | { entries?: Array<{ id: string; open?: boolean }> }
      | undefined

    const candidates: string[] = []
    const seen = new Set<string>()
    const add = (id: string | undefined): void => {
      if (id === undefined || id.length === 0 || seen.has(id)) return
      seen.add(id)
      candidates.push(id)
    }
    add(activeID)
    if (panel?.entries) {
      const indexed = new Set(ids)
      for (const entry of panel.entries) {
        if (entry.open && indexed.has(entry.id)) add(entry.id)
      }
    }
    for (const id of ids) add(id)

    const truncated = candidates.length > offset + bounded
    const runs: Run[] = []
    let unreadable = 0
    for (const id of candidates.slice(offset, offset + bounded)) {
      const run = (await this.storage.get(`orca/run/${id}`)) as Run | undefined
      this.bodyReads.push({ root: rootSessionID, id })
      if (!run || run.rootSessionID !== rootSessionID) {
        unreadable += 1
        continue
      }
      runs.push(run)
    }
    // Simulate a faulty store returning a body whose root is not the requested
    // one; status must still refuse to render it.
    for (const foreign of this.foreignRuns.get(rootSessionID) ?? []) runs.push(foreign)

    return {
      runs,
      indexedRuns: ids.length,
      truncated,
      unreadable,
      ...(activeID !== undefined ? { activeID } : {}),
    }
  }
}

function readOnlyStatusStore(fake: FakeStatusLedger): StatusLedgerStore {
  return new Proxy(fake, {
    get(target, property, receiver) {
      if (property === "listForStatus") return target.listForStatus.bind(target)
      if (typeof property === "symbol") return Reflect.get(target, property, receiver)
      const value = Reflect.get(target, property, receiver)
      if (typeof value === "function") {
        return () => {
          target.otherCalls += 1
          throw new Error(`status must not call store.${String(property)}`)
        }
      }
      return value
    },
  }) as unknown as StatusLedgerStore
}

/** Mark a set of runs as panel-open so the fake ledger offers them first. */
function openPanel(storage: MemoryStorage, root: string, runIDs: readonly string[]): void {
  storage.values.set(`orca/panel/${root}`, {
    version: 1,
    indexHash: "x",
    entries: runIDs.map((id) => ({ id, updatedAt: 1, open: true })),
  })
}

async function setup(
  storage = new MemoryStorage(),
  missions?: MissionLookup,
  store?: StatusLedgerStore,
  options?: StatusRegistrationOptions,
): Promise<{ harness: ToolHarness; tool: RegisteredTool }> {
  const harness = makeHarness(storage)
  await registerStatus(harness.ctx, store ?? harness.ledger, [], missions, options)
  const tool = harness.tools.get(STATUS_EFFECTIVE_NAME)
  if (!tool) throw new Error("orca_status was not registered")
  return { harness, tool }
}

async function output(
  tool: RegisteredTool,
  harness: ToolHarness,
  agent: unknown = "orca",
  sessionID = "ses_root",
): Promise<any> {
  const result = (await tool.execute({}, execution(agent, sessionID))) as any
  return result?.output ?? result
}

function scanForVerdict(value: unknown): boolean {
  return JSON.stringify(value).includes('"verified"')
}

describe("orca_status registration", () => {
  test("uses the SDK namespace so the registry id is orca_status and the Code Mode path is tools.orca.status", async () => {
    const { harness, tool } = await setup()

    expect(tool.name).toBe("status")
    expect(tool.id).toBe("orca_status")
    expect(tool.options).toEqual({ namespace: "orca", codemode: true })
    expect(tool.description).toContain("orca_status")
    expect(harness.namespaces).toContainEqual({
      name: "orca",
      description: "Orca run status: existing runs, attention, child usage",
    })
    // Exact host path derived from the installed SDK contract; the harness
    // reproduces namespace/effective-name resolution rather than a live catalog.
    expect(STATUS_CODEMODE_PATH).toBe("tools.orca.status")
  })

  test("disposes its transform through the setup registrations array", async () => {
    const harness = makeHarness()
    const registrations: Array<{ dispose: () => Promise<void> }> = []
    await registerStatus(harness.ctx, harness.ledger, registrations)

    expect(registrations).toHaveLength(1)
    expect(harness.tools.has("orca_status")).toBe(true)
    await registrations[0]!.dispose()
    expect(harness.tools.has("orca_status")).toBe(false)
    expect(harness.disposals).toEqual(["tool"])
  })
})

describe("orca_status strict input and caller guards", () => {
  test("rejects caller-supplied fields, especially a root id, before any ledger read", async () => {
    const { harness, tool } = await setup()
    harness.storage.resetCalls()

    for (const value of [
      [],
      "ses_other",
      1,
      { rootSessionID: "ses_other" },
      { runID: "run_other" },
      { limit: 1 },
    ]) {
      expect(() => validateStatusInput(value)).toThrow("orca_status takes no input")
      await expect(tool.execute(value, execution())).rejects.toThrow(
        "orca_status takes no input",
      )
    }
    expect(harness.storage.gets).toEqual([])
  })

  test("rejects non-Orca callers and child sessions before any ledger read", async () => {
    const { harness, tool } = await setup()
    harness.storage.resetCalls()

    await expect(tool.execute({}, execution("build"))).rejects.toThrow(
      "orca_status is only available to the Orca agent.",
    )
    harness.session.parentID = "ses_parent"
    await expect(tool.execute({}, execution("orca"))).rejects.toThrow(
      "orca_status is only available to the Orca agent.",
    )
    expect(harness.storage.gets).toEqual([])
  })

  test("accepts no input or an empty object and derives the root from the tool context", async () => {
    const { harness, tool } = await setup()
    seed(harness.storage, "ses_root", [makeRun("ses_root", "run_a", [makeOrder("W1")])])

    expect((await tool.execute(undefined, execution())) as any).toHaveProperty("output")
    expect((await output(tool, harness)).rootSessionID).toBe("ses_root")
  })
})

describe("orca_status root isolation", () => {
  test("skips foreign, missing, and malformed run ids on the index, active, and panel paths", async () => {
    const { harness, tool } = await setup()
    const own = makeRun("ses_root", "run_own", [makeOrder("W1")])
    const foreign = makeRun("ses_foreign", "run_foreign", [makeOrder("W1")])
    seed(harness.storage, "ses_root", [own, foreign], {
      activeID: "run_foreign",
      index: ["run_own", "run_foreign", "run_missing"],
    })
    // A panel entry may prefer an open run, but it still has to be indexed and
    // owned by this root before its body can enter the result.
    harness.storage.values.set("orca/panel/ses_root", {
      version: 1,
      indexHash: "x",
      entries: [{ id: "run_foreign", updatedAt: 1, open: true }],
    })

    const result = await output(tool, harness)
    expect(result.runs.map((run: any) => run.id)).toEqual(["run_own"])
    expect(result.summary.runsIndexed).toBe(3)
    expect(result.summary.runsShown).toBe(1)
    expect(result.summary.unreadableRuns).toBe(2)
    expect(result.summary.partial).toBe(true)
    expect(JSON.stringify(result)).not.toContain("run_foreign")
    expect(JSON.stringify(result)).not.toContain("ses_foreign")
  })
})

describe("orca_status mission fan-out", () => {
  test("main shows its two missions plus legacy runs and excludes a foreign mission", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_a", "ses_coord_a", { updatedAt: 30, goal: "first goal" }),
      mission("mission_b", "ses_coord_b", { state: "verifying", updatedAt: 20, goal: "second goal" }),
      mission("mission_foreign", "ses_coord_foreign", {
        mainSessionID: "ses_other_main",
        updatedAt: 99,
      }),
    ]
    seed(storage, "ses_root", [
      makeRun("ses_root", "run_legacy", [makeOrder("L1")]),
    ])
    seed(storage, "ses_coord_a", [
      makeRun("ses_coord_a", "run_a", [makeOrder("A1", { stage: "running" })]),
      makeRun("ses_other_main", "run_foreign_body", [makeOrder("F1")]),
    ])
    seed(storage, "ses_coord_b", [
      makeRun("ses_coord_b", "run_b", [makeOrder("B1", { stage: "returned" })]),
    ])
    seed(storage, "ses_coord_foreign", [
      makeRun("ses_coord_foreign", "run_foreign", [makeOrder("X1")]),
    ])

    const { harness, tool } = await setup(storage, missions)
    const before = storage.snapshot()
    storage.resetCalls()
    const result = await output(tool, harness)

    expect(result.rootSessionID).toBe("ses_root")
    expect(result.runs.map((run: any) => run.id)).toEqual(["run_legacy"])
    expect(result.runs[0].legacy).toBe(true)
    expect(result.missions.map((entry: any) => entry.id)).toEqual(["mission_a", "mission_b"])
    expect(result.missions.map((entry: any) => entry.state)).toEqual(["running", "verifying"])
    expect(result.missions.map((entry: any) => entry.goal)).toEqual(["first goal", "second goal"])
    expect(result.missions.map((entry: any) => entry.coordinatorSessionID)).toEqual([
      "ses_coord_a",
      "ses_coord_b",
    ])
    expect(result.missions[0].runs.map((run: any) => run.id)).toEqual(["run_a"])
    expect(result.missions[1].runs.map((run: any) => run.id)).toEqual(["run_b"])
    expect(result.summary).toMatchObject({
      missionsShown: 2,
      missionsTotal: 2,
      missionsTruncated: false,
      // The foreign run body indexed under coordinator A is unreadable, and
      // that is surfaced rather than silently dropped.
      partial: true,
      unreadableRuns: 1,
    })
    expect(result.missions[0].partial).toBe(true)
    expect(result.omitted.reason).toBe("unreadable")
    expect(result.bounds.maxMissions).toBe(STATUS_MISSION_LIMIT)
    // A foreign mission and any run it owns never enter the result.
    expect(JSON.stringify(result)).not.toContain("mission_foreign")
    expect(JSON.stringify(result)).not.toContain("ses_coord_foreign")
    expect(JSON.stringify(result)).not.toContain("run_foreign")

    // Read-only: the fan-out opens existing bodies but never writes anything.
    expect(storage.snapshot()).toBe(before)
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
    expect(storage.scans).toBe(0)
    expect(harness.vcsCalls).toBe(0)
    expect(harness.sessionListCalls).toBe(0)
  })

  test("a coordinator reads only its own mission runs, even from a child session", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_a", "ses_coord_a"),
      mission("mission_other", "ses_coord_other", {
        mainSessionID: "ses_other",
      }),
    ]
    seed(storage, "ses_coord_a", [makeRun("ses_coord_a", "run_a", [makeOrder("A1")])])
    seed(storage, "ses_coord_other", [
      makeRun("ses_coord_other", "run_other", [makeOrder("O1")]),
    ])

    const { harness, tool } = await setup(storage, missions)
    harness.session.parentID = "ses_root"
    const result = await output(tool, harness, "orca-coordinator", "ses_coord_a")

    expect(result.rootSessionID).toBe("ses_coord_a")
    expect(result.runs.map((run: any) => run.id)).toEqual(["run_a"])
    expect(result.runs[0].legacy).toBe(false)
    expect(result.missions).toEqual([])
    expect(JSON.stringify(result)).not.toContain("run_other")
    // The coordinator-role path does not read its own coordinator usage, so its
    // single-root total is explicitly not coordinator-inclusive.
    expect(result.summary.totalCost.includesCoordinator).toBe(false)
    expect(result.summary.totalCost.partial).toBe(true)
  })

  test("an unbound coordinator and a failing lookup are rejected", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    const { harness, tool } = await setup(storage, missions)
    storage.resetCalls()

    await expect(
      tool.execute({}, execution("orca-coordinator", "ses_unbound")),
    ).rejects.toThrow("orca_status is only available to the Orca agent.")
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])

    missions.entries = [mission("mission_a", "ses_coord_a")]
    missions.fail = true
    delete harness.session.parentID
    await expect(
      tool.execute({}, execution("orca-coordinator", "ses_coord_a")),
    ).rejects.toThrow("orca_status is only available to the Orca agent.")
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })

  test("bounds the mission list and reports truncation as partial", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    for (let index = 0; index < STATUS_MISSION_LIMIT + 2; index += 1) {
      missions.entries.push(
        mission(`mission_${index}`, `ses_coord_${index}`, { updatedAt: 1_000 + index }),
      )
    }

    const { harness, tool } = await setup(storage, missions)
    storage.resetCalls()
    const result = await output(tool, harness)

    expect(result.missions).toHaveLength(STATUS_MISSION_LIMIT)
    expect(result.summary).toMatchObject({
      missionsShown: STATUS_MISSION_LIMIT,
      missionsTotal: STATUS_MISSION_LIMIT + 2,
      missionsTruncated: true,
      partial: true,
    })
    // The two excess active missions are neither rendered nor read, so their
    // run counts are unknown and the active gap is reported explicitly.
    expect(result.omitted).toEqual({
      missions: 2,
      activeMissions: 2,
      runs: 0,
      runsUnknownRoots: 2,
      legacyRuns: 0,
      activeCapHit: [],
      activeIncomplete: true,
      reason: "missions",
    })
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })

  test("a terminal mission's coordinator can still read its own status", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_done", "ses_coord_done", { state: "done", goal: "finished mission" }),
    ]
    seed(storage, "ses_coord_done", [
      makeRun("ses_coord_done", "run_done", [makeOrder("D1", { stage: "verified" })]),
    ])

    const { harness, tool } = await setup(storage, missions)
    const result = await output(tool, harness, "orca-coordinator", "ses_coord_done")

    expect(result.rootSessionID).toBe("ses_coord_done")
    expect(result.runs.map((run: any) => run.id)).toEqual(["run_done"])
    expect(result.missions).toEqual([])
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })

  test("renders mission decisions and the final report, counting each decision once", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_decide", "ses_coord_decide", {
        state: "needs-decision",
        openDecisions: [
          {
            id: "dec_1",
            question: `Choose ${"x".repeat(STATUS_MAX_QUESTION_CHARS + 20)}`,
            options: ["A", "B"],
            recommendation: "A",
          },
          { id: "dec_2", question: "Second?", options: ["Yes", "No"] },
        ],
        final: { outcome: "unverified", summary: "f".repeat(STATUS_MAX_GOAL_CHARS + 20) },
      }),
    ]
    seed(storage, "ses_root", [makeRun("ses_root", "run_legacy", [makeOrder("L1")])])
    seed(storage, "ses_coord_decide", [
      makeRun("ses_coord_decide", "run_mission", [
        makeOrder("M1", { stage: "needs-input" }),
      ]),
    ])

    const { harness, tool } = await setup(storage, missions)
    const result = await output(tool, harness)

    expect(result.missions[0].openDecisions).toHaveLength(2)
    expect(result.missions[0].decisionsTotal).toBe(2)
    expect(result.missions[0].openDecisions[0].question.length).toBeLessThanOrEqual(
      STATUS_MAX_QUESTION_CHARS,
    )
    expect(result.missions[0].final.outcome).toBe("unverified")
    expect(result.missions[0].final.summary.length).toBeLessThanOrEqual(STATUS_MAX_GOAL_CHARS)
    expect(result.summary.textTruncated).toBe(true)
    // One order need plus two mission decisions, each counted once.
    expect(result.summary.ordersNeedingYou).toBe(1)
    expect(result.summary.standaloneDecisions).toBe(2)
    expect(result.summary.openDecisions).toBe(2)
    expect(result.summary.needsYou).toBe(3)
    expect(result.summary.partial).toBe(true)
  })

  test("uses openDecisionCount for the mission total and truncation flag", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_count", "ses_coord_count", {
        state: "needs-decision",
        openDecisions: [
          { id: "dec_1", question: "First?", options: ["A", "B"] },
          { id: "dec_2", question: "Second?", options: ["A", "B"] },
        ],
        openDecisionCount: 12,
      }),
    ]
    seed(storage, "ses_coord_count", [
      makeRun("ses_coord_count", "run_count", [makeOrder("C1")]),
    ])

    const { harness, tool } = await setup(storage, missions)
    const result = await output(tool, harness)

    expect(result.missions[0].openDecisions).toHaveLength(2)
    expect(result.missions[0].decisionsTotal).toBe(12)
    expect(result.missions[0].decisionsTruncated).toBe(true)
    expect(result.summary.openDecisions).toBe(12)
    expect(result.summary.standaloneDecisions).toBe(12)
    expect(result.summary.needsYou).toBe(12)
    expect(result.summary.decisionsTruncated).toBe(true)
    expect(result.summary.partial).toBe(true)
    // Mission-level decision truncation is part of that mission's partial and
    // an active mission's incompleteness; the omission reason is not "none".
    expect(result.missions[0].partial).toBe(true)
    expect(result.omitted.activeIncomplete).toBe(true)
    expect(result.omitted.reason).not.toBe("none")
  })

  test("shares one global run budget across legacy runs and every mission", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    const missionCount = STATUS_MISSION_LIMIT
    for (let index = 0; index < missionCount; index += 1) {
      const coordinator = `ses_coord_${index}`
      missions.entries.push(
        mission(`mission_${index}`, coordinator, {
          state: index === missionCount - 1 ? "stalled" : "running",
          goal: `mission goal ${index}`,
          updatedAt: 100 + index,
        }),
      )
      seed(
        storage,
        coordinator,
        Array.from({ length: 5 }, (_, runIndex) =>
          makeRun(coordinator, `run_${index}_${runIndex}`, [
            makeOrder(`W${runIndex}`, { stage: "running" }),
          ], { updatedAt: runIndex + 1 }),
        ),
      )
    }
    seed(storage, "ses_root", [
      makeRun("ses_root", "run_legacy", [makeOrder("L1", { stage: "queued" })]),
    ])

    const { harness, tool } = await setup(storage, missions)
    storage.resetCalls()
    const result = await output(tool, harness)

    const bodyReads = storage.gets.filter((key) => key.startsWith("orca/run/")).length
    // The main-session read now has its own total budget, larger than the
    // per-root cap, so an active mission is never starved by history.
    expect(bodyReads).toBeLessThanOrEqual(STATUS_TOTAL_RUN_BUDGET)
    expect(result.missions).toHaveLength(missionCount)
    for (const view of result.missions) {
      expect(typeof view.state).toBe("string")
      expect(view.goal).toStartWith("mission goal ")
      expect(view.coordinatorSessionID).toStartWith("ses_coord_")
    }
    // The lowest-priority root gets no run budget, but it is still shown with
    // its state, goal and coordinator, and the omission is flagged.
    const skipped = result.missions.find((view: any) => view.id === `mission_${missionCount - 1}`)
    expect(skipped.runs).toEqual([])
    expect(skipped.runsTruncated).toBe(true)
    expect(skipped.partial).toBe(true)
    // The summary aggregates every run that was actually shown, not just the
    // legacy main-rooted runs.
    expect(result.summary.runsShown).toBe(
      result.runs.length + result.missions.reduce((sum: number, view: any) => sum + view.runs.length, 0),
    )
    expect(result.summary.runsShown).toBeGreaterThan(result.runs.length)
    expect(result.summary.running).toBeGreaterThan(0)
    expect(result.summary.partial).toBe(true)
    expect(result.bounds.maxRuns).toBe(STATUS_RUN_LIMIT)
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })
})

describe("orca_status active-first budgeting and honest omission", () => {
  function settledOrder(id: string): Order {
    return makeOrder(id, {
      stage: "verified",
      verify: {
        verdict: "verified",
        reasons: [],
        checks: [],
        attributed: [],
        unattributed: [],
        at: 1,
      },
    })
  }

  function settledRun(root: string, id: string, updatedAt: number): Run {
    return makeRun(root, id, [settledOrder(`${id}_W1`), settledOrder(`${id}_W2`)], { updatedAt })
  }

  test("the 68-run scenario: one running mission gets all five runs before history", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()

    // One running mission with five runs: two still owe work (and are older),
    // three are fully settled. The real ledger offers panel-open runs first.
    const activeRoot = "ses_coord_active"
    const activeRuns = [
      settledRun(activeRoot, "run_active_settled_new", 100),
      settledRun(activeRoot, "run_active_settled_mid", 90),
      settledRun(activeRoot, "run_active_settled_old", 80),
      makeRun(activeRoot, "run_active_open_1", [
        makeOrder("O1", { stage: "running" }),
        settledOrder("O1b"),
      ], { updatedAt: 50 }),
      makeRun(activeRoot, "run_active_open_2", [
        makeOrder("O2", { stage: "needs-input", report: {
          status: "needs-review",
          summary: "",
          files: [],
          checks: [],
          followups: [],
        } }),
        settledOrder("O2b"),
      ], { updatedAt: 40 }),
    ]
    seed(storage, activeRoot, activeRuns, { activeID: "run_active_settled_new" })
    openPanel(storage, activeRoot, ["run_active_open_1", "run_active_open_2"])
    missions.entries.push(
      mission("mission_active", activeRoot, {
        state: "running",
        updatedAt: 500,
        goal: "live mission",
      }),
    )

    // Five finished missions with ten runs each, plus thirteen legacy runs:
    // 68 runs on record in total.
    const completedCount = 5
    for (let index = 0; index < completedCount; index += 1) {
      const coordinator = `ses_coord_done_${index}`
      const runs = Array.from({ length: 10 }, (_, runIndex) =>
        settledRun(coordinator, `run_done_${index}_${runIndex}`, 10 - runIndex),
      )
      seed(storage, coordinator, runs)
      missions.entries.push(
        mission(`mission_done_${index}`, coordinator, {
          state: "done",
          updatedAt: 900 - index * 100,
        }),
      )
    }
    const legacyRuns = Array.from({ length: 13 }, (_, index) =>
      settledRun("ses_root", `run_legacy_${index}`, 5 - index % 5),
    )
    seed(storage, "ses_root", legacyRuns)

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)

    expect(result.missions[0].id).toBe("mission_active")
    expect(result.missions[0].runs.map((run: any) => run.id)).toEqual([
      "run_active_open_1",
      "run_active_open_2",
      "run_active_settled_new",
      "run_active_settled_mid",
      "run_active_settled_old",
    ])
    for (const run of result.missions[0].runs) {
      expect(run.orders).toHaveLength(2)
      expect(run.ordersTruncated).toBe(false)
    }
    expect(result.missions[0]).toMatchObject({
      runsIndexed: 5,
      runsOmitted: 0,
      runsTruncated: false,
      partial: false,
    })

    // 68 on record, 60 bodies read. The active mission spent its full five;
    // history received only the remaining 55.
    expect(result.summary.runsIndexed).toBe(68)
    expect(result.summary.runsShown).toBe(STATUS_TOTAL_RUN_BUDGET)
    expect(fake.bodyReads).toHaveLength(STATUS_TOTAL_RUN_BUDGET)
    const activeBodies = fake.bodyReads.filter((entry) => entry.root === activeRoot)
    expect(activeBodies).toHaveLength(5)
    expect(STATUS_TOTAL_RUN_BUDGET - activeBodies.length).toBe(55)
    // The old allocation divided 20 bodies over active + five finished +
    // legacy (seven roots), so the live mission would have received only two.
    const oldFairShare = Math.max(1, Math.floor(STATUS_RUN_LIMIT / 7))
    expect(oldFairShare).toBe(2)
    expect(activeBodies.length).toBeGreaterThan(oldFairShare)

    // Finished missions were read in full; only the tail of the legacy history
    // (13 indexed, 5 read) did not fit.
    const firstFinished = result.missions[1]
    expect(firstFinished).toMatchObject({
      runsIndexed: 10,
      runsOmitted: 0,
      runsTruncated: false,
      partial: false,
    })
    expect(result.omitted).toEqual({
      missions: 0,
      activeMissions: 0,
      runs: 8,
      runsUnknownRoots: 0,
      legacyRuns: 8,
      activeCapHit: [],
      activeIncomplete: false,
      reason: "budget",
    })
    expect(result.summary.partial).toBe(true)
    expect(result.bounds).toMatchObject({
      maxActiveMissionRuns: STATUS_ACTIVE_MISSION_RUN_CAP,
      maxTotalRuns: STATUS_TOTAL_RUN_BUDGET,
      maxStatusMs: STATUS_READ_DEADLINE_MS,
    })
  })

  test("returns every run of an active mission past the default per-call clamp", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const root = "ses_coord_mid"
    const runs = Array.from({ length: 35 }, (_, index) =>
      settledRun(root, `run_mid_${String(index).padStart(2, "0")}`, 100 - index),
    )
    seed(storage, root, runs, { activeID: "run_mid_00" })
    missions.entries.push(mission("mission_mid", root, { state: "running", updatedAt: 50 }))

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)
    const view = result.missions[0]

    expect(view.runs).toHaveLength(35)
    expect(new Set(view.runs.map((run: any) => run.id)).size).toBe(35)
    expect(view).toMatchObject({
      runsIndexed: 35,
      runsOmitted: 0,
      runsTruncated: false,
      partial: false,
    })
    expect(result.omitted).toMatchObject({
      runs: 0,
      activeCapHit: [],
      activeIncomplete: false,
      reason: "none",
    })
    expect(result.summary.runsShown).toBe(35)
    expect(result.summary.runsIndexed).toBe(35)
    expect(fake.bodyReads).toHaveLength(35)
    // The active read raises the ledger ceiling, but the default remains 20.
    expect(fake.calls[0]).toEqual({
      root,
      limit: STATUS_ACTIVE_MISSION_RUN_CAP,
      offset: 0,
      maxLimit: STATUS_ACTIVE_MISSION_RUN_CAP,
    })
    expect(result.bounds).toMatchObject({
      maxRuns: STATUS_RUN_LIMIT,
      maxActiveMissionRuns: STATUS_ACTIVE_MISSION_RUN_CAP,
      maxTotalRuns: STATUS_TOTAL_RUN_BUDGET,
    })
  })

  test("an active mission over the hard cap keeps open runs first and reports the cap", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const root = "ses_coord_cap"
    const openRuns = [
      makeRun(root, "run_open_old_1", [makeOrder("O1", { stage: "running" })], { updatedAt: 1 }),
      makeRun(root, "run_open_old_2", [makeOrder("O2", { stage: "queued" })], { updatedAt: 2 }),
      makeRun(root, "run_open_old_3", [makeOrder("O3", { stage: "running" })], { updatedAt: 3 }),
    ]
    const settledRuns = Array.from({ length: 65 }, (_, index) =>
      settledRun(root, `run_settled_${String(index).padStart(2, "0")}`, 100 - index),
    )
    const runs = [...settledRuns, ...openRuns]
    seed(storage, root, runs, { activeID: "run_open_old_1" })
    openPanel(storage, root, openRuns.map((run) => run.id))
    missions.entries.push(mission("mission_cap", root, { state: "running", updatedAt: 50 }))

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)
    const view = result.missions[0]

    expect(STATUS_ACTIVE_MISSION_RUN_CAP).toBeGreaterThan(STATUS_RUN_LIMIT)
    expect(STATUS_ACTIVE_MISSION_RUN_CAP).toBeLessThanOrEqual(STATUS_TOTAL_RUN_BUDGET)
    expect(STATUS_RUN_HARD_CAP).toBe(STATUS_ACTIVE_MISSION_RUN_CAP)
    expect(view.runs).toHaveLength(STATUS_ACTIVE_MISSION_RUN_CAP)
    expect(view.runs.slice(0, 3).map((run: any) => run.id).sort()).toEqual([
      "run_open_old_1",
      "run_open_old_2",
      "run_open_old_3",
    ])
    expect(view.runs.map((run: any) => run.id)).toContain("run_settled_00")
    expect(view).toMatchObject({
      runsIndexed: 68,
      runsOmitted: 8,
      runsTruncated: true,
      partial: true,
    })
    expect(result.omitted).toMatchObject({
      missions: 0,
      activeMissions: 0,
      runs: 8,
      runsUnknownRoots: 1,
      legacyRuns: null,
      activeCapHit: ["mission_cap"],
      activeIncomplete: true,
      // The hard cap consumed the whole total budget, so the legacy root was
      // never read; the cap hit is still reported explicitly above.
      reason: "budget",
    })
    expect(result.summary.partial).toBe(true)
  })

  test("reads needs-decision, then running, then stalled before newer finished work", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()

    const active = [
      ["mission_nd", "ses_coord_nd", "needs-decision", 1],
      ["mission_run", "ses_coord_run", "running", 40],
      ["mission_stall", "ses_coord_stall", "stalled", 2],
    ] as const
    for (const [id, coordinator, state, updatedAt] of active) {
      const runs = Array.from({ length: 25 }, (_, index) =>
        settledRun(coordinator, `run_${id}_${index}`, index + 1),
      )
      seed(storage, coordinator, runs)
      missions.entries.push(mission(id, coordinator, { state, updatedAt }))
    }
    // Newer than every active mission, but finished: it must wait.
    seed(
      storage,
      "ses_coord_finished",
      Array.from({ length: 4 }, (_, index) =>
        settledRun("ses_coord_finished", `run_finished_${index}`, index + 1),
      ),
    )
    missions.entries.push(
      mission("mission_finished", "ses_coord_finished", { state: "done", updatedAt: 1_000 }),
    )
    seed(storage, "ses_root", [settledRun("ses_root", "run_legacy", 1)])

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)

    // The three active missions are read in priority order. The first two fit
    // inside the 60-body total; the third gets the last 10 and is flagged as
    // budget-truncated. Finished and legacy roots are not reached.
    expect(fake.calls.map((call) => call.root)).toEqual([
      "ses_coord_nd",
      "ses_coord_run",
      "ses_coord_stall",
    ])
    expect(fake.calls[0]).toMatchObject({
      limit: STATUS_ACTIVE_MISSION_RUN_CAP,
      maxLimit: STATUS_ACTIVE_MISSION_RUN_CAP,
    })
    expect(fake.bodyReads).toHaveLength(STATUS_TOTAL_RUN_BUDGET)
    expect(result.missions.map((view: any) => view.id)).toEqual([
      "mission_nd",
      "mission_run",
      "mission_stall",
      "mission_finished",
    ])
    for (const view of result.missions.slice(0, 2)) {
      expect(view.runs).toHaveLength(25)
      expect(view.runsOmitted).toBe(0)
      expect(view.runsTruncated).toBe(false)
    }
    expect(result.missions[2]).toMatchObject({
      id: "mission_stall",
      runsOmitted: 15,
      runsTruncated: true,
      partial: true,
    })
    expect(result.missions[2].runs).toHaveLength(10)
    expect(result.summary.runsShown).toBe(STATUS_TOTAL_RUN_BUDGET)
    expect(result.missions[3]).toMatchObject({
      id: "mission_finished",
      runs: [],
      runsIndexed: null,
      runsOmitted: null,
      runsTruncated: true,
      partial: true,
    })
    expect(result.omitted).toEqual({
      missions: 1,
      activeMissions: 0,
      runs: 15,
      runsUnknownRoots: 2,
      legacyRuns: null,
      activeCapHit: [],
      activeIncomplete: true,
      reason: "budget",
    })
    expect(result.summary).toMatchObject({
      missionsShown: 4,
      missionsTotal: 4,
      missionsTruncated: false,
      partial: true,
    })
  })

  test("shares the total run budget across several active missions with the larger cap", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    for (const [id, coordinator, updatedAt] of [
      ["mission_a", "ses_coord_a", 20],
      ["mission_b", "ses_coord_b", 10],
    ] as const) {
      seed(
        storage,
        coordinator,
        Array.from({ length: 40 }, (_, index) =>
          settledRun(coordinator, `run_${id}_${index}`, 100 - index),
        ),
      )
      missions.entries.push(mission(id, coordinator, { state: "running", updatedAt }))
    }

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)

    expect(fake.calls.map((call) => call.root)).toEqual(["ses_coord_a", "ses_coord_b"])
    expect(fake.bodyReads).toHaveLength(STATUS_TOTAL_RUN_BUDGET)
    expect(result.missions[0]).toMatchObject({
      runsIndexed: 40,
      runsOmitted: 0,
      runsTruncated: false,
    })
    expect(result.missions[0].runs).toHaveLength(40)
    expect(result.missions[1]).toMatchObject({
      runsIndexed: 40,
      runsOmitted: 20,
      runsTruncated: true,
    })
    expect(result.missions[1].runs).toHaveLength(20)
    expect(result.summary.runsShown).toBe(STATUS_TOTAL_RUN_BUDGET)
    expect(result.omitted).toMatchObject({
      missions: 0,
      activeMissions: 0,
      runs: 20,
      runsUnknownRoots: 1,
      legacyRuns: null,
      activeCapHit: [],
      activeIncomplete: true,
      reason: "budget",
    })
  })

  test("a hanging read is abandoned at the deadline without an unhandled rejection", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const root = "ses_coord_hang"
    seed(
      storage,
      root,
      Array.from({ length: 35 }, (_, index) => settledRun(root, `run_hang_${index}`, index + 1)),
      { activeID: "run_hang_0" },
    )
    const missions = [mission("mission_hang", root, { state: "running" })]
    fake.delayedReject.set(root, { ms: 30, error: new Error("late ledger failure") })

    const started = Date.now()
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions,
      { deadlineMs: 15, now: () => started },
    )
    const elapsed = Date.now() - started

    expect(elapsed).toBeGreaterThanOrEqual(10)
    expect(elapsed).toBeLessThan(1_000)
    // A larger active cap is still raced against the same deadline.
    expect(fake.calls[0]).toMatchObject({
      limit: STATUS_ACTIVE_MISSION_RUN_CAP,
      maxLimit: STATUS_ACTIVE_MISSION_RUN_CAP,
    })
    expect(result.omitted.reason).toBe("deadline")
    expect(result.omitted).toMatchObject({
      missions: 1,
      activeMissions: 1,
      runs: 0,
      runsUnknownRoots: 2,
      legacyRuns: null,
      activeIncomplete: true,
    })
    expect(result.missions[0]).toMatchObject({
      runs: [],
      runsIndexed: null,
      runsOmitted: null,
      runsTruncated: true,
      partial: true,
    })
    expect(result.summary.partial).toBe(true)
    // Let the abandoned read reject: the status read must have observed it.
    await Bun.sleep(50)
  })

  test("never reads a foreign main's mission or renders a foreign-root run", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_own", "ses_coord_own", { state: "running" }),
      mission("mission_foreign", "ses_coord_foreign", {
        mainSessionID: "ses_other_main",
        state: "running",
      }),
    ]
    seed(storage, "ses_coord_own", [
      makeRun("ses_coord_own", "run_own", [settledOrder("OWN")]),
    ])
    seed(storage, "ses_coord_foreign", [
      makeRun("ses_coord_foreign", "run_foreign", [settledOrder("FOREIGN")]),
    ])

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    const result = await output(tool, harness)

    expect(fake.calls.map((call) => call.root)).not.toContain("ses_coord_foreign")
    expect(JSON.stringify(result)).not.toContain("mission_foreign")
    expect(JSON.stringify(result)).not.toContain("ses_coord_foreign")

    // The main-session path is not the only guard: the status builder itself
    // re-checks ownership when called directly.
    const directFake = new FakeStatusLedger(storage)
    await buildMainStatusOutput(readOnlyStatusStore(directFake), "ses_root", [
      mission("mission_own", "ses_coord_own", { state: "running" }),
      mission("mission_foreign", "ses_coord_foreign", {
        mainSessionID: "ses_other_main",
        state: "running",
      }),
    ])
    expect(directFake.calls.map((call) => call.root)).not.toContain("ses_coord_foreign")

    // A faulty store that smuggles a foreign-root body into an owned mission's
    // result must still never have it rendered.
    const faultyFake = new FakeStatusLedger(storage)
    faultyFake.foreignRuns.set("ses_coord_own", [
      makeRun("ses_foreign_root", "run_foreign_body", [settledOrder("SMUGGLED")]),
    ])
    const { harness: faultyHarness, tool: faultyTool } = await setup(
      storage,
      missions,
      readOnlyStatusStore(faultyFake),
    )
    const faulty = await output(faultyTool, faultyHarness)
    expect(faulty.missions[0].runs.map((run: any) => run.id)).toEqual(["run_own"])
    expect(JSON.stringify(faulty)).not.toContain("run_foreign_body")
    expect(JSON.stringify(faulty)).not.toContain("ses_foreign_root")
    expect(faulty.summary.unreadableRuns).toBeGreaterThanOrEqual(1)
    expect(faulty.summary.partial).toBe(true)
    expect(faulty.omitted.reason).toBe("unreadable")
  })

  test("calls only listForStatus, never a write or another store method", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    missions.entries = [mission("mission_read", "ses_coord_read", { state: "running" })]
    seed(storage, "ses_coord_read", [
      makeRun("ses_coord_read", "run_read", [settledOrder("READ")]),
    ])
    const before = storage.snapshot()

    const { harness, tool } = await setup(storage, missions, readOnlyStatusStore(fake))
    await output(tool, harness)

    expect(fake.otherCalls).toBe(0)
    expect(fake.calls.length).toBeGreaterThan(0)
    expect(storage.snapshot()).toBe(before)
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
    expect(storage.scans).toBe(0)
  })
})

describe("orca_status coordinator cost", () => {
  const fable = "claude-agent/fable#medium"
  const own = "opencode-go/deepseek-v4.1-flash"
  const unknown = "unknown/model"

  function sessionUsage(
    model: string,
    cost: number,
    input: number,
    output = 0,
  ): any {
    return {
      model,
      cost,
      tokens: input + output,
      usage: {
        input,
        output,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
    }
  }

  function catalogRates(): ReadonlyMap<string, any> {
    return ratesFromCatalog({
      data: [
        // The subscription provider reports no price; the same model has a
        // bedrock list price, which pricing.ts borrows explicitly.
        { providerID: "claude-agent", id: "fable", cost: [] },
        {
          providerID: "bedrock",
          id: "anthropic.fable",
          cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
        },
        {
          providerID: "opencode-go",
          id: "deepseek-v4.1-flash",
          cost: [{ input: 0.2, output: 1, cache: { read: 0.02, write: 0.1 } }],
        },
        { providerID: "unknown", id: "model", cost: [] },
      ],
    })
  }

  test("separates worker and coordinator cost and sums the known parts", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const rates = catalogRates()

    const entries: Array<[string, string, number]> = [
      ["mission_list", "ses_coord_list", 40],
      ["mission_own", "ses_coord_own", 30],
      ["mission_host", "ses_coord_host", 20],
      ["mission_unknown", "ses_coord_unknown", 10],
    ]
    for (const [id, coordinator, updatedAt] of entries) {
      missions.entries.push(mission(id, coordinator, { state: "running", updatedAt }))
    }
    // Three missions have one worker order with a known host cost; the unknown
    // mission deliberately has no worker, so its total must not become 0.
    for (const [id, coordinator] of entries.slice(0, 3)) {
      seed(storage, coordinator, [
        makeRun(coordinator, `run_${id}`, [
          makeOrder(`${id}_W1`, { cost: 0.1 }),
        ]),
      ])
    }

    const sessions = new Map<string, any>([
      [
        "ses_coord_list",
        sessionUsage(fable, 0, 1_000_000, 500_000),
      ],
      [
        "ses_coord_own",
        sessionUsage(own, 0, 1_000_000, 500_000),
      ],
      [
        "ses_coord_host",
        sessionUsage(own, 2.5, 0),
      ],
      [
        "ses_coord_unknown",
        sessionUsage(unknown, 0, 1_000_000),
      ],
    ])
    const timeouts: number[] = []
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions.entries,
      {
        rates,
        readCoordinatorUsage: async (sessionID, timeoutMs) => {
          timeouts.push(timeoutMs)
          return sessions.get(sessionID)
        },
      },
    )

    const byID = new Map(result.missions.map((view) => [view.id, view] as const))
    const listMission = byID.get("mission_list")!
    expect(listMission.coordinator).toMatchObject({
      model: fable,
      costSource: "estimated",
      costBasis: "list-price",
      costReason: null,
      usage: { input: 1_000_000, output: 500_000 },
    })
    expect(listMission.coordinator.cost).toBeCloseTo(10.5, 10)
    expect(listMission.cost).toMatchObject({ known: 1, unknown: 0, total: 0.1 })
    expect(listMission.costIncludesCoordinator).toBe(false)
    expect(listMission.totalCost).toMatchObject({
      includesCoordinator: true,
      estimated: true,
      listPrice: true,
      partial: false,
    })
    expect(listMission.totalCost.cost).toBeCloseTo(10.6, 10)

    const ownMission = byID.get("mission_own")!
    expect(ownMission.coordinator).toMatchObject({
      model: own,
      costSource: "estimated",
      costBasis: null,
      costReason: null,
    })
    expect(ownMission.coordinator.cost).toBeCloseTo(0.7, 10)
    expect(ownMission.totalCost).toMatchObject({
      includesCoordinator: true,
      estimated: true,
      listPrice: false,
      partial: false,
    })
    expect(ownMission.totalCost.cost).toBeCloseTo(0.8, 10)

    const hostMission = byID.get("mission_host")!
    expect(hostMission.coordinator).toMatchObject({
      cost: 2.5,
      costSource: "host",
      costBasis: null,
      costReason: null,
    })
    expect(hostMission.totalCost.cost).toBeCloseTo(2.6, 10)

    const unknownMission = byID.get("mission_unknown")!
    expect(unknownMission.coordinator.cost).toBeNull()
    expect(unknownMission.coordinator.costSource).toBeNull()
    expect(unknownMission.coordinator.costReason).toBeTruthy()
    expect(unknownMission.totalCost).toEqual({
      cost: null,
      includesCoordinator: false,
      estimated: false,
      listPrice: false,
      partial: true,
    })
    // An unread coordinator cost is reported by totalCost, not by run flags.
    expect(unknownMission.runsTruncated).toBe(false)
    expect(unknownMission.partial).toBe(false)

    expect(timeouts.every((ms) => ms > 0 && ms <= STATUS_COORDINATOR_READ_TIMEOUT_MS)).toBe(true)

    expect(result.summary.cost).toMatchObject({
      known: 3,
      unknown: 0,
      estimated: 0,
      listPrice: 0,
    })
    expect(result.summary.cost.total).toBeCloseTo(0.3, 10)
    expect(result.summary.coordinatorCost).toMatchObject({
      known: 3,
      unknown: 1,
      estimated: 2,
      listPrice: 1,
    })
    expect(result.summary.coordinatorCost.total).toBeCloseTo(13.7, 10)
    expect(result.summary.totalCost).toMatchObject({
      includesCoordinator: false,
      estimated: true,
      listPrice: true,
      partial: true,
    })
    expect(result.summary.totalCost.cost).toBeCloseTo(14, 10)

    // The known mission totals add up to the summary total.
    const summed = result.missions.reduce(
      (total, view) => total + (view.totalCost.cost ?? 0),
      0,
    )
    expect(summed).toBeCloseTo(result.summary.totalCost.cost!, 10)
  })

  test("exposes list-price and unknown reasons on order cost views", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const coordinator = "ses_coord_orders"
    seed(storage, coordinator, [
      makeRun(coordinator, "run_orders", [
        makeOrder("W_list", {
          cost: 0,
          usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          tokens: 1_000_000,
          sessionModel: fable,
        }),
        makeOrder("W_unknown", {
          cost: 0,
          usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          tokens: 1_000_000,
          sessionModel: unknown,
        }),
      ]),
    ])
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      [mission("mission_orders", coordinator, { state: "running" })],
      { rates: catalogRates() },
    )
    const orders = new Map(
      result.missions[0]!.runs[0]!.orders.map((order) => [order.id, order] as const),
    )
    expect(orders.get("W_list")).toMatchObject({
      cost: 3,
      costSource: "estimated",
      costBasis: "list-price",
      costReason: null,
    })
    expect(orders.get("W_unknown")!.cost).toBeNull()
    expect(orders.get("W_unknown")!.costBasis).toBeNull()
    expect(orders.get("W_unknown")!.costReason).toBeTruthy()
    expect(result.missions[0]!.cost).toMatchObject({
      known: 1,
      unknown: 1,
      estimated: 1,
      listPrice: 1,
    })
  })

  test("bounds a hanging coordinator read inside the status deadline", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const coordinator = "ses_coord_hang_cost"
    seed(storage, coordinator, [
      makeRun(coordinator, "run_hang_cost", [makeOrder("W1", { cost: 0.1 })]),
    ])
    const started = Date.now()
    let rejected = false
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      [mission("mission_hang_cost", coordinator, { state: "running" })],
      {
        deadlineMs: 30,
        now: () => started,
        readCoordinatorUsage: () =>
          new Promise((_, reject) => {
            setTimeout(() => {
              rejected = true
              reject(new Error("late coordinator failure"))
            }, 60)
          }),
      },
    )
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(20)
    expect(elapsed).toBeLessThan(1_000)
    expect(result.missions[0]!.coordinator.cost).toBeNull()
    expect(result.missions[0]!.coordinator.costReason).toContain("deadline")
    expect(result.missions[0]!.totalCost).toMatchObject({
      includesCoordinator: false,
      partial: true,
    })
    await Bun.sleep(80)
    expect(rejected).toBe(true)
  })

  test("never reads a foreign mission's coordinator and caps concurrency", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const ownMissions: MissionRef[] = []
    for (let index = 0; index < 8; index += 1) {
      const coordinator = `ses_coord_cap_${index}`
      seed(storage, coordinator, [
        makeRun(coordinator, `run_cap_${index}`, [makeOrder(`W${index}`, { cost: 0.1 })]),
      ])
      const entry = mission(`mission_cap_${index}`, coordinator, {
        state: "running",
        updatedAt: 100 - index,
      })
      ownMissions.push(entry)
      missions.entries.push(entry)
    }
    const foreign = mission("mission_foreign_cost", "ses_coord_foreign_cost", {
      mainSessionID: "ses_other_main",
      state: "running",
      updatedAt: 999,
    })
    missions.entries.push(foreign)

    let active = 0
    let maxActive = 0
    const readSessions: string[] = []
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      [...ownMissions, foreign],
      {
        rates: catalogRates(),
        readCoordinatorUsage: async (sessionID) => {
          readSessions.push(sessionID)
          active += 1
          maxActive = Math.max(maxActive, active)
          await Bun.sleep(5)
          active -= 1
          return sessionUsage(own, 0, 1_000_000)
        },
      },
    )

    expect(readSessions).not.toContain("ses_coord_foreign_cost")
    expect(maxActive).toBeGreaterThan(0)
    expect(maxActive).toBeLessThanOrEqual(STATUS_COORDINATOR_READ_CONCURRENCY)
    expect(STATUS_COORDINATOR_READ_CONCURRENCY).toBeLessThanOrEqual(4)
    expect(result.missions).toHaveLength(8)
    expect(result.missions.every((view) => view.coordinator.cost !== null)).toBe(true)
  })
})

describe("orca_status reviewer bounds and honesty fixes", () => {
  function verifiedOrder(id: string): Order {
    return makeOrder(id, {
      stage: "verified",
      verify: {
        verdict: "verified",
        reasons: [],
        checks: [],
        attributed: [],
        unattributed: [],
        at: 1,
      },
    })
  }

  function runWith(root: string, id: string, updatedAt = 1): Run {
    return makeRun(root, id, [verifiedOrder(`${id}_W1`)], { updatedAt })
  }

  test("B1: authority, rates, parent check and coordinator read share the execute deadline", async () => {
    // Authority that never resolves fails closed and fast.
    const hangingAuthority: MissionLookup = {
      findByCoordinator: async () => undefined,
      listByMain: () => new Promise(() => {}),
    }
    const authoritySetup = await setup(
      new MemoryStorage(),
      hangingAuthority,
      undefined,
      { deadlineMs: 20 },
    )
    let started = Date.now()
    await expect(output(authoritySetup.tool, authoritySetup.harness)).rejects.toThrow(
      /timed out resolving caller authority/,
    )
    expect(Date.now() - started).toBeLessThan(500)

    // A hanging parentID check also fails closed.
    const parentStorage = new MemoryStorage()
    seed(parentStorage, "ses_root", [runWith("ses_root", "run_parent")])
    const parentSetup = await setup(parentStorage, undefined, undefined, {
      deadlineMs: 20,
    })
    ;(parentSetup.harness.ctx as any).session.get = () => new Promise(() => {})
    started = Date.now()
    await expect(output(parentSetup.tool, parentSetup.harness)).rejects.toThrow(
      /timed out checking the caller session/,
    )
    expect(Date.now() - started).toBeLessThan(500)

    // A hanging catalog read falls back to empty rates; worker cost becomes
    // unknown with the catalog-unavailable reason.
    const rateStorage = new MemoryStorage()
    seed(rateStorage, "ses_root", [
      makeRun("ses_root", "run_rates", [
        makeOrder("R1", {
          cost: 0,
          usage: { input: 1_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          tokens: 1_000,
          sessionModel: "opencode-go/deepseek-v4.1-flash",
        }),
      ]),
    ])
    const rateSetup = await setup(rateStorage, undefined, undefined, {
      deadlineMs: 1_200,
    })
    ;(rateSetup.harness.ctx as any).model = {
      list: () => new Promise(() => {}),
    }
    started = Date.now()
    const rateResult = await output(rateSetup.tool, rateSetup.harness)
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(rateResult.runs[0].orders[0].cost).toBeNull()
    expect(rateResult.runs[0].orders[0].costReason).toContain("catalog unavailable")

    // A hanging coordinator-role listForStatus returns a bounded partial.
    const coordinator = "ses_coord_deadline"
    const missionLookup = new FakeMissions()
    missionLookup.entries = [mission("mission_deadline", coordinator, { state: "running" })]
    const fake = new FakeStatusLedger()
    fake.hanging.add(coordinator)
    const coordinatorSetup = await setup(
      new MemoryStorage(),
      missionLookup,
      readOnlyStatusStore(fake),
      { deadlineMs: 20 },
    )
    started = Date.now()
    const coordinatorResult = await output(
      coordinatorSetup.tool,
      coordinatorSetup.harness,
      "orca-coordinator",
      coordinator,
    )
    expect(Date.now() - started).toBeLessThan(500)
    expect(coordinatorResult.omitted.reason).toBe("deadline")
    expect(coordinatorResult.omitted.runsUnknownRoots).toBe(1)
    expect(coordinatorResult.summary.partial).toBe(true)
    expect(coordinatorResult.summary.totalCost.cost).toBeNull()
    expect(coordinatorResult.runs).toEqual([])
  })

  test("B2: internal options are clamped to the advertised bounds", async () => {
    // Total run budget: 1 active + 5 finished × 20 runs, requested 10_000.
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const activeRoot = "ses_coord_budget_active"
    seed(storage, activeRoot, Array.from({ length: 20 }, (_, index) => runWith(activeRoot, `run_active_${index}`, index)))
    missions.entries.push(
      mission("mission_budget_active", activeRoot, { state: "running", updatedAt: 100 }),
    )
    for (let index = 0; index < 5; index += 1) {
      const root = `ses_coord_budget_done_${index}`
      seed(storage, root, Array.from({ length: 20 }, (_, runIndex) => runWith(root, `run_done_${index}_${runIndex}`, runIndex)))
      missions.entries.push(
        mission(`mission_budget_done_${index}`, root, {
          state: "done",
          updatedAt: 90 - index,
        }),
      )
    }
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions.entries,
      { totalRunBudget: 10_000 },
    )
    expect(result.bounds.maxTotalRuns).toBe(STATUS_TOTAL_RUN_BUDGET)
    expect(fake.bodyReads).toHaveLength(STATUS_TOTAL_RUN_BUDGET)

    // Deadline option: 10_000 ms is clamped to 2_500 ms. The fake clock jumps
    // to 5_000 ms at the first read, so a clamped deadline refuses to read.
    let calls = 0
    const deadlineFake = new FakeStatusLedger()
    const deadlineRoot = "ses_coord_deadline_cap"
    seed(deadlineFake.storage, deadlineRoot, [runWith(deadlineRoot, "run_deadline_cap")])
    const deadlineResult = await buildMainStatusOutput(
      readOnlyStatusStore(deadlineFake),
      "ses_root",
      [mission("mission_deadline_cap", deadlineRoot, { state: "running" })],
      {
        deadlineMs: 10_000,
        now: () => {
          calls += 1
          return calls === 1 ? 0 : 5_000
        },
      },
    )
    expect(deadlineFake.calls).toEqual([])
    expect(deadlineResult.omitted.reason).toBe("deadline")
  })

  test("H2: missing bodies and an unindexed active run never undercount omissions", async () => {
    // Missing legacy body: three indexed, one body absent.
    const legacyStorage = new MemoryStorage()
    const legacyFake = new FakeStatusLedger(legacyStorage)
    seed(legacyStorage, "ses_root", [runWith("ses_root", "run_ok_1"), runWith("ses_root", "run_ok_2")], {
      index: ["run_ok_1", "run_ok_2", "run_missing"],
    })
    const legacySetup = await setup(legacyStorage, undefined, readOnlyStatusStore(legacyFake))
    const legacyResult = await output(legacySetup.tool, legacySetup.harness)
    expect(legacyResult.runs).toHaveLength(2)
    expect(legacyResult.omitted.runs).toBe(1)
    expect(legacyResult.omitted.legacyRuns).toBe(1)
    expect(legacyResult.omitted.reason).toBe("unreadable")
    expect(legacyResult.summary.runsTruncated).toBe(true)

    // Unindexed active run plus one missing indexed body: runsShown alone would
    // hide the omission, so unreadable must be counted.
    const missionStorage = new MemoryStorage()
    const missionFake = new FakeStatusLedger(missionStorage)
    const root = "ses_coord_unindexed"
    seed(
      missionStorage,
      root,
      [runWith(root, "run_indexed_ok"), runWith(root, "run_active_unindexed")],
      { index: ["run_indexed_ok", "run_missing"], activeID: "run_active_unindexed" },
    )
    const missions = new FakeMissions()
    missions.entries = [mission("mission_unindexed", root, { state: "running" })]
    const missionSetup = await setup(
      missionStorage,
      missions,
      readOnlyStatusStore(missionFake),
    )
    const missionResult = await output(missionSetup.tool, missionSetup.harness)
    expect(missionResult.missions[0].runs).toHaveLength(2)
    expect(missionResult.missions[0].runsOmitted).toBe(1)
    expect(missionResult.missions[0].runsTruncated).toBe(true)
    expect(missionResult.summary.runsTruncated).toBe(true)
    expect(missionResult.omitted.reason).toBe("unreadable")
  })

  test("H3: a budget-limited active read still reports the mission's own cap hit", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    const counts = [40, 65]
    for (let index = 0; index < counts.length; index += 1) {
      const root = `ses_coord_cap_${index}`
      const count = counts[index]!
      seed(
        storage,
        root,
        Array.from({ length: count }, (_, runIndex) => runWith(root, `run_cap_${index}_${runIndex}`, runIndex)),
      )
      missions.entries.push(
        mission(`mission_cap_${index}`, root, {
          state: "running",
          // Newest first: 40 bodies, then the 65-run mission with 20 left.
          updatedAt: counts.length - index,
        }),
      )
    }
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions.entries,
    )
    expect(fake.calls.map((call) => call.root)).toEqual([
      "ses_coord_cap_0",
      "ses_coord_cap_1",
    ])
    expect(fake.calls[1]!.limit).toBe(20)
    expect(fake.bodyReads).toHaveLength(STATUS_TOTAL_RUN_BUDGET)
    expect(result.omitted.activeCapHit).toEqual(["mission_cap_1"])
    // No false hit on a mission read in full below the cap.
    expect(result.omitted.activeCapHit).not.toContain("mission_cap_0")
  })

  test("H4/H5: total cost completeness includes unread roots and stays null when nothing is known", async () => {
    // 21 active missions: 20 rendered/read, one beyond the mission limit.
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const missions = new FakeMissions()
    for (let index = 0; index < 21; index += 1) {
      const root = `ses_coord_totals_${index}`
      seed(storage, root, [
        makeRun(root, `run_totals_${index}`, [makeOrder(`W${index}`, { cost: 0.1 })]),
      ])
      missions.entries.push(
        mission(`mission_totals_${index}`, root, {
          state: "running",
          updatedAt: 100 - index,
        }),
      )
    }
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions.entries,
      {
        rates: new Map(),
        readCoordinatorUsage: async () => ({
          model: "provider/model",
          cost: 1,
          tokens: 0,
          usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        }),
      },
    )
    expect(result.missions).toHaveLength(STATUS_MISSION_LIMIT)
    expect(result.omitted.missions).toBe(1)
    expect(result.summary.coordinatorCost).toMatchObject({ known: 20, unknown: 0 })
    expect(result.summary.totalCost).toMatchObject({
      includesCoordinator: false,
      partial: true,
    })

    // Nothing read at all: the total is unknown, never a fabricated zero.
    const noneFake = new FakeStatusLedger()
    const noneRoot = "ses_coord_none"
    seed(noneFake.storage, noneRoot, [makeRun(noneRoot, "run_none", [])])
    const none = await buildMainStatusOutput(
      readOnlyStatusStore(noneFake),
      "ses_root",
      [mission("mission_none", noneRoot, { state: "running" })],
      { deadlineMs: 0 },
    )
    expect(noneFake.calls).toEqual([])
    expect(none.summary.totalCost.cost).toBeNull()
    expect(none.summary.totalCost.partial).toBe(true)
    expect(none.summary.totalCost.includesCoordinator).toBe(false)
  })

  test("H6: the schema points runsIndexed at omitted.runsUnknownRoots", async () => {
    const { tool } = await setup()
    const schema = tool.output as any
    expect(schema.properties.summary.properties.runsIndexed.description).toContain(
      "omitted.runsUnknownRoots",
    )
  })

  test("H7: option-list slicing marks text truncation in all three places", async () => {
    const options = Array.from({ length: STATUS_MAX_OPTIONS + 4 }, (_, index) => `O${index}`)

    const ledgerStorage = new MemoryStorage()
    seed(ledgerStorage, "ses_root", [
      makeRun("ses_root", "run_option_ledger", [], {
        decisions: [
          { id: "d_1", question: "Pick?", options, status: "open", at: 1 },
        ],
      }),
    ])
    const ledgerSetup = await setup(ledgerStorage)
    const ledgerResult = await output(ledgerSetup.tool, ledgerSetup.harness)
    expect(ledgerResult.runs[0].openDecisions[0].options).toHaveLength(STATUS_MAX_OPTIONS)
    expect(ledgerResult.summary.textTruncated).toBe(true)

    const reportStorage = new MemoryStorage()
    seed(reportStorage, "ses_root", [
      makeRun("ses_root", "run_option_report", [
        makeOrder("W1", {
          stage: "needs-input",
          report: {
            status: "needs-decision",
            summary: "",
            files: [],
            checks: [],
            followups: [],
            decision: { question: "Pick?", options },
          },
        }),
      ]),
    ])
    const reportSetup = await setup(reportStorage)
    const reportResult = await output(reportSetup.tool, reportSetup.harness)
    expect(reportResult.runs[0].openDecisions[0].options).toHaveLength(STATUS_MAX_OPTIONS)
    expect(reportResult.summary.textTruncated).toBe(true)

    const missionStorage = new MemoryStorage()
    const missionMissions = new FakeMissions()
    missionMissions.entries = [
      mission("mission_options", "ses_coord_options", {
        state: "needs-decision",
        openDecisions: [{ id: "d_1", question: "Pick?", options }],
      }),
    ]
    seed(missionStorage, "ses_coord_options", [
      makeRun("ses_coord_options", "run_option_mission", []),
    ])
    const missionSetup = await setup(missionStorage, missionMissions)
    const missionResult = await output(missionSetup.tool, missionSetup.harness)
    expect(missionResult.missions[0].openDecisions[0].options).toHaveLength(STATUS_MAX_OPTIONS)
    expect(missionResult.summary.textTruncated).toBe(true)
  })

  test("H8: a stale openDecisionCount cannot undercount present decisions", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_stale", "ses_coord_stale", {
        state: "needs-decision",
        openDecisions: [
          { id: "d_1", question: "First?", options: ["A"] },
          { id: "d_2", question: "Second?", options: ["B"] },
          { id: "d_3", question: "Third?", options: ["C"] },
        ],
        openDecisionCount: 1,
      }),
    ]
    seed(storage, "ses_coord_stale", [makeRun("ses_coord_stale", "run_stale", [])])
    const { harness, tool } = await setup(storage, missions)
    const result = await output(tool, harness)
    expect(result.missions[0].openDecisions).toHaveLength(3)
    expect(result.missions[0].decisionsTotal).toBe(3)
    expect(result.missions[0].decisionsTruncated).toBe(false)
    expect(result.summary.openDecisions).toBe(3)
  })

  test("H9: duplicate roots are read once, rendered without runs, and not summed twice", async () => {
    const storage = new MemoryStorage()
    const fake = new FakeStatusLedger(storage)
    const shared = "ses_coord_shared"
    seed(storage, shared, [makeRun(shared, "run_shared", [makeOrder("W1", { cost: 0.1 })])])
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_first", shared, { state: "running", updatedAt: 20 }),
      mission("mission_duplicate", shared, { state: "running", updatedAt: 10 }),
    ]
    const result = await buildMainStatusOutput(
      readOnlyStatusStore(fake),
      "ses_root",
      missions.entries,
      {
        readCoordinatorUsage: async () => ({
          model: "provider/model",
          cost: 1,
          tokens: 0,
          usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        }),
      },
    )
    expect(fake.calls.filter((call) => call.root === shared)).toHaveLength(1)
    expect(result.missions[0].runs).toHaveLength(1)
    expect(result.missions[1].runs).toEqual([])
    expect(result.missions[1].runsIndexed).toBeNull()
    expect(result.missions[1].partial).toBe(true)
    expect(result.omitted.missions).toBe(1)
    // The duplicate root was read and the empty legacy root was read, so no
    // root remains unknown.
    expect(result.omitted.runsUnknownRoots).toBe(0)
    expect(result.summary.runsShown).toBe(1)
    expect(result.summary.coordinatorCost.known).toBe(1)

    // Empty and main-session coordinator bindings are never read.
    const invalidStorage = new MemoryStorage()
    const invalidFake = new FakeStatusLedger(invalidStorage)
    const invalidMissions = new FakeMissions()
    invalidMissions.entries = [
      mission("mission_empty", "", { state: "running" }),
      mission("mission_main_root", "ses_root", { state: "running" }),
    ]
    const invalid = await buildMainStatusOutput(
      readOnlyStatusStore(invalidFake),
      "ses_root",
      invalidMissions.entries,
    )
    expect(invalidFake.calls.filter((call) => call.root === "")).toEqual([])
    expect(invalidFake.calls.filter((call) => call.root === "ses_root")).toHaveLength(1)
    expect(invalid.missions.every((view) => view.runs.length === 0)).toBe(true)
    expect(invalid.missions.every((view) => view.partial)).toBe(true)
    expect(invalid.omitted.missions).toBe(2)
  })

  test("H11: a rejected foreign body alone is unreadable, not a cap hit", () => {
    const own = runWith("ses_root", "run_own_h11")
    const foreign = runWith("ses_foreign", "run_foreign_h11")
    const result = buildStatusOutput("ses_root", {
      runs: [own, foreign],
      indexedRuns: 1,
      truncated: false,
      unreadable: 0,
    })
    expect(result.summary.unreadableRuns).toBe(1)
    expect(result.omitted.runs).toBe(1)
    expect(result.omitted.reason).toBe("unreadable")
    expect(result.summary.runsTruncated).toBe(true)
  })
})

describe("orca_status through the real MissionStore", () => {
  test("main and coordinator reads never write storage", async () => {
    const storage = new MemoryStorage()
    const missionStore = new MissionStore(storage)
    const created = await missionStore.create({
      mainSessionID: "ses_root",
      coordinatorSessionID: "ses_coord_real",
      goal: "real store mission",
      brief: "do the work",
    })
    seed(storage, "ses_coord_real", [
      makeRun("ses_coord_real", "run_real", [makeOrder("R1", { stage: "running" })]),
    ])
    const { harness, tool } = await setup(storage, missionStore)

    storage.resetCalls()
    const mainResult = await output(tool, harness, "orca")
    expect(mainResult.missions.map((view: any) => view.id)).toEqual([created.id])
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])

    storage.resetCalls()
    const coordinatorResult = await output(tool, harness, "orca-coordinator", "ses_coord_real")
    expect(coordinatorResult.runs.map((run: any) => run.id)).toEqual(["run_real"])
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })

  test("a miss on the read path is still read-only", async () => {
    const storage = new MemoryStorage()
    const missionStore = new MissionStore(storage)
    await missionStore.create({
      mainSessionID: "ses_root",
      coordinatorSessionID: "ses_coord_miss",
      goal: "mission found by scan",
      brief: "do the work",
    })
    // Simulate an interrupted create: the record and main index exist, the
    // coordinator index does not. Reading status must recover the binding
    // without repairing or rewriting any index.
    storage.values.delete(`orca/mission/coord/ses_coord_miss`)
    seed(storage, "ses_coord_miss", [
      makeRun("ses_coord_miss", "run_miss", [makeOrder("M1")]),
    ])
    const { harness, tool } = await setup(storage, missionStore)

    storage.resetCalls()
    const result = await output(tool, harness, "orca-coordinator", "ses_coord_miss")
    expect(result.rootSessionID).toBe("ses_coord_miss")
    expect(result.runs.map((run: any) => run.id)).toEqual(["run_miss"])
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })
})

describe("orca_status is read-only", () => {
  test("never writes, removes, scans, rebuilds a panel index, reads VCS, lists children, or calls tools", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_a", [
      makeOrder("W1", { stage: "running", childSessionID: "ses_child" }),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: "run_a" })
    const before = harness.storage.snapshot()
    harness.storage.resetCalls()

    await output(tool, harness)

    expect(harness.storage.snapshot()).toBe(before)
    expect(harness.storage.sets).toEqual([])
    expect(harness.storage.removes).toEqual([])
    expect(harness.storage.scans).toBe(0)
    expect(harness.storage.values.has("orca/panel/ses_root")).toBe(false)
    expect(harness.vcsCalls).toBe(0)
    expect(harness.sessionListCalls).toBe(0)
  })

  test("leaves an existing panel index untouched", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_a", [makeOrder("W1")])
    seed(harness.storage, "ses_root", [run], { activeID: "run_a" })
    const storedPanel = { version: 1, indexHash: "kept", entries: [{ id: "run_a", updatedAt: 1, open: false }] }
    harness.storage.values.set("orca/panel/ses_root", storedPanel)
    const before = harness.storage.snapshot()
    harness.storage.resetCalls()

    await output(tool, harness)

    expect(harness.storage.snapshot()).toBe(before)
    expect(harness.storage.values.get("orca/panel/ses_root")).toBe(storedPanel)
    expect(harness.storage.sets).toEqual([])
    expect(harness.storage.removes).toEqual([])
  })
})

describe("orca_status bounds, empty and partial data", () => {
  test("returns an honest empty result for a root with no runs", async () => {
    const { harness, tool } = await setup()

    const result = await output(tool, harness)
    expect(result.runs).toEqual([])
    expect(result.summary).toMatchObject({
      runsShown: 0,
      runsIndexed: 0,
      runsTruncated: false,
      ordersShown: 0,
      ordersTotal: 0,
      running: 0,
      needsYou: 0,
      openDecisions: 0,
      partial: false,
      tokens: { known: 0, unknown: 0, total: 0 },
    })
    expect(result.bounds.maxRuns).toBe(STATUS_RUN_LIMIT)
    expect(harness.storage.sets).toEqual([])
  })

  test("bounds runs, keeps the active and open runs, and reports exact truncation", async () => {
    const storage = new MemoryStorage()
    const { harness, tool } = await setup(storage)
    const runs: Run[] = []
    for (let index = 0; index < STATUS_RUN_LIMIT + 5; index += 1) {
      const id = `run_${String(index).padStart(2, "0")}`
      runs.push(makeRun("ses_root", id, [makeOrder("W1")], { updatedAt: 1_000 + index }))
    }
    // Unindexed open metadata is ignored; indexed open metadata is preferred
    // even when the run is older than the newest bounded slice.
    const openOld = runs[1]!
    seed(storage, "ses_root", runs, {
      activeID: runs[0]!.id,
      index: [...runs].reverse().map((run) => run.id),
    })
    storage.values.set("orca/panel/ses_root", {
      version: 1,
      indexHash: "x",
      entries: [
        { id: openOld.id, updatedAt: 1_001, open: true },
        { id: "run_not_indexed", updatedAt: 9_999, open: true },
      ],
    })
    storage.resetCalls()

    const result = await output(tool, harness)
    expect(result.runs).toHaveLength(STATUS_RUN_LIMIT)
    expect(result.summary.runsIndexed).toBe(STATUS_RUN_LIMIT + 5)
    expect(result.summary.runsTruncated).toBe(true)
    expect(result.summary.partial).toBe(true)
    expect(result.runs.map((run: any) => run.id)).toContain(openOld.id)
    expect(result.runs.find((run: any) => run.id === openOld.id).active).toBe(false)
    expect(result.runs.find((run: any) => run.id === runs[0]!.id).active).toBe(true)
    expect(result.runs.map((run: any) => run.id)).not.toContain("run_not_indexed")
    expect(result.runs.map((run: any) => run.id)).not.toContain(runs[2]!.id)

    const bodyReads = storage.gets.filter((key) => key.startsWith("orca/run/"))
    expect(bodyReads.length).toBeLessThanOrEqual(STATUS_RUN_LIMIT)
    expect(bodyReads.length).toBeLessThan(runs.length)
    // The single root is the legacy one; its omitted bodies are reported with
    // the per-root cap as the reason.
    expect(result.omitted).toEqual({
      missions: 0,
      activeMissions: 0,
      runs: runs.length - STATUS_RUN_LIMIT,
      runsUnknownRoots: 0,
      legacyRuns: runs.length - STATUS_RUN_LIMIT,
      activeCapHit: [],
      activeIncomplete: false,
      reason: "cap",
    })
    expect(storage.sets).toEqual([])
    expect(storage.removes).toEqual([])
  })

  test("bounds orders and open decisions while still counting all read orders", async () => {
    const { harness, tool } = await setup()
    const orders: Order[] = []
    for (let index = 0; index < STATUS_MAX_ORDERS_PER_RUN + 10; index += 1) {
      const id = `W${index + 1}`
      orders.push(
        makeOrder(id, {
          stage: index < 55 ? "running" : "returned",
          ...(index === 0 ? { tokens: 0, sessionModel: "provider/model#high" } : {}),
          ...(index === 1
            ? { tokens: 150, model: "requested/only", sessionModel: undefined }
            : {}),
        }),
      )
    }
    const decisions: Decision[] = Array.from(
      { length: STATUS_MAX_OPEN_DECISIONS + 5 },
      (_, index) => ({
        id: `d_${index}`,
        question: `Question ${index}`,
        options: ["A", "B"],
        status: "open",
        at: index,
      }),
    )
    const run = makeRun("ses_root", "run_big", orders, {
      decisions,
      updatedAt: 2,
    })
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    const view = result.runs[0]
    expect(view.orders).toHaveLength(STATUS_MAX_ORDERS_PER_RUN)
    expect(view.ordersTotal).toBe(STATUS_MAX_ORDERS_PER_RUN + 10)
    expect(view.ordersTruncated).toBe(true)
    expect(view.orders.map((order: any) => order.id)).toContain("W1")
    expect(view.openDecisions).toHaveLength(STATUS_MAX_OPEN_DECISIONS)
    expect(view.decisionsTotal).toBe(STATUS_MAX_OPEN_DECISIONS + 5)
    expect(view.decisionsTruncated).toBe(true)
    expect(result.summary.ordersTotal).toBe(STATUS_MAX_ORDERS_PER_RUN + 10)
    expect(result.summary.ordersShown).toBe(STATUS_MAX_ORDERS_PER_RUN)
    expect(result.summary.running).toBe(55)
    // Running/queued and returned work are not interventions. The 15 open
    // ledger decisions have no needs-decision order to represent them, so each
    // adds one standalone attention unit.
    expect(result.summary.ordersNeedingYou).toBe(0)
    expect(result.summary.standaloneDecisions).toBe(STATUS_MAX_OPEN_DECISIONS + 5)
    expect(result.summary.needsYou).toBe(STATUS_MAX_OPEN_DECISIONS + 5)
    expect(result.summary.awaitingVerification).toBe(5)
    expect(result.summary.recordedVerifications).toBe(0)
    expect(result.summary.openDecisions).toBe(STATUS_MAX_OPEN_DECISIONS + 5)
    expect(result.summary.decisionsTruncated).toBe(true)
    expect(result.summary.ordersTruncated).toBe(true)
    expect(result.summary.tokens).toEqual({ known: 2, unknown: 58, total: 150 })

    // Unknown is null; a real zero stays zero; the requested model is never
    // presented as the actual session model.
    expect(view.orders.find((order: any) => order.id === "W1")).toMatchObject({
      tokens: 0,
      model: "provider/model#high",
    })
    expect(view.orders.find((order: any) => order.id === "W2")).toMatchObject({
      tokens: 150,
      model: null,
    })
    expect(view.orders.find((order: any) => order.id === "W3")).toMatchObject({
      tokens: null,
      model: null,
    })
  })

  test("truncates long text without returning prompts or check output", async () => {
    const { harness, tool } = await setup()
    const longGoal = `G${"x".repeat(STATUS_MAX_GOAL_CHARS + 50)}`
    const longQuestion = `Q${"y".repeat(STATUS_MAX_QUESTION_CHARS + 50)}`
    const run = makeRun(
      "ses_root",
      "run_text",
      [
        makeOrder("W1", {
          goal: longGoal,
          report: {
            status: "needs-decision",
            summary: "SECRET REPORT SUMMARY",
            files: [],
            checks: [{ name: "test", passed: false, outputTail: "SECRET CHECK OUTPUT" }],
            followups: [],
          },
          stage: "needs-input",
        }),
      ],
      {
        decisions: [
          {
            id: "d_1",
            question: longQuestion,
            options: ["OK"],
            status: "open",
            at: 1,
          },
        ],
      },
    )
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.summary.textTruncated).toBe(true)
    expect(result.runs[0].orders[0].goal.length).toBeLessThanOrEqual(STATUS_MAX_GOAL_CHARS)
    expect(result.runs[0].openDecisions[0].question.length).toBeLessThanOrEqual(
      STATUS_MAX_QUESTION_CHARS,
    )
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("SECRET PROMPT")
    expect(serialized).not.toContain("SECRET REPORT")
    expect(serialized).not.toContain("SECRET CHECK")
  })
})

describe("orca_status verification and needs", () => {
  test("never presents a stored verified stage as a current verdict", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_verified", [
      makeOrder("W1", {
        goal: "finished work",
        stage: "verified",
        verify: {
          verdict: "verified",
          reasons: ["SECRET REASON"],
          checks: [{ name: "test", passed: true, outputTail: "SECRET CHECK" }],
          attributed: [],
          unattributed: [],
          fingerprint: "fp",
          at: 2,
        },
      }),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    const order = result.runs[0].orders[0]
    expect(order.stage).toBe("returned")
    expect(order.verification).toBe("recorded")
    // Stored success is historical: it is neither an intervention nor a
    // current verdict, and it does not inflate needsYou forever.
    expect(order.need).toBeNull()
    expect(result.summary.needsYou).toBe(0)
    expect(result.summary.ordersNeedingYou).toBe(0)
    expect(result.summary.awaitingVerification).toBe(0)
    expect(result.summary.recordedVerifications).toBe(1)
    expect(scanForVerdict(result)).toBe(false)
    expect(JSON.stringify(result)).not.toContain("SECRET")
    expect(JSON.stringify(result)).not.toContain("verdict")
  })

  test("returned work is awaiting routine verification, not an intervention", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_returned", [
      makeOrder("W1", { goal: "finished work", stage: "returned" }),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.runs[0].orders[0]).toMatchObject({
      stage: "returned",
      need: null,
      verification: "pending",
    })
    expect(result.summary.needsYou).toBe(0)
    expect(result.summary.awaitingVerification).toBe(1)
    expect(result.summary.recordedVerifications).toBe(0)
  })

  test("maps needs-input reports to specific attention kinds and open decisions", async () => {
    const statuses = [
      ["needs-decision", "decision"],
      ["needs-info", "info"],
      ["needs-agent", "agent"],
      ["needs-review", "review"],
      ["blocked", "input"],
    ] as const

    for (const [status, need] of statuses) {
      const { harness, tool } = await setup()
      const run = makeRun("ses_root", "run_need", [
        makeOrder("W1", {
          stage: "needs-input",
          report: {
            status,
            summary: "s",
            files: [],
            checks: [],
            followups: [],
          },
        }),
      ])
      seed(harness.storage, "ses_root", [run], { activeID: run.id })
      const result = await output(tool, harness)
      expect(result.runs[0].orders[0].need).toBe(need)
      expect(result.summary.ordersNeedingYou).toBe(1)
      expect(result.summary.standaloneDecisions).toBe(0)
      expect(result.summary.needsYou).toBe(1)
      if (status === "needs-decision") {
        // The report is visible even though no structured ledger decision was
        // written: it is one surface, already represented by the order need.
        expect(result.runs[0].openDecisions).toEqual([
          {
            id: "report:W1",
            source: "report",
            orderID: "W1",
            question: "",
            options: [],
            recommendation: null,
          },
        ])
        expect(result.summary.openDecisions).toBe(1)
      } else {
        expect(result.runs[0].openDecisions).toEqual([])
        expect(result.summary.openDecisions).toBe(0)
      }
    }
  })

  test("surfaces a needs-decision report's own question when ledger decisions are empty", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_report_decision", [
      makeOrder("W1", {
        stage: "needs-input",
        report: {
          status: "needs-decision",
          summary: "s",
          files: [],
          checks: [],
          followups: [],
          decision: {
            question: "Ship the migration?",
            options: ["Yes", "No"],
            recommendation: "Yes",
          },
        },
      }),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.runs[0].openDecisions).toEqual([
      {
        id: "report:W1",
        source: "report",
        orderID: "W1",
        question: "Ship the migration?",
        options: ["Yes", "No"],
        recommendation: "Yes",
      },
    ])
    expect(result.summary.openDecisions).toBe(1)
    expect(result.summary.ordersNeedingYou).toBe(1)
    expect(result.summary.standaloneDecisions).toBe(0)
    expect(result.summary.needsYou).toBe(1)
  })

  test("counts a ledger decision once when a needs-decision order already represents it", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_both", [
      makeOrder("W1", {
        stage: "needs-input",
        report: {
          status: "needs-decision",
          summary: "s",
          files: [],
          checks: [],
          followups: [],
          decision: {
            question: "Ship?",
            options: ["Yes", "No"],
          },
        },
      }),
    ], {
      decisions: [
        {
          id: "d_1",
          question: "Ship?",
          options: ["Yes", "No"],
          status: "open",
          at: 1,
        },
      ],
    })
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.runs[0].openDecisions).toEqual([
      {
        id: "d_1",
        source: "ledger",
        orderID: null,
        question: "Ship?",
        options: ["Yes", "No"],
        recommendation: null,
      },
    ])
    expect(result.summary.openDecisions).toBe(1)
    expect(result.summary.ordersNeedingYou).toBe(1)
    expect(result.summary.standaloneDecisions).toBe(0)
    expect(result.summary.needsYou).toBe(1)
  })

  test("counts standalone ledger decisions as attention without double counting", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_decision_only", [], {
      decisions: [
        {
          id: "d_1",
          question: "Ship?",
          options: ["Yes", "No"],
          status: "open",
          at: 1,
        },
      ],
    })
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.summary.openDecisions).toBe(1)
    expect(result.summary.ordersNeedingYou).toBe(0)
    expect(result.summary.standaloneDecisions).toBe(1)
    expect(result.summary.needsYou).toBe(1)
    expect(result.runs[0]).toMatchObject({
      needsYou: 1,
      ordersNeedingYou: 0,
      standaloneDecisions: 1,
    })
  })

  test("a failed order needs attention and a running order is counted separately", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_mix", [
      makeOrder("W1", { stage: "failed" }),
      makeOrder("W2", { stage: "running", childSessionID: "ses_child" }),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(result.summary.running).toBe(1)
    expect(result.summary.failed).toBe(1)
    expect(result.summary.needsYou).toBe(1)
    expect(result.runs[0].orders[1].childSessionID).toBe("ses_child")
  })
})

describe("orca_status represents a realistic coordinator snapshot", () => {
  test("answers running, attention and token questions in one call, matching direct ledger lookups", async () => {
    const { harness, tool } = await setup()
    const runs = [
      makeRun("ses_root", "run_run", [
        makeOrder("W1", {
          goal: "implement parser",
          stage: "running",
          childSessionID: "ses_child_run",
          sessionModel: "opencode-go/deepseek-v4.1-flash",
          tokens: 120,
        }),
        makeOrder("W2", { goal: "write tests", stage: "queued" }),
      ], { updatedAt: 10 }),
      makeRun("ses_root", "run_decision", [
        makeOrder("W1", {
          goal: "choose schema",
          stage: "needs-input",
          childSessionID: "ses_child_decision",
          report: {
            status: "needs-decision",
            summary: "SECRET",
            files: [],
            checks: [],
            followups: [],
          },
        }),
      ], {
        updatedAt: 20,
        decisions: [
          {
            id: "d_1",
            question: "Use the strict schema?",
            options: ["Yes", "No"],
            recommendation: "Yes",
            status: "open",
            at: 2,
          },
        ],
      }),
      makeRun("ses_root", "run_done", [
        makeOrder("W1", {
          goal: "finish docs",
          stage: "verified",
          childSessionID: "ses_child_done",
          sessionModel: "opencode-go/kimi-k3",
          tokens: 0,
          verify: {
            verdict: "verified",
            reasons: [],
            checks: [],
            attributed: [],
            unattributed: [],
            fingerprint: "fp",
            at: 3,
          },
        }),
      ], { updatedAt: 5 }),
    ]
    seed(harness.storage, "ses_root", runs, { activeID: "run_run" })
    harness.storage.resetCalls()

    const result = await output(tool, harness)
    const statusBodyReads = harness.storage.gets.filter((key) =>
      key.startsWith("orca/run/"),
    ).length

    // Direct ledger lookups are the ground truth for the compact projection.
    const direct = new Map<string, Run>()
    for (const run of runs) direct.set(run.id, (await harness.ledger.get(run.id))!)
    const byID = new Map(result.runs.map((run: any) => [run.id, run]))
    for (const [id, run] of direct) {
      const view = byID.get(id) as any
      expect(view).toBeDefined()
      expect(view.orders.length).toBe(run.orders.length)
      for (const order of run.orders) {
        const shown = view.orders.find((entry: any) => entry.id === order.id)
        expect(shown.goal).toBe(order.goal)
        expect(shown.childSessionID).toBe(order.childSessionID ?? null)
        expect(shown.tokens).toBe(order.tokens ?? null)
        expect(shown.model).toBe(order.sessionModel ?? null)
      }
    }

    expect(result.summary).toMatchObject({
      runsShown: 3,
      runsIndexed: 3,
      ordersTotal: 4,
      running: 1,
      queued: 1,
      needsYou: 1, // the decision order, counted once with its ledger decision
      ordersNeedingYou: 1,
      standaloneDecisions: 0,
      awaitingVerification: 0,
      recordedVerifications: 1, // historical, not a current verdict
      openDecisions: 1,
      failed: 0,
      partial: false,
      tokens: { known: 2, unknown: 2, total: 120 },
    })
    expect(result.runs[0].id).toBe("run_decision")
    expect(result.runs[0].openDecisions[0]).toMatchObject({
      source: "ledger",
      question: "Use the strict schema?",
    })
    expect(result.runs.find((run: any) => run.id === "run_run").active).toBe(true)
    expect(result.runs.find((run: any) => run.id === "run_done").orders[0]).toMatchObject({
      stage: "returned",
      verification: "recorded",
      need: null,
      tokens: 0,
    })

    // Proxies, labelled honestly: harness storage reads stand in for SDK child
    // lookups, and serialized bytes are a compactness proxy, not a host metric.
    expect(statusBodyReads).toBe(runs.length)
    expect(statusBodyReads).toBeLessThanOrEqual(STATUS_RUN_LIMIT)
    const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength
    expect(bytes).toBeLessThan(8_192)
    expect(JSON.stringify(result)).not.toContain("SECRET")
  })
})

describe("orca_status representative before/after comparison", () => {
  function comparisonRuns(root: string): Run[] {
    return [
      makeRun(root, "run_run", [
        makeOrder("W1", {
          goal: "implement parser",
          stage: "running",
          childSessionID: "ses_child_run",
          sessionModel: "opencode-go/deepseek-v4.1-flash",
          tokens: 120,
        }),
        makeOrder("W2", { goal: "write tests", stage: "queued" }),
      ], { updatedAt: 10 }),
      makeRun(root, "run_decision", [
        makeOrder("W1", {
          goal: "choose schema",
          stage: "needs-input",
          childSessionID: "ses_child_decision",
          report: {
            status: "needs-decision",
            summary: "SECRET",
            files: [],
            checks: [],
            followups: [],
            decision: { question: "Use the strict schema?", options: ["Yes", "No"], recommendation: "Yes" },
          },
        }),
      ], {
        updatedAt: 20,
        decisions: [
          {
            id: "d_1",
            question: "Use the strict schema?",
            options: ["Yes", "No"],
            recommendation: "Yes",
            status: "open",
            at: 2,
          },
        ],
      }),
      makeRun(root, "run_done", [
        makeOrder("W1", {
          goal: "finish docs",
          stage: "verified",
          childSessionID: "ses_child_done",
          sessionModel: "opencode-go/kimi-k3",
          tokens: 0,
          verify: {
            verdict: "verified",
            reasons: [],
            checks: [{ name: "test", passed: true, outputTail: "ok" }],
            attributed: ["docs/a.md"],
            unattributed: [],
            fingerprint: "fp",
            at: 3,
          },
        }),
      ], { updatedAt: 5 }),
      makeRun(root, "run_returned", [
        makeOrder("W1", { goal: "review output", stage: "returned" }),
      ], { updatedAt: 6 }),
    ]
  }

  function narrowBefore(runs: ReturnType<typeof toView>[]): unknown[] {
    return runs
      .map((run) => ({
        id: run.id,
        orders: [...run.orders]
          .sort((left, right) => left.id.localeCompare(right.id))
          .map((order) => ({
            id: order.id,
            goal: order.goal,
            stage: order.stage === "verified" ? "returned" : order.stage,
            childSessionID: order.childSessionID ?? null,
            model: order.model ?? null,
            tokens: order.tokens ?? null,
          })),
        decisions: run.decisions
          .filter((decision) => decision.status === "open")
          .map((decision) => ({
            id: decision.id,
            question: decision.question,
            options: decision.options,
            recommendation: decision.recommendation ?? null,
          })),
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  function narrowAfter(output: any): unknown[] {
    return output.runs
      .map((run: any) => ({
        id: run.id,
        orders: [...run.orders]
          .sort((left: any, right: any) => left.id.localeCompare(right.id))
          .map((order: any) => ({
            id: order.id,
            goal: order.goal,
            stage: order.stage,
            childSessionID: order.childSessionID,
            model: order.model,
            tokens: order.tokens,
          })),
        decisions: run.openDecisions
          .filter((decision: any) => decision.source === "ledger")
          .map((decision: any) => ({
            id: decision.id,
            question: decision.question,
            options: decision.options,
            recommendation: decision.recommendation,
          }))
          .sort((left: any, right: any) => left.id.localeCompare(right.id)),
      }))
      .sort((left: any, right: any) => left.id.localeCompare(right.id))
  }

  function calls(storage: MemoryStorage): { gets: number; writes: number; total: number } {
    return {
      gets: storage.gets.length,
      writes: storage.sets.length + storage.removes.length,
      total: storage.gets.length + storage.sets.length + storage.removes.length,
    }
  }

  test("compares the existing panel/state lookup with the Code Mode-facing projection", async () => {
    // Fixture tokens are synthetic, not provider usage. The "before" shape
    // models the current `orca.state` ledger path (`listForPanel` + `toView`);
    // it is not a live RPC or a provider-token measurement.
    const beforeStorage = new MemoryStorage()
    seed(beforeStorage, "ses_root", comparisonRuns("ses_root"), { activeID: "run_run" })
    const beforeLedger = new StorageLedger(beforeStorage)
    beforeStorage.resetCalls()
    const beforeViews = (await beforeLedger.listForPanel("ses_root")).map((run) =>
      toView(run, undefined),
    )
    const beforeCalls = calls(beforeStorage)
    const beforeBytes = new TextEncoder().encode(
      JSON.stringify({ runs: beforeViews }),
    ).byteLength

    const afterStorage = new MemoryStorage()
    seed(afterStorage, "ses_root", comparisonRuns("ses_root"), { activeID: "run_run" })
    const { harness, tool } = await setup(afterStorage)
    afterStorage.resetCalls()
    const after = await output(tool, harness)
    const afterCalls = calls(afterStorage)
    const afterBytes = new TextEncoder().encode(JSON.stringify(after)).byteLength

    // Equivalent answer for the fields the coordinator routes on. The existing
    // view reports `verified`; status intentionally presents that as returned
    // with recorded (historical) verification, so both narrow to the same
    // stage/child/model/token facts.
    expect(narrowAfter(after)).toEqual(narrowBefore(beforeViews))
    expect(after.summary).toMatchObject({
      running: 1,
      queued: 1,
      openDecisions: 1,
      ordersTotal: 5,
      needsYou: 1,
      awaitingVerification: 1,
      recordedVerifications: 1,
    })

    // Calls and bytes are measured harness proxies. The current panel path
    // rebuilds and writes derived metadata on a legacy root; status never does.
    // Fixture-specific measurements. Status saves one derived-index write
    // here, but its richer summary/bounds make the serialized result larger
    // than this small panel payload: not a universal "faster or smaller" claim.
    expect({ beforeCalls, afterCalls, beforeBytes, afterBytes }).toEqual({
      beforeCalls: { gets: 7, writes: 1, total: 8 },
      afterCalls: { gets: 7, writes: 0, total: 7 },
      beforeBytes: 1_551,
      // Grew with the honest `omitted` block, coordinator cost and total cost.
      afterBytes: 4_668,
    })
    expect(JSON.stringify(after)).not.toContain("SECRET")
  })
})

describe("orca_status usage breakdown and cost", () => {
  const model = "opencode-go/deepseek-v4.1-flash"
  const rates = new Map([
    [model, { input: 0.2, output: 1, cacheRead: 0.02, cacheWrite: 0.1 }],
  ])
  const usage = (input: number, output = 0, reasoning = 0) => ({
    input,
    output,
    reasoning,
    cacheRead: 0,
    cacheWrite: 0,
  })

  function runWithOrders(): Run {
    return makeRun("ses_root", "run_usage", [
      makeOrder("W_host", {
        cost: 0.42,
        usage: usage(1_000_000),
        tokens: 1_000_000,
        sessionModel: model,
      }),
      // The subscription provider reports cost 0 after spending tokens.
      makeOrder("W_est", {
        cost: 0,
        usage: usage(1_000_000, 500_000),
        tokens: 1_500_000,
        sessionModel: model,
      }),
      makeOrder("W_zero", {
        cost: 0,
        usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        tokens: 0,
        sessionModel: model,
      }),
      makeOrder("W_unknown", { stage: "running" }),
      makeOrder("W_legacy", { tokens: 42 }),
    ])
  }

  test("keeps host cost, estimates a zero, and leaves unknown as null", () => {
    const run = runWithOrders()
    const result = buildStatusOutput(
      "ses_root",
      { runs: [run], indexedRuns: 1, truncated: false, unreadable: 0 },
      false,
      rates,
    )
    const orders = new Map(result.runs[0]!.orders.map((order) => [order.id, order] as const))

    expect(orders.get("W_host")).toMatchObject({
      usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0.42,
      costSource: "host",
      tokens: 1_000_000,
    })
    expect(orders.get("W_est")).toMatchObject({
      usage: { input: 1_000_000, output: 500_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costSource: "estimated",
    })
    // 1M input at $0.20/M plus 0.5M output at $1.00/M.
    expect(orders.get("W_est")!.cost).toBeCloseTo(0.7, 10)
    // A real zero stays known, not unknown.
    expect(orders.get("W_zero")).toMatchObject({
      usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
      costSource: "host",
      tokens: 0,
    })
    expect(orders.get("W_unknown")).toMatchObject({
      usage: null,
      cost: null,
      costSource: null,
      tokens: null,
    })
    // Legacy total-only records still report the total but have no breakdown.
    expect(orders.get("W_legacy")).toMatchObject({
      usage: null,
      cost: null,
      costSource: null,
      tokens: 42,
    })

    const totals = {
      usage: {
        known: 3,
        unknown: 2,
        input: 2_000_000,
        output: 500_000,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      cost: { known: 3, unknown: 2, total: 1.12, estimated: 1 },
    }
    expect(result.runs[0]!.usage).toEqual(totals.usage)
    expect(result.runs[0]!.cost).toMatchObject({ known: 3, unknown: 2, estimated: 1 })
    expect(result.runs[0]!.cost.total).toBeCloseTo(1.12, 10)
    expect(result.summary.usage).toEqual(totals.usage)
    expect(result.summary.cost).toMatchObject({ known: 3, unknown: 2, estimated: 1 })
    expect(result.summary.cost.total).toBeCloseTo(1.12, 10)
    // Compatibility: the total-only aggregate is unchanged.
    expect(result.summary.tokens).toEqual({ known: 4, unknown: 1, total: 2_500_042 })
  })

  test("merges per-mission and legacy totals with known/unknown counts", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    missions.entries = [
      mission("mission_a", "ses_coord_a", { updatedAt: 30 }),
      mission("mission_b", "ses_coord_b", { updatedAt: 20 }),
    ]
    seed(storage, "ses_root", [
      makeRun("ses_root", "run_legacy", [
        makeOrder("L1", {
          cost: 0,
          usage: usage(1_000_000),
          sessionModel: model,
        }),
      ]),
    ])
    seed(storage, "ses_coord_a", [
      makeRun("ses_coord_a", "run_a", [
        makeOrder("A1", {
          cost: 0.5,
          usage: usage(10, 5),
          tokens: 15,
          sessionModel: model,
        }),
      ]),
    ])
    seed(storage, "ses_coord_b", [
      makeRun("ses_coord_b", "run_b", [makeOrder("B1")]),
    ])

    const { harness, tool } = await setup(storage, missions)
    let listCalls = 0
    ;(harness.ctx as any).model = {
      list: async () => {
        listCalls += 1
        return {
          data: [
            {
              providerID: "opencode-go",
              id: "deepseek-v4.1-flash",
              cost: [
                {
                  input: 0.2,
                  output: 1,
                  cache: { read: 0.02, write: 0.1 },
                },
              ],
            },
          ],
        }
      },
    }

    const result = await output(tool, harness)
    expect(listCalls).toBe(1)

    expect(result.missions[0].cost).toEqual({
      known: 1,
      unknown: 0,
      total: 0.5,
      estimated: 0,
      listPrice: 0,
    })
    expect(result.missions[0].usage).toMatchObject({
      known: 1,
      unknown: 0,
      input: 10,
      output: 5,
    })
    expect(result.missions[1].cost).toEqual({
      known: 0,
      unknown: 1,
      total: 0,
      estimated: 0,
      listPrice: 0,
    })
    expect(result.missions[1].usage).toMatchObject({ known: 0, unknown: 1 })

    expect(result.summary.usage).toEqual({
      known: 2,
      unknown: 1,
      input: 1_000_010,
      output: 5,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })
    expect(result.summary.cost).toMatchObject({
      known: 2,
      unknown: 1,
      estimated: 1,
    })
    expect(result.summary.cost.total).toBeCloseTo(0.7, 10)
  })
})

describe("orca_status output schema", () => {
  function assertSchema(schema: any, value: any, path = "$"): void {
    if (value === undefined) throw new Error(`${path} must not be undefined`)
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    if (!types.includes(actual)) {
      throw new Error(`${path} must be ${types.join(" or ")}, got ${actual}`)
    }
    if (schema.enum && !schema.enum.includes(value)) {
      throw new Error(`${path} is not one of ${schema.enum.join(", ")}`)
    }
    if (value === null) return
    if (actual === "object") {
      const record = value as Record<string, unknown>
      for (const key of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          throw new Error(`${path}.${key} is required`)
        }
      }
      const properties = schema.properties ?? {}
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          if (schema.additionalProperties === false) {
            throw new Error(`${path}.${key} is an unexpected field`)
          }
          continue
        }
        assertSchema(properties[key], record[key], `${path}.${key}`)
      }
      return
    }
    if (actual === "array") {
      value.forEach((entry: unknown, index: number) =>
        assertSchema(schema.items, entry, `${path}[${index}]`),
      )
    }
  }

  test("accepts an output with breakdown, cost and null unknowns", async () => {
    const { harness, tool } = await setup()
    const run = makeRun("ses_root", "run_schema", [
      makeOrder("W1", {
        cost: 0.42,
        usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
        tokens: 15,
        sessionModel: "provider/model",
      }),
      makeOrder("W2"),
    ])
    seed(harness.storage, "ses_root", [run], { activeID: run.id })

    const result = await output(tool, harness)
    expect(() => assertSchema(tool.output, result)).not.toThrow()
    const unknown = result.runs[0].orders.find((order: any) => order.id === "W2")
    expect(unknown).toMatchObject({ usage: null, cost: null, costSource: null })
    expect(() => assertSchema(tool.output, { ...result, unexpected: true })).toThrow(
      "unexpected field",
    )
  })

  test("accepts the omitted block and nullable counts for an unread active mission", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    for (let index = 0; index < 4; index += 1) {
      const coordinator = `ses_coord_schema_${index}`
      seed(
        storage,
        coordinator,
        Array.from({ length: 20 }, (_, runIndex) => {
          const id = `run_schema_${index}_${runIndex}`
          return makeRun(coordinator, id, [
            makeOrder(`${id}_W1`, {
              stage: "verified",
              verify: {
                verdict: "verified",
                reasons: [],
                checks: [],
                attributed: [],
                unattributed: [],
                at: 1,
              },
            }),
          ], { updatedAt: 100 - runIndex })
        }),
      )
      missions.entries.push(
        mission(`mission_schema_${index}`, coordinator, {
          state: "running",
          updatedAt: 100 - index,
        }),
      )
    }

    const { harness, tool } = await setup(storage, missions)
    const result = await output(tool, harness)

    expect(() => assertSchema(tool.output, result)).not.toThrow()
    expect(result.omitted.reason).toBe("budget")
    expect(result.omitted).toMatchObject({
      missions: 1,
      activeMissions: 1,
      runs: 0,
      runsUnknownRoots: 2,
      legacyRuns: null,
      activeIncomplete: true,
    })
    const unread = result.missions.find((view: any) => view.runsIndexed === null)
    expect(unread).toMatchObject({
      runs: [],
      runsIndexed: null,
      runsOmitted: null,
      runsTruncated: true,
      partial: true,
    })
  })

  test("accepts coordinator cost, list-price orders and total cost", async () => {
    const storage = new MemoryStorage()
    const missions = new FakeMissions()
    const coordinator = "ses_coord_cost_schema"
    missions.entries = [mission("mission_cost_schema", coordinator, { state: "running" })]
    seed(storage, coordinator, [
      makeRun(coordinator, "run_cost_schema", [
        makeOrder("W_list", {
          cost: 0,
          usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          tokens: 1_000_000,
          sessionModel: "claude-agent/fable#medium",
        }),
        makeOrder("W_unknown", {
          cost: 0,
          usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          tokens: 1_000_000,
          sessionModel: "unknown/model",
        }),
      ]),
    ])

    const { harness, tool } = await setup(storage, missions)
    ;(harness.ctx as any).model = {
      list: async () => ({
        data: [
          { providerID: "claude-agent", id: "fable", cost: [] },
          {
            providerID: "bedrock",
            id: "anthropic.fable",
            cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
          },
          { providerID: "unknown", id: "model", cost: [] },
        ],
      }),
    }
    const getSession = (harness.ctx as any).session.get
    ;(harness.ctx as any).session.get = async (input: any, options?: unknown) => {
      if (input?.sessionID === coordinator) {
        return {
          model: { providerID: "claude-agent", id: "fable", variant: "medium" },
          cost: 0,
          tokens: {
            input: 1_000_000,
            output: 500_000,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        }
      }
      return getSession(input, options)
    }

    const result = await output(tool, harness)
    expect(() => assertSchema(tool.output, result)).not.toThrow()
    expect(result.missions[0].coordinator).toMatchObject({
      model: "claude-agent/fable#medium",
      costSource: "estimated",
      costBasis: "list-price",
      costReason: null,
    })
    expect(result.missions[0].coordinator.cost).toBeCloseTo(10.5, 10)
    expect(result.missions[0].totalCost).toMatchObject({
      includesCoordinator: true,
      listPrice: true,
      partial: true,
    })
    expect(result.missions[0].runs[0].orders.find((order: any) => order.id === "W_list")).toMatchObject({
      costBasis: "list-price",
      costReason: null,
    })
  })

  test("keeps the per-turn description short and mentions cost", async () => {
    const { tool } = await setup()
    expect(tool.description.length).toBeLessThanOrEqual(376)
    expect(tool.description).toContain("cost")
  })
})

describe("orca_status errors", () => {
  test("propagates a storage failure without writing", async () => {
    const { harness, tool } = await setup()
    harness.storage.failPrefix = "orca/index/"
    harness.storage.resetCalls()

    await expect(tool.execute({}, execution())).rejects.toThrow("storage down")
    expect(harness.storage.sets).toEqual([])
    expect(harness.storage.removes).toEqual([])
  })
})
