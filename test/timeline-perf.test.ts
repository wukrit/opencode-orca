/**
 * Refresh-cost budgets for the mission list/detail split.
 *
 * The fixture mirrors a realistic panel: 20 missions for one main session, 70
 * runs and ~150 orders with usage, a few decisions, one worktree mission and
 * one running mission with four parallel workers. Assertions are byte and call
 * counts only; no wall-clock assertion can flake a slow CI machine.
 */
import { describe, expect, test } from "bun:test"
import type { MissionRecord, MissionRef } from "../src/orca/mission.ts"
import type { StatusLedgerSnapshot } from "../src/orca/ledger.ts"
import type { ModelRates } from "../src/orca/pricing.ts"
import type { TimelineMissionStore } from "../src/orca/timeline.ts"
import {
  clearMissionTotalCache,
  readMissionDetail,
  readMissionList,
  readMissionsTimeline,
  TIMELINE_MISSION_LIMIT,
} from "../src/orca/timeline.ts"
import type { Order, Run } from "../src/orca/types.ts"

const MAIN = "ses_main_perf"
const RATES: ReadonlyMap<string, ModelRates> = new Map([
  ["openai/gpt-4o", { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 }],
  ["anthropic/claude-fable", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
])

/**
 * Measured on the fixture: old full `missions` is ~32 KB / 20 runs / 41 orders
 * after the shared run budget; `missionList` is ~4.8 KB, and ~5.0 KB after a
 * detail read has cached one mission's total and worker count. The budget keeps
 * headroom and demands at least a 3x reduction, not a brittle exact size.
 */
const LIST_PAYLOAD_BUDGET_BYTES = 12 * 1024
const LIST_TO_FULL_MAX_RATIO = 1 / 3

let orderSequence = 0

function order(): Order {
  orderSequence += 1
  return {
    id: `W_perf_${orderSequence}`,
    goal: `implement part ${orderSequence} of the plan with enough words to look realistic`,
    files: orderSequence % 3 === 0 ? [] : [`src/module_${orderSequence % 7}.ts`],
    acceptance: [],
    agent: orderSequence % 4 === 0 ? "orca-reviewer" : "orca-general",
    prompt: "SECRET PROMPT: must never cross the read model",
    stage: "verified",
    createdAt: 1_000 + orderSequence,
    startedAt: 1_010 + orderSequence,
    returnedAt: 1_800 + orderSequence,
    usage: {
      input: 1200 + (orderSequence % 5) * 300,
      output: 400 + (orderSequence % 3) * 100,
      reasoning: 50,
      cacheRead: 2000,
      cacheWrite: 100,
    },
    sessionModel: orderSequence % 2 === 0 ? "openai/gpt-4o" : "anthropic/claude-fable",
    verify: {
      verdict: orderSequence % 3 === 0 ? "reviewed" : "verified",
      reasons: [],
      checks: [],
      attributed: [`src/module_${orderSequence % 7}.ts`],
      unattributed: [],
      at: 2_000 + orderSequence,
    },
  }
}

function run(missionIndex: number, runIndex: number, orderCount: number, live: boolean): Run {
  const createdAt = 1_000_000 + missionIndex * 10_000 + runIndex * 1_000
  const orders = Array.from({ length: orderCount }, () => order())
  return {
    id: `run_${missionIndex}_${runIndex}`,
    rootSessionID: `ses_coord_${missionIndex}`,
    createdAt,
    updatedAt: createdAt + 5_000,
    revision: runIndex + 1,
    orders: live
      ? orders.map((entry) => ({ ...entry, stage: "running" as const, returnedAt: undefined }))
      : orders,
    decisions: [],
    notified: {},
    ...(live ? {} : { verifiedAt: createdAt + 4_000, verdict: "verified" as const }),
  }
}

interface Fixture {
  records: MissionRecord[]
  refs: MissionRef[]
  store: TimelineMissionStore & { gets: number }
  ledger: { listForStatus(rootSessionID: string, limit?: number): Promise<StatusLedgerSnapshot> }
  counters: {
    listMainIndex: number
    listByMain: number
    ledger: number
    model: number
    coordinator: number
    worktree: number
  }
  deps: () => Parameters<typeof readMissionList>[0]
}

function builtFixture(): Fixture {
  orderSequence = 0
  const records: MissionRecord[] = []
  const runsByCoordinator = new Map<string, Run[]>()

  // 19 settled missions share 66 runs; the 20th is running with 4 workers.
  const settled = 19
  const base = Math.floor(66 / settled)
  const remainder = 66 % settled
  const runCounts = Array.from(
    { length: settled },
    (_, index) => base + (index < remainder ? 1 : 0),
  )
  runCounts.push(4)

  for (let index = 0; index < 20; index += 1) {
    const running = index === 19
    const coordinator = `ses_coord_${index}`
    const state: MissionRecord["state"] = running
      ? "running"
      : index === 5 || index === 7
        ? "needs-decision"
        : index === 9
          ? "stalled"
          : index % 7 === 3
            ? "failed"
            : "done"
    const createdAt = 1_000_000 + index * 10_000
    const runs = Array.from({ length: runCounts[index]! }, (_, runIndex) =>
      run(index, runIndex, running ? 3 : 2, running),
    )
    runsByCoordinator.set(coordinator, runs)
    records.push({
      id: `mis_${String(index).padStart(3, "0")}`,
      mainSessionID: MAIN,
      coordinatorSessionID: coordinator,
      goal: `Mission ${index}: ship a realistic slice of the desktop panel work with verification`,
      state,
      decisions:
        index === 5
          ? [
              {
                id: "dec_open_1",
                question: "Which rollout path should the mission take?",
                options: ["fast", "safe"],
                status: "open",
                delivery: "delivered",
                at: createdAt + 2_000,
              },
              {
                id: "dec_open_2",
                question: "Ask the human before merging?",
                options: ["yes", "no"],
                status: "open",
                delivery: "delivered",
                at: createdAt + 2_500,
              },
            ]
          : [],
      notices:
        state === "stalled" ? { stalled: { at: createdAt + 6_000, delivery: "delivered" } } : {},
      createdAt,
      updatedAt: createdAt + 8_000,
      revision: index + 1,
      ...(index === 7
        ? {
            isolation: "worktree" as const,
            worktree: {
              directory: "/var/tmp/orca-run-panel/wt-7",
              branch: "orca/mis-7",
              baseHead: "a".repeat(40),
              baseBranch: "master",
            },
          }
        : { isolation: "shared" as const }),
      ...(state === "done" || state === "failed"
        ? {
            final: {
              outcome: state === "done" ? ("verified" as const) : ("failed" as const),
              summary: "SECRET final summary that never crosses the read model",
              delivery: "delivered" as const,
              at: createdAt + 7_000,
            },
          }
        : {}),
    })
  }

  const refs: MissionRef[] = records.map((record) => ({
    id: record.id,
    mainSessionID: record.mainSessionID,
    coordinatorSessionID: record.coordinatorSessionID,
    state: record.state,
    goal: record.goal,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision,
    ...(record.decisions.some((decision) => decision.status === "open")
      ? { openDecisionCount: record.decisions.filter((d) => d.status === "open").length }
      : {}),
    ...(record.final
      ? {
          final: {
            outcome: record.final.outcome,
            summary: record.final.summary,
            at: record.final.at,
          },
        }
      : {}),
    ...(record.isolation !== undefined ? { isolation: record.isolation } : {}),
    ...(record.worktree !== undefined ? { worktree: record.worktree } : {}),
  }))
  const byID = new Map(records.map((record) => [record.id, record]))

  const counters = {
    listMainIndex: 0,
    listByMain: 0,
    ledger: 0,
    model: 0,
    coordinator: 0,
    worktree: 0,
  }
  const store = {
    gets: 0,
    async listMainIndex() {
      counters.listMainIndex += 1
      return {
        ids: records.map((record) => record.id),
        refs: [...refs],
      }
    },
    async listByMain() {
      counters.listByMain += 1
      return [...refs]
    },
    async get(id: string) {
      store.gets += 1
      return byID.get(id)
    },
  }
  const ledger = {
    async listForStatus(rootSessionID: string, limit?: number): Promise<StatusLedgerSnapshot> {
      counters.ledger += 1
      const all = runsByCoordinator.get(rootSessionID) ?? []
      const cap = limit ?? all.length
      return {
        runs: all.slice(0, cap),
        indexedRuns: all.length,
        truncated: all.length > cap,
        unreadable: 0,
      }
    },
  }
  const deps = () => ({
    missions: store,
    ledger,
    rates: RATES,
    readModel: async () => {
      counters.model += 1
      return "openai/gpt-4o"
    },
    readCoordinatorUsage: async () => {
      counters.coordinator += 1
      return {
        model: "openai/gpt-4o",
        usage: { input: 5000, output: 1000, reasoning: 100, cacheRead: 0, cacheWrite: 0 },
      }
    },
    readWorktreeState: async () => {
      counters.worktree += 1
      return { commitsAhead: 3, uncommitted: false }
    },
  })

  return { records, refs, store, ledger, counters, deps }
}

function resetCounters(fixture: Fixture): void {
  fixture.store.gets = 0
  for (const key of Object.keys(fixture.counters) as Array<keyof Fixture["counters"]>) {
    fixture.counters[key] = 0
  }
}

describe("mission list refresh budgets", () => {
  test("list payload is a small fraction of the old full missions payload", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    const full = await readMissionsTimeline(fixture.deps(), MAIN)
    const oldBytes = JSON.stringify(full).length

    const list = await readMissionList(fixture.deps(), MAIN)
    const listBytes = JSON.stringify(list).length

    expect(list.missions).toHaveLength(20)
    expect(listBytes).toBeLessThanOrEqual(LIST_PAYLOAD_BUDGET_BYTES)
    expect(listBytes).toBeLessThanOrEqual(Math.floor(oldBytes * LIST_TO_FULL_MAX_RATIO))
    // A summary carries no run/order/usage projections.
    const finished = list.missions.find((mission) => mission.id === "mis_000")!
    expect(Object.keys(finished).sort()).toEqual(
      ["createdAt", "final", "goal", "id", "isolation", "revision", "state", "updatedAt"].sort(),
    )
    expect(JSON.stringify(list)).not.toContain("orders")
    expect(JSON.stringify(list)).not.toContain("coordinatorSessionID")
  })

  test("detail-derived summary facts stay inside the list payload budget", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    await readMissionDetail(fixture.deps(), MAIN, "mis_000")
    const list = await readMissionList(fixture.deps(), MAIN)
    const listBytes = JSON.stringify(list).length
    expect(listBytes).toBeLessThanOrEqual(LIST_PAYLOAD_BUDGET_BYTES)
    const enriched = list.missions.find((mission) => mission.id === "mis_000")!
    expect(enriched.workerCount).toBeGreaterThan(0)
    expect(enriched.total).toBeDefined()
  })

  test("one list refresh reads the index only: no bodies, ledger, usage, models or git", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    resetCounters(fixture)
    await readMissionList(fixture.deps(), MAIN)
    expect(fixture.counters).toEqual({
      listMainIndex: 1,
      listByMain: 0,
      ledger: 0,
      model: 0,
      coordinator: 0,
      worktree: 0,
    })
    expect(fixture.store.gets).toBe(0)
  })

  test("persisted facts are listed with no ledger body read", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    const factsRefs = fixture.refs.map((entry) => ({
      ...entry,
      summaryFacts: {
        at: 123,
        workerCount: 4,
        runCount: 2,
        reviewed: true,
        verdicts: { verified: 1, reviewed: 1, unverified: 0, failed: 0 },
        usage: {
          workers: 4,
          knownBreakdowns: 4,
          unknownBreakdowns: 0,
          input: 100,
          output: 20,
          reasoning: 5,
          cacheRead: 0,
          cacheWrite: 0,
          costKnown: 0,
          costUnknown: 0,
          costEstimated: false,
          costListPrice: false,
          costSavedCatalog: false,
        },
        total: {
          cost: 1.5,
          includesCoordinator: true,
          estimated: false,
          listPrice: false,
          partial: false,
        },
      },
    }))
    let ledgerReads = 0
    let bodyReads = 0
    const store = {
      async listMainIndex() {
        return { ids: factsRefs.map((entry) => entry.id), refs: [...factsRefs] }
      },
      async listByMain() {
        return []
      },
      async get() {
        bodyReads += 1
        throw new Error("persisted facts must not need a body read")
      },
    }
    const ledger = {
      async listForStatus(): Promise<StatusLedgerSnapshot> {
        ledgerReads += 1
        throw new Error("the list path must not read the ledger")
      },
    }
    const list = await readMissionList({ missions: store, ledger }, MAIN)
    expect(ledgerReads).toBe(0)
    expect(bodyReads).toBe(0)
    const enriched = list.missions.find((mission) => mission.id === "mis_000")
    expect(enriched?.workerCount).toBe(4)
    expect(enriched?.runCount).toBe(2)
    expect(enriched?.reviewed).toBe(true)
    expect(enriched?.total?.cost).toBe(1.5)
  })

  test("a cold index opens at most TIMELINE_MISSION_LIMIT bodies and nothing else", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    const indexOnly = {
      async listMainIndex() {
        return {
          ids: [
            ...Array.from({ length: 5 }, (_, index) => `mis_extra_${index}`),
            ...fixture.records.map((record) => record.id),
          ],
          refs: [],
        }
      },
      async listByMain() {
        return []
      },
      async get(id: string) {
        fixture.store.gets += 1
        return fixture.records.find((record) => record.id === id)
      },
    }
    resetCounters(fixture)
    const output = await readMissionList(
      { missions: indexOnly, ledger: fixture.ledger },
      MAIN,
    )
    expect(fixture.store.gets).toBe(TIMELINE_MISSION_LIMIT)
    expect(output.missions).toHaveLength(TIMELINE_MISSION_LIMIT)
    expect(output.missionsTruncated).toBe(true)
    expect(fixture.counters.ledger).toBe(0)
    expect(fixture.counters.model).toBe(0)
    expect(fixture.counters.coordinator).toBe(0)
    expect(fixture.counters.worktree).toBe(0)
  })
})

describe("mission detail refresh budgets", () => {
  test("a detail read spends exactly one mission's reads", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    resetCounters(fixture)
    const detail = await readMissionDetail(fixture.deps(), MAIN, "mis_007")
    expect(fixture.store.gets).toBe(1)
    expect(fixture.counters).toEqual({
      listMainIndex: 0,
      listByMain: 0,
      ledger: 1,
      model: 2,
      coordinator: 1,
      worktree: 1,
    })
    expect(detail.mission?.id).toBe("mis_007")
    expect(detail.mission?.runs.length).toBeGreaterThan(0)
  })

  test("a non-worktree detail makes no git read", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    resetCounters(fixture)
    const detail = await readMissionDetail(fixture.deps(), MAIN, "mis_003")
    expect(fixture.store.gets).toBe(1)
    expect(fixture.counters.ledger).toBe(1)
    expect(fixture.counters.worktree).toBe(0)
    expect(detail.mission?.id).toBe("mis_003")
  })

  test("detail payload stays far below one old full missions payload", async () => {
    clearMissionTotalCache()
    const fixture = builtFixture()
    const full = await readMissionsTimeline(fixture.deps(), MAIN)
    const oldBytes = JSON.stringify(full).length
    const detail = await readMissionDetail(fixture.deps(), MAIN, "mis_019")
    const detailBytes = JSON.stringify(detail).length
    expect(detailBytes).toBeLessThan(oldBytes / 2)
    expect(detail.mission?.runs.length).toBe(4)
  })
})
