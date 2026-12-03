import { describe, expect, test } from "bun:test"
import type { MissionLookup, MissionRef } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import { STATUS_RUN_LIMIT, StorageLedger } from "../src/orca/ledger.ts"
import { MissionStore } from "../src/orca/mission.ts"
import {
  STATUS_CODEMODE_PATH,
  STATUS_EFFECTIVE_NAME,
  STATUS_MAX_GOAL_CHARS,
  STATUS_MAX_OPEN_DECISIONS,
  STATUS_MAX_ORDERS_PER_RUN,
  STATUS_MAX_QUESTION_CHARS,
  STATUS_MISSION_LIMIT,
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

async function setup(
  storage = new MemoryStorage(),
  missions?: MissionLookup,
): Promise<{ harness: ToolHarness; tool: RegisteredTool }> {
  const harness = makeHarness(storage)
  await registerStatus(harness.ctx, harness.ledger, [], missions)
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
    expect(bodyReads).toBeLessThanOrEqual(STATUS_RUN_LIMIT)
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
      afterBytes: 3_896,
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

  test("keeps the per-turn description short and mentions cost", async () => {
    const { tool } = await setup()
    expect(tool.description.length).toBeLessThanOrEqual(430)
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
