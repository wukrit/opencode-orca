/**
 * Collapsed-mission summary facts persistence: facts written at final time,
 * counts folded in on run creation, legacy backfill on the first detail read,
 * malformed data ignored, and a bounded/abortable startup pass.
 */
import { describe, expect, test } from "bun:test"
import { MissionStore } from "../src/orca/mission.ts"
import type { MissionRecord } from "../src/orca/mission.ts"
import { sendFinal } from "../src/orca/mission/delivery.ts"
import {
  backfillMissionSummaryFacts,
  SUMMARY_FACTS_BACKFILL_LIMIT,
} from "../src/orca/mission/summary-facts.ts"
import type { StatusLedgerSnapshot } from "../src/orca/ledger.ts"
import type { ModelRates } from "../src/orca/pricing.ts"
import {
  clearMissionTotalCache,
  readMissionDetail,
  readMissionList,
} from "../src/orca/timeline.ts"
import type { Order, Run } from "../src/orca/types.ts"

const MAIN = "ses_summary_main"
const COORD = "ses_summary_coord"
const PROCESS_KEY = "orca/mission/process"
const RATES: ReadonlyMap<string, ModelRates> = new Map([
  ["openai/gpt-4o", { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 }],
])

/** Storage over one values map; a test can hand the same map to a new store. */
function memoryStorage(values = new Map<string, unknown>()) {
  return {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      values.set(key, structuredClone(value))
    },
    async remove(key: string) {
      values.delete(key)
    },
    async scan(input: { prefix?: string; after?: string; limit?: number }) {
      const prefix = input.prefix ?? ""
      const entries = [...values.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }))
      return { entries: entries.slice(0, input.limit ?? entries.length) }
    },
  }
}

/** Mark the next store as a new process generation (a real restart). */
function restart(storage: ReturnType<typeof memoryStorage>): void {
  storage.values.set(PROCESS_KEY, `proc_${Date.now()}_${Math.random()}`)
}

function order(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: "do work",
    files: ["src/a.ts"],
    acceptance: [],
    agent: "orca-general",
    prompt: "secret",
    stage: "verified",
    createdAt: 100,
    usage: { input: 1000, output: 200, reasoning: 50, cacheRead: 0, cacheWrite: 0 },
    sessionModel: "openai/gpt-4o",
    ...overrides,
  }
}

function run(id: string, orders: Order[], overrides: Partial<Run> = {}): Run {
  return {
    id,
    rootSessionID: COORD,
    createdAt: 1000,
    updatedAt: 2000,
    revision: 1,
    orders,
    decisions: [],
    notified: {},
    verdict: "verified",
    verifiedAt: 2000,
    ...overrides,
  }
}

function throwingLedger(): {
  listForStatus(root: string, limit?: number): Promise<StatusLedgerSnapshot>
  calls: number
} {
  const ledger = {
    calls: 0,
    async listForStatus(): Promise<StatusLedgerSnapshot> {
      ledger.calls += 1
      throw new Error("the list path must not read the ledger")
    },
  }
  return ledger
}

function snapshot(runs: Run[]): StatusLedgerSnapshot {
  return { runs, indexedRuns: runs.length, truncated: false, unreadable: 0 }
}

function ctxWithSession() {
  return {
    session: {
      prompt: async () => ({ id: "inbox" }),
      get: async () => ({
        model: "openai/gpt-4o",
        tokens: { input: 5000, output: 1000, reasoning: 100, cacheRead: 0, cacheWrite: 0 },
        cost: 0.5,
      }),
    },
  } as any
}

async function finishedMission(store: MissionStore): Promise<string> {
  const mission = await store.create({
    mainSessionID: MAIN,
    coordinatorSessionID: COORD,
    goal: "ship the thing",
  })
  await store.escalateFinal(mission.id, { outcome: "verified", summary: "done" })
  return mission.id
}

describe("summary facts at final time", () => {
  test("the record carries counts, verdicts, usage and cost with labels", async () => {
    const storage = memoryStorage()
    const store = new MissionStore(storage)
    const id = await finishedMission(store)
    const runs = [
      run("run_a", [order("W1", { cost: 0.25 }), order("W2", { cost: 0.25 })]),
      run("run_b", [order("R1", { files: [], cost: 0.25 })], {
        fanout: true,
        verdict: "reviewed",
        createdAt: 2000,
      }),
    ]
    const ledger = { list: async (root: string) => (root === COORD ? runs : []) }

    expect(await sendFinal(ctxWithSession(), store, id, undefined, ledger)).toBe(true)

    const mission = await store.get(id)
    const facts = mission?.summaryFacts
    expect(facts).toBeDefined()
    expect(facts?.workerCount).toBe(3)
    expect(facts?.runCount).toBe(2)
    expect(facts?.reviewed).toBe(true)
    expect(facts?.verdicts).toEqual({
      verified: 1,
      reviewed: 1,
      unverified: 0,
      failed: 0,
    })
    expect(facts?.usage?.workers).toBe(3)
    expect(facts?.usage?.knownBreakdowns).toBe(3)
    expect(facts?.usage?.cost).toBeCloseTo(0.75, 10)
    expect(facts?.coordinator?.cost).toBeCloseTo(0.5, 10)
    expect(facts?.coordinator?.costSource).toBe("host")
    expect(facts?.total?.cost).toBeCloseTo(1.25, 10)
    expect(facts?.total?.includesCoordinator).toBe(true)
    expect(facts?.total?.partial).toBe(false)
    expect(facts?.total?.estimated).toBe(false)
    expect(facts?.total?.listPrice).toBe(false)
  })

  test("a restarted process lists the facts with zero ledger reads", async () => {
    const storage = memoryStorage()
    const store = new MissionStore(storage)
    const id = await finishedMission(store)
    const runs = [
      run("run_a", [order("W1", { cost: 0.25 }), order("W2", { cost: 0.25 })]),
      run("run_b", [order("R1", { files: [], cost: 0.25 })], {
        fanout: true,
        verdict: "reviewed",
        createdAt: 2000,
      }),
    ]
    await sendFinal(ctxWithSession(), store, id, undefined, {
      list: async () => runs,
    })

    restart(storage)
    clearMissionTotalCache()
    const fresh = new MissionStore(storage)
    const ledger = throwingLedger()
    const list = await readMissionList({ missions: fresh, ledger }, MAIN)
    expect(ledger.calls).toBe(0)

    const row = list.missions.find((mission) => mission.id === id)
    expect(row).toBeDefined()
    expect(row?.workerCount).toBe(3)
    expect(row?.runCount).toBe(2)
    expect(row?.reviewed).toBe(true)
    expect(row?.verdicts?.verified).toBe(1)
    expect(row?.verdicts?.reviewed).toBe(1)
    expect(row?.usage?.input).toBe(3000)
    expect(row?.total?.cost).toBeCloseTo(1.25, 10)
    expect(row?.total?.includesCoordinator).toBe(true)
  })
})

describe("counts on run creation", () => {
  test("a new run is folded in once and never twice", async () => {
    const store = new MissionStore(memoryStorage())
    const id = await finishedMission(store)
    await store.recordSummaryFacts(id, { at: 1, workerCount: 0, runCount: 0 })

    const first = run("run_new", [order("W1"), order("W2")], {
      createdAt: 5000,
      revision: 0,
    })
    expect(await store.noteRunForSummary(id, first)).toBe(true)
    expect(await store.noteRunForSummary(id, first)).toBe(false)

    const second = run("run_later", [order("W3")], { createdAt: 6000, revision: 0 })
    expect(await store.noteRunForSummary(id, second)).toBe(true)

    // Older than the watermark and never counted: not folded in.
    const older = run("run_old", [order("W4")], { createdAt: 4000, revision: 0 })
    expect(await store.noteRunForSummary(id, older)).toBe(false)

    // A foreign root is ignored.
    const foreign = run("run_foreign", [order("W5")], {
      createdAt: 7000,
      rootSessionID: "ses_other",
      revision: 0,
    })
    expect(await store.noteRunForSummary(id, foreign)).toBe(false)

    const facts = (await store.get(id))?.summaryFacts
    expect(facts?.runCount).toBe(2)
    expect(facts?.workerCount).toBe(3)
  })

  test("unknown counts stay unknown on run creation", async () => {
    const store = new MissionStore(memoryStorage())
    const id = await finishedMission(store)
    expect(await store.noteRunForSummary(id, run("run_new", [order("W1")], { revision: 0 }))).toBe(
      false,
    )
    expect((await store.get(id))?.summaryFacts).toBeUndefined()
  })
})

describe("legacy backfill on the first detail read", () => {
  test("unknown before detail, persisted and visible after a restart", async () => {
    const storage = memoryStorage()
    const store = new MissionStore(storage)
    const id = await finishedMission(store)
    const runs = [
      run("run_a", [
        order("W1", {
          cost: 0.25,
          usage: { input: 1000, output: 200, reasoning: 50, cacheRead: 0, cacheWrite: 0 },
        }),
      ]),
    ]

    clearMissionTotalCache()
    const before = await readMissionList({ missions: store, ledger: throwingLedger() }, MAIN)
    expect(before.missions[0]?.workerCount).toBeUndefined()
    expect(before.missions[0]?.total).toBeUndefined()

    const detail = await readMissionDetail(
      {
        missions: store,
        ledger: { async listForStatus() { return snapshot(runs) } },
        rates: RATES,
        readCoordinatorUsage: async () => ({
          model: "openai/gpt-4o",
          usage: { input: 5000, output: 1000, reasoning: 100, cacheRead: 0, cacheWrite: 0 },
        }),
      },
      MAIN,
      id,
    )
    expect(detail.mission?.id).toBe(id)
    expect((await store.get(id))?.summaryFacts?.workerCount).toBe(1)

    restart(storage)
    clearMissionTotalCache()
    const fresh = new MissionStore(storage)
    const ledger = throwingLedger()
    const after = await readMissionList({ missions: fresh, ledger }, MAIN)
    expect(ledger.calls).toBe(0)
    const row = after.missions[0]
    expect(row?.workerCount).toBe(1)
    expect(row?.runCount).toBe(1)
    expect(row?.verdicts?.verified).toBe(1)
    expect(row?.total?.cost).toBeGreaterThan(0)
    expect(row?.total?.includesCoordinator).toBe(true)
    expect(row?.total?.partial).toBe(false)
  })
})

describe("malformed persisted facts", () => {
  test("invalid fields are ignored, never trusted or zero-filled", async () => {
    const storage = memoryStorage()
    const store = new MissionStore(storage)
    const mission = await store.create({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      goal: "legacy",
    })
    const raw = storage.values.get(`orca/mission/rec/${mission.id}`) as MissionRecord
    storage.values.set(`orca/mission/rec/${mission.id}`, {
      ...raw,
      summaryFacts: {
        at: 99,
        workerCount: "many",
        runCount: 2,
        reviewed: "yes",
        verdicts: { verified: 1 },
        total: { cost: "lots", includesCoordinator: true, estimated: false, listPrice: false, partial: false },
      },
    })

    restart(storage)
    clearMissionTotalCache()
    const fresh = new MissionStore(storage)
    const ledger = throwingLedger()
    const list = await readMissionList({ missions: fresh, ledger }, MAIN)
    expect(ledger.calls).toBe(0)
    const row = list.missions.find((entry) => entry.id === mission.id)
    expect(row?.runCount).toBe(2)
    expect(row?.workerCount).toBeUndefined()
    expect(row?.reviewed).toBeUndefined()
    expect(row?.verdicts).toBeUndefined()
    expect(row?.total).toBeUndefined()
  })
})

describe("startup backfill bounds", () => {
  function record(id: string, updatedAt: number, overrides: Partial<MissionRecord> = {}): MissionRecord {
    return {
      id,
      mainSessionID: MAIN,
      coordinatorSessionID: `ses_coord_${id}`,
      goal: id,
      state: "done",
      decisions: [],
      notices: {},
      final: { outcome: "verified", summary: "done", delivery: "delivered", at: updatedAt },
      createdAt: 1,
      updatedAt,
      revision: 1,
      ...overrides,
    }
  }

  test("newest first, only finished missions without facts, at most the limit", async () => {
    const all = [
      record("mis_a", 100),
      record("mis_b", 500),
      record("mis_c", 300),
      record("mis_d", 400),
      record("mis_e", 200),
      record("mis_running", 900, { state: "running", final: undefined }),
      record("mis_has_facts", 800, { summaryFacts: { at: 1, workerCount: 1 } }),
    ]
    const seen: string[] = []
    const completed = await backfillMissionSummaryFacts({
      listAll: async () => all,
      readDetail: async (mission) => {
        seen.push(mission.id)
      },
    })
    expect(completed).toBe(SUMMARY_FACTS_BACKFILL_LIMIT)
    expect(seen).toEqual(["mis_b", "mis_d", "mis_c"])
  })

  test("stops when aborted", async () => {
    const controller = new AbortController()
    const seen: string[] = []
    const completed = await backfillMissionSummaryFacts(
      {
        listAll: async () => [record("mis_a", 300), record("mis_b", 200), record("mis_c", 100)],
        readDetail: async (mission) => {
          seen.push(mission.id)
          controller.abort()
        },
      },
      controller.signal,
    )
    expect(completed).toBe(1)
    expect(seen).toEqual(["mis_a"])
  })

  test("an already-aborted signal reads nothing", async () => {
    const controller = new AbortController()
    controller.abort()
    let listed = 0
    const completed = await backfillMissionSummaryFacts(
      {
        listAll: async () => {
          listed += 1
          return [record("mis_a", 1)]
        },
        readDetail: async () => {},
      },
      controller.signal,
    )
    expect(completed).toBe(0)
    expect(listed).toBe(0)
  })
})
