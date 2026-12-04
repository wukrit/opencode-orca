import { describe, expect, test } from "bun:test"
import { MissionStore } from "../src/orca/mission.ts"
import type { MissionDecision, MissionRecord, MissionRef } from "../src/orca/mission.ts"
import type { StatusLedgerSnapshot } from "../src/orca/ledger.ts"
import type { ModelRates } from "../src/orca/pricing.ts"
import {
  missionDetailOutputSchema,
  missionListOutputSchema,
  missionsOutputSchema,
} from "../src/rpc.ts"
import { resolveCoordinatorCost } from "../src/orca/final-usage.ts"
import {
  buildMissionTimeline,
  clearMissionTotalCache,
  forgetMissionTotal,
  missionRevision,
  readMissionDetail,
  readMissionList,
  readMissionsTimeline,
  TIMELINE_MAX_GOAL_CHARS,
  TIMELINE_MAX_LIST_BODY_READS,
  TIMELINE_MISSION_LIMIT,
  TIMELINE_MAX_DECISIONS,
} from "../src/orca/timeline.ts"
import type { TimelineMissionStore } from "../src/orca/timeline.ts"
import type { Order, Run } from "../src/orca/types.ts"

/** Strict-enough JSON Schema check, matching the plugin tests' helper. */
function assertSchema(schema: unknown, value: unknown, path = "$"): void {
  if (value === undefined) throw new Error(`${path} must not be undefined`)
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
    case "array":
      if (!Array.isArray(value)) throw new Error(`${path} must be an array`)
      if (node.items !== undefined) {
        value.forEach((item, index) => assertSchema(node.items, item, `${path}[${index}]`))
      }
      return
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

function missionRecord(overrides: Partial<MissionRecord> = {}): MissionRecord {
  return {
    id: "mis_1",
    mainSessionID: "ses_main",
    coordinatorSessionID: "ses_coord",
    goal: "ship the thing",
    state: "running",
    decisions: [],
    notices: {},
    createdAt: 100,
    updatedAt: 200,
    revision: 1,
    ...overrides,
  }
}

function ref(record: MissionRecord): MissionRef {
  return {
    id: record.id,
    mainSessionID: record.mainSessionID,
    coordinatorSessionID: record.coordinatorSessionID,
    state: record.state,
    goal: record.goal,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.revision,
    ...(record.final !== undefined
      ? {
          final: {
            outcome: record.final.outcome,
            summary: record.final.summary,
            at: record.final.at,
          },
        }
      : {}),
  }
}

function order(overrides: Partial<Order> = {}): Order {
  return {
    id: "W1",
    goal: "do work",
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: "secret prompt that must never appear",
    stage: "running",
    createdAt: 100,
    ...overrides,
  }
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_1",
    rootSessionID: "ses_coord",
    createdAt: 100,
    updatedAt: 100,
    revision: 0,
    orders: [order()],
    decisions: [],
    notified: {},
    ...overrides,
  }
}

class FakeMissionStore implements TimelineMissionStore {
  readonly refs: MissionRef[] = []
  readonly records = new Map<string, MissionRecord>()
  writes = 0

  add(record: MissionRecord): void {
    this.records.set(record.id, record)
    this.refs.push(ref(record))
  }

  async listByMain(mainSessionID: string): Promise<MissionRef[]> {
    return this.refs.filter((entry) => entry.mainSessionID === mainSessionID)
  }

  async get(id: string): Promise<MissionRecord | undefined> {
    return this.records.get(id)
  }
}

function ledgerFor(
  byRoot: Record<string, StatusLedgerSnapshot | undefined>,
  seen: string[] = [],
): { listForStatus(rootSessionID: string, limit?: number): Promise<StatusLedgerSnapshot> } {
  return {
    async listForStatus(rootSessionID: string): Promise<StatusLedgerSnapshot> {
      seen.push(rootSessionID)
      return (
        byRoot[rootSessionID] ?? {
          runs: [],
          indexedRuns: 0,
          truncated: false,
          unreadable: 0,
        }
      )
    },
  }
}

describe("missions timeline ownership", () => {
  test("only missions owned by the requested main session are returned", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_a", goal: "a" }))
    store.add(
      missionRecord({
        id: "mis_b",
        mainSessionID: "ses_other",
        coordinatorSessionID: "ses_other_coord",
        goal: "b",
      }),
    )
    const seen: string[] = []
    const output = await readMissionsTimeline(
      { missions: store, ledger: ledgerFor({ ses_coord: undefined }, seen) },
      "ses_main",
    )
    expect(output.missions.map((entry) => entry.id)).toEqual(["mis_a"])
    expect(seen).toEqual(["ses_coord"])
  })

  test("a coordinator session id and an unknown id both return an empty list", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const ledger = ledgerFor({})
    for (const input of ["ses_coord", "ses_unknown", ""]) {
      const output = await readMissionsTimeline({ missions: store, ledger }, input)
      expect(output).toEqual({ missions: [] })
    }
  })

  test("legacy runs rooted at the main session never enter a mission timeline", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const seen: string[] = []
    const ledger = {
      async listForStatus(rootSessionID: string): Promise<StatusLedgerSnapshot> {
        seen.push(rootSessionID)
        if (rootSessionID === "ses_main") {
          return {
            runs: [run({ id: "run_legacy", rootSessionID: "ses_main" })],
            indexedRuns: 1,
            truncated: false,
            unreadable: 0,
          }
        }
        return {
          runs: [run({ id: "run_mission", rootSessionID: "ses_coord" })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        }
      },
    }
    const output = await readMissionsTimeline({ missions: store, ledger }, "ses_main")
    expect(seen).not.toContain("ses_main")
    expect(output.missions[0]!.runs.map((entry) => entry.id)).toEqual(["run_mission"])
  })

  test("a faulty ledger run rooted elsewhere is rejected and flagged", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const ledger = {
      async listForStatus(): Promise<StatusLedgerSnapshot> {
        return {
          runs: [
            run({ id: "run_owned", rootSessionID: "ses_coord" }),
            run({ id: "run_foreign", rootSessionID: "ses_other" }),
          ],
          indexedRuns: 2,
          truncated: false,
          unreadable: 0,
        }
      },
    }
    const output = await readMissionsTimeline({ missions: store, ledger }, "ses_main")
    expect(output.missions[0]!.runs.map((entry) => entry.id)).toEqual(["run_owned"])
    expect(output.missions[0]!.runsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("a mission record whose ownership changed is skipped", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const original = store.get.bind(store)
    store.get = async (id: string) => {
      const record = await original(id)
      return record ? { ...record, mainSessionID: "ses_other" } : undefined
    }
    const output = await readMissionsTimeline(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
    )
    expect(output.missions).toEqual([])
  })
})

describe("missions timeline bounds and flags", () => {
  test("missions are newest first and bounded with missionsTruncated", async () => {
    const store = new FakeMissionStore()
    for (let index = 0; index < TIMELINE_MISSION_LIMIT + 3; index += 1) {
      store.add(
        missionRecord({
          id: `mis_${String(index).padStart(2, "0")}`,
          coordinatorSessionID: `ses_coord_${index}`,
          updatedAt: 1000 - index,
        }),
      )
    }
    const output = await readMissionsTimeline(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
    )
    expect(output.missions).toHaveLength(TIMELINE_MISSION_LIMIT)
    expect(output.missions[0]!.id).toBe("mis_00")
    expect(output.missionsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("truncated and unreadable run snapshots set honest flags", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({
          ses_coord: {
            runs: [run()],
            indexedRuns: 30,
            truncated: true,
            unreadable: 2,
          },
        }),
      },
      "ses_main",
    )
    expect(output.missions[0]!.runsTruncated).toBe(true)
    expect(output.missions[0]!.partial).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("orders beyond the bound are reported with ordersTruncated", () => {
    const orders = Array.from({ length: 60 }, (_, index) =>
      order({ id: `W${index + 1}`, createdAt: index }),
    )
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ orders })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.orders).toHaveLength(50)
    expect(timeline.runs[0]!.ordersTruncated).toBe(true)
    expect(timeline.partial).toBe(true)
  })

  test("runs are oldest first and keep their stored timestamps", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({ id: "run_new", createdAt: 300 }),
        run({ id: "run_old", createdAt: 100 }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs.map((entry) => entry.id)).toEqual(["run_old", "run_new"])
  })

  test("a hung ledger read is cut at the deadline and flagged partial", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const started = Date.now()
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: {
          listForStatus: () => new Promise(() => {}),
        },
        deadlineMs: 60,
      },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output.missions).toHaveLength(1)
    expect(output.missions[0]!.runs).toEqual([])
    expect(output.missions[0]!.runsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("a hung mission list resolves to an empty partial result", async () => {
    const output = await readMissionsTimeline(
      {
        missions: {
          listByMain: () => new Promise(() => {}),
          get: async () => undefined,
        },
        ledger: ledgerFor({}),
        deadlineMs: 50,
      },
      "ses_main",
    )
    expect(output).toEqual({ missions: [], partial: true })
  })
})

describe("missions timeline values", () => {
  test("goals and questions are clipped and raw prompt text is never returned", () => {
    const long = "x".repeat(TIMELINE_MAX_GOAL_CHARS + 100)
    const timeline = buildMissionTimeline({
      mission: missionRecord({
        goal: long,
        decisions: [
          {
            id: "dec_1",
            question: long,
            options: ["secret option"],
            recommendation: "secret recommendation",
            answer: "secret answer",
            status: "answered",
            delivery: "delivered",
            at: 10,
            answeredAt: 20,
          },
        ],
      }),
      runs: [run({ orders: [order({ goal: long })] })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.goal.length).toBeLessThanOrEqual(TIMELINE_MAX_GOAL_CHARS)
    expect(timeline.decisions[0]!.question.length).toBeLessThanOrEqual(TIMELINE_MAX_GOAL_CHARS)
    expect(timeline.runs[0]!.orders[0]!.goal.length).toBeLessThanOrEqual(
      TIMELINE_MAX_GOAL_CHARS,
    )
    const serialized = JSON.stringify(timeline)
    expect(serialized).not.toContain("secret")
    expect(serialized).not.toContain("prompt that must never appear")
  })

  test("unknown usage and cost are counts, never zero-filled", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({ id: "W1", usage: undefined, cost: undefined }),
            order({ id: "W2", usage: undefined, cost: undefined }),
          ],
        }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.totals).toEqual({
      usageKnown: 0,
      usageUnknown: 2,
      costKnown: 0,
      costUnknown: 2,
      costEstimated: 0,
      costListPrice: 0,
    })
    expect("usage" in timeline.totals).toBe(false)
    expect("cost" in timeline.totals).toBe(false)
    expect("usage" in timeline.runs[0]!.orders[0]!).toBe(false)
    expect("cost" in timeline.runs[0]!.orders[0]!).toBe(false)
  })

  test("host cost wins and estimated cost is counted separately", () => {
    const rates = new Map<string, ModelRates>([
      ["openai/gpt-4o", { input: 2.5, output: 10, cacheRead: 1, cacheWrite: 1 }],
    ])
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              id: "W1",
              usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0.25,
              sessionModel: "openai/gpt-4o",
            }),
            order({
              id: "W2",
              usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              sessionModel: "openai/gpt-4o",
            }),
            order({ id: "W3" }),
          ],
        }),
      ],
      runsTruncated: false,
      rates,
    })
    expect(timeline.totals.usageKnown).toBe(2)
    expect(timeline.totals.usageUnknown).toBe(1)
    expect(timeline.totals.costKnown).toBe(2)
    expect(timeline.totals.costUnknown).toBe(1)
    expect(timeline.totals.costEstimated).toBe(1)
    expect(timeline.runs[0]!.orders[0]!.costSource).toBe("host")
    expect(timeline.runs[0]!.orders[1]!.costSource).toBe("estimated")
    expect(timeline.totals.cost).toBeCloseTo(0.25 + 0.0025, 6)
  })

  test("a list-priced order keeps the unchanged timeline shape", () => {
    const rates = new Map<string, ModelRates>([
      [
        "claude-agent/fable",
        {
          input: 8,
          output: 40,
          cacheRead: 0.2,
          cacheWrite: 10,
          listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
        },
      ],
    ])
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              id: "W1",
              sessionModel: "claude-agent/fable#medium",
              usage: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0,
            }),
            order({ id: "W2", tokens: 500 }),
          ],
        }),
      ],
      runsTruncated: false,
      rates,
    })
    const listed = timeline.runs[0]!.orders[0]!
    expect(listed.cost).toBeCloseTo(8, 10)
    expect(listed.costSource).toBe("estimated")
    expect(listed.costBasis).toBe("list-price")
    expect("costReason" in listed).toBe(false)
    expect(timeline.totals.costListPrice).toBe(1)
    expect(timeline.totals.costEstimated).toBe(1)

    const unknown = timeline.runs[0]!.orders[1]!
    expect("cost" in unknown).toBe(false)
    expect("costReason" in unknown).toBe(false)
  })

  test("legacy records without new timestamps omit the keys", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ orders: [order({ startedAt: undefined, returnedAt: undefined })] })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect("verifiedAt" in timeline.runs[0]!).toBe(false)
    expect("verdict" in timeline.runs[0]!).toBe(false)
    expect("resumedAt" in timeline).toBe(false)
    expect("startedAt" in timeline.runs[0]!.orders[0]!).toBe(false)
    expect("returnedAt" in timeline.runs[0]!.orders[0]!).toBe(false)
  })

  test("stored run verdict and verification time are reported", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ verdict: "verified", verifiedAt: 555 })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.verdict).toBe("verified")
    expect(timeline.runs[0]!.verifiedAt).toBe(555)
  })

  test("the session model is only the stored one, never a requested model", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({ model: "requested/model", sessionModel: undefined }),
            order({ id: "W2", model: "requested/model", sessionModel: "actual/model#v2" }),
          ],
        }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    expect("model" in timeline.runs[0]!.orders[0]!).toBe(false)
    expect(timeline.runs[0]!.orders[1]!.model).toBe("actual/model#v2")
  })

  test("decisions, final, notices and resume times are projected without prose", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord({
        state: "done",
        decisions: [
          {
            id: "dec_1",
            question: "Which account?",
            options: ["one", "two"],
            status: "superseded",
            delivery: "delivered",
            at: 10,
          },
        ],
        final: {
          outcome: "verified",
          summary: "secret summary",
          evidence: ["secret evidence"],
          delivery: "delivered",
          at: 30,
        },
        notices: {
          stalled: { at: 20, delivery: "delivered", reason: "secret reason" },
        },
        resumedAt: [15],
      }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.decisions[0]).toMatchObject({
      id: "dec_1",
      status: "superseded",
      askedAt: 10,
    })
    expect("answeredAt" in timeline.decisions[0]!).toBe(false)
    expect(timeline.final).toEqual({ outcome: "verified", at: 30 })
    expect(timeline.notices).toEqual([{ kind: "stalled", at: 20 }])
    expect(timeline.resumedAt).toEqual([15])
    const serialized = JSON.stringify(timeline)
    expect(serialized).not.toContain("secret")
    expect(serialized).not.toContain('"one"')
  })

  test("model provenance is only reported when the read produced it", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const seen: string[] = []
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({}),
        readModel: async (sessionID) => {
          seen.push(sessionID)
          return sessionID === "ses_main" ? "provider/main" : undefined
        },
      },
      "ses_main",
    )
    expect(seen.sort()).toEqual(["ses_coord", "ses_main"])
    expect(output.missions[0]!.mainModel).toBe("provider/main")
    expect("coordinatorModel" in output.missions[0]!).toBe(false)
  })
})

describe("missions timeline schema lockstep", () => {
  test("a full built output validates with no extra keys", () => {
    const rates = new Map<string, ModelRates>([
      ["openai/gpt-4o", { input: 1, output: 1 }],
    ])
    const mission = missionRecord({
      isolation: "worktree",
      worktree: validWorktree(),
      decisions: [
        {
          id: "dec_1",
          question: "q",
          options: ["o"],
          status: "answered",
          delivery: "delivered",
          answerDelivery: "delivered",
          at: 1,
          answeredAt: 2,
        },
      ],
      final: { outcome: "unverified", summary: "s", delivery: "delivered", at: 3 },
      notices: { failed: { at: 4, delivery: "delivered" } },
      resumedAt: [5],
    })
    const timeline = buildMissionTimeline({
      mission,
      runs: [
        run({
          verdict: "unverified",
          verifiedAt: 6,
          fanout: true,
          orders: [
            order({
              usage: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              sessionModel: "openai/gpt-4o",
              startedAt: 7,
              returnedAt: 8,
              verify: {
                verdict: "reviewed",
                reasons: [],
                checks: [],
                attributed: [],
                unattributed: [],
                at: 6,
              },
            }),
          ],
        }),
      ],
      runsTruncated: true,
      rates,
      coordinatorModel: "provider/coordinator",
      mainModel: "provider/main",
      coordinatorCost: resolveCoordinatorCost(
        { model: "openai/gpt-4o", cost: 0.5 },
        rates,
      ),
    })
    const output = { missions: [timeline], missionsTruncated: true, partial: true }
    assertSchema(missionsOutputSchema, output)
    expect(() =>
      assertSchema(missionsOutputSchema, {
        missions: [{ ...timeline, unexpected: true }],
      }),
    ).toThrow()
    expect(() =>
      assertSchema(missionsOutputSchema, {
        missions: [{ ...timeline, runs: [{ ...timeline.runs[0], extra: 1 }] }],
      }),
    ).toThrow()
  })

  test("optional keys are absent rather than present as undefined", () => {
    const output = { missions: [buildMissionTimeline({
      mission: missionRecord(),
      runs: [run()],
      runsTruncated: false,
      rates: new Map(),
    })] }
    assertSchema(missionsOutputSchema, output)
    expect(JSON.stringify(output)).not.toContain("undefined")
  })
})

describe("missions timeline read-only", () => {
  test("no storage writes happen during a missions read", async () => {
    const values = new Map<string, unknown>()
    const writes: string[] = []
    const storage = {
      async get(key: string) {
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        writes.push(key)
        values.set(key, value)
      },
      async remove(key: string) {
        writes.push(key)
        values.delete(key)
      },
    }
    const missions = new MissionStore(storage)
    await missions.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord",
      goal: "goal",
    })
    writes.length = 0

    const output = await readMissionsTimeline(
      { missions, ledger: ledgerFor({ ses_coord: { runs: [run()], indexedRuns: 1, truncated: false, unreadable: 0 } }) },
      "ses_main",
    )
    expect(output.missions).toHaveLength(1)
    expect(writes).toEqual([])
  })
})

describe("missions input schema", () => {
  test("rejects extra keys and a non-string main session id", async () => {
    const { Orca } = await import("../src/rpc.ts")
    const input = Orca.methods.missions.input
    assertSchema(input, { mainSessionID: "ses_main" })
    expect(() => assertSchema(input, { mainSessionID: 7 })).toThrow()
    expect(() => assertSchema(input, { mainSessionID: "ses_main", extra: true })).toThrow()
    expect(() => assertSchema(input, {})).toThrow()
  })
})

describe("missions bounded listing", () => {
  test("many missions with a slow store return what was read, not an empty list", async () => {
    const records = Array.from({ length: 100 }, (_, index) =>
      missionRecord({
        id: `mis_slow_${String(index).padStart(3, "0")}`,
        coordinatorSessionID: `ses_slow_${index}`,
        updatedAt: 1000 + index,
      }),
    )
    const byID = new Map(records.map((record) => [record.id, record]))
    const store: TimelineMissionStore = {
      async listByMain() {
        throw new Error("bounded path should be used")
      },
      async listMainIndex() {
        return { ids: records.map((record) => record.id), refs: [] }
      },
      async get(id: string) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return byID.get(id)
      },
    }
    const started = Date.now()
    const output = await readMissionsTimeline(
      { missions: store, ledger: ledgerFor({}), deadlineMs: 90 },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output.missions.length).toBeGreaterThan(0)
    expect(output.missions.length).toBeLessThanOrEqual(20)
    // Newest-created ids are read first.
    expect(output.missions[0]!.id).toBe("mis_slow_099")
    expect(output.missionsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("the run budget is shared across several missions", async () => {
    const store = new FakeMissionStore()
    for (let index = 0; index < 3; index += 1) {
      store.add(
        missionRecord({
          id: `mis_budget_${index}`,
          coordinatorSessionID: `ses_budget_${index}`,
          updatedAt: 100 - index,
        }),
      )
    }
    const requested: number[] = []
    const ledger = {
      async listForStatus(_root: string, limit = 20): Promise<StatusLedgerSnapshot> {
        requested.push(limit)
        const runs = Array.from({ length: limit }, (_, index) =>
          run({ id: `run_${requested.length}_${index}` }),
        )
        return { runs, indexedRuns: limit + 5, truncated: true, unreadable: 0 }
      },
    }
    const output = await readMissionsTimeline({ missions: store, ledger }, "ses_main")
    expect(output.missions).toHaveLength(3)
    expect(requested.reduce((sum, value) => sum + value, 0)).toBe(20)
    expect(requested.every((value) => value >= 1)).toBe(true)
    expect(output.missions.every((mission) => mission.runsTruncated)).toBe(true)
  })
})

describe("missions decisions and clipping", () => {
  test("keeps every open decision and the newest closed ones", () => {
    const decisions: MissionDecision[] = Array.from({ length: 60 }, (_, index) => ({
      id: `dec_${index + 2}`,
      question: `q${index + 2}`,
      options: [],
      status: "answered" as const,
      delivery: "delivered" as const,
      at: index + 2,
    }))
    decisions.unshift({
      id: "dec_open",
      question: "still open",
      options: [],
      status: "open" as const,
      delivery: "delivered" as const,
      at: 1,
    })
    const timeline = buildMissionTimeline({
      mission: missionRecord({ decisions }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.decisions).toHaveLength(TIMELINE_MAX_DECISIONS)
    expect(timeline.decisions.some((decision) => decision.id === "dec_open")).toBe(true)
    expect(timeline.decisions.some((decision) => decision.id === "dec_61")).toBe(true)
    expect(timeline.decisions.some((decision) => decision.id === "dec_2")).toBe(false)
    expect(timeline.decisionsTruncated).toBe(true)
    expect(timeline.partial).toBe(true)
  })

  test("clipping a goal marks the mission partial", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord({ goal: "g".repeat(TIMELINE_MAX_GOAL_CHARS + 20) }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.partial).toBe(true)
  })

  test("agent text is clipped", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ orders: [order({ agent: "a".repeat(400) })] })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.orders[0]!.agent.length).toBeLessThanOrEqual(80)
  })

  test("resume times are bounded in the projection", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord({
        resumedAt: Array.from({ length: 40 }, (_, index) => index + 1),
      }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.resumedAt).toHaveLength(20)
    expect(timeline.resumedAt![0]).toBe(21)
    expect(timeline.resumedAt!.at(-1)).toBe(40)
  })
})

describe("missions deadline and totals", () => {
  test("a slow model catalog falls back to unknown costs within the deadline", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const started = Date.now()
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({
          ses_coord: {
            runs: [
              run({
                orders: [
                  order({
                    usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
                    sessionModel: "openai/gpt-4o",
                  }),
                ],
              }),
            ],
            indexedRuns: 1,
            truncated: false,
            unreadable: 0,
          },
        }),
        rates: new Promise(() => {}),
        deadlineMs: 120,
      },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output.missions).toHaveLength(1)
    const totals = output.missions[0]!.totals
    expect(totals.costKnown).toBe(0)
    expect(totals.costUnknown).toBe(1)
    expect("cost" in totals).toBe(false)
    expect("cost" in output.missions[0]!.runs[0]!.orders[0]!).toBe(false)
  })

  test("totals agree with orca_status for the same run and rates", async () => {
    const { buildStatusOutput } = await import("../src/orca/status.ts")
    const rates = new Map<string, ModelRates>([
      ["openai/gpt-4o", { input: 2, output: 8, cacheRead: 1, cacheWrite: 1 }],
    ])
    const sample = run({
      orders: [
        order({
          id: "W1",
          usage: { input: 100, output: 20, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
          cost: 0.5,
          sessionModel: "openai/gpt-4o",
        }),
        order({
          id: "W2",
          usage: { input: 200, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          sessionModel: "openai/gpt-4o",
        }),
        order({ id: "W3" }),
      ],
    })
    const status = buildStatusOutput(
      "ses_coord",
      { runs: [sample], indexedRuns: 1, truncated: false, unreadable: 0 },
      false,
      rates,
    )
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [sample],
      runsTruncated: false,
      rates,
    })
    expect(timeline.totals.usageKnown).toBe(status.summary.usage.known)
    expect(timeline.totals.usageUnknown).toBe(status.summary.usage.unknown)
    expect(timeline.totals.usage).toEqual({
      input: status.summary.usage.input,
      output: status.summary.usage.output,
      reasoning: status.summary.usage.reasoning,
      cacheRead: status.summary.usage.cacheRead,
      cacheWrite: status.summary.usage.cacheWrite,
    })
    expect(timeline.totals.costKnown).toBe(status.summary.cost.known)
    expect(timeline.totals.costUnknown).toBe(status.summary.cost.unknown)
    expect(timeline.totals.costEstimated).toBe(status.summary.cost.estimated)
    expect(timeline.totals.cost).toBeCloseTo(status.summary.cost.total, 10)
  })
})

describe("missions stale run verdict", () => {
  test("resuming a verified order clears the run verdict until re-verified", async () => {
    const { StorageLedger } = await import("../src/orca/ledger.ts")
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
    const ledger = new StorageLedger(storage)
    const created = await ledger.create({
      rootSessionID: "ses_coord",
      orders: [order({ stage: "queued" })],
    })
    await ledger.update(created.id, (record) => {
      const target = record.orders[0]!
      target.stage = "verified"
      target.verify = {
        verdict: "verified",
        reasons: [],
        checks: [],
        attributed: [],
        unattributed: [],
        at: 10,
      }
      record.verdict = "verified"
      record.verifiedAt = 10
    })
    const verified = await ledger.get(created.id)
    expect(verified?.verdict).toBe("verified")
    expect(verified?.verifiedAt).toBe(10)

    await ledger.setStage(created.id, "W1", "running")
    const resumed = await ledger.get(created.id)
    expect(resumed?.orders[0]!.verify).toBeUndefined()
    expect("verdict" in (resumed as object)).toBe(false)
    expect("verifiedAt" in (resumed as object)).toBe(false)

    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [resumed!],
      runsTruncated: false,
      rates: new Map(),
    })
    expect("verdict" in timeline.runs[0]!).toBe(false)
    expect("verifiedAt" in timeline.runs[0]!).toBe(false)
  })
})

function validWorktree() {
  return {
    directory: "/tmp/orca-mission-worktree",
    branch: "orca/mis12345",
    baseDirectory: "/tmp/base-checkout",
    baseBranch: "main",
    baseHead: "a".repeat(40),
  }
}

function reviewedOrder(id = "R1"): Order {
  return order({
    id,
    files: [],
    stage: "returned",
    verify: {
      verdict: "reviewed",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: [],
      at: 5,
    },
  })
}

describe("missions timeline verdicts and fan-out", () => {
  test("a stored reviewed run verdict is passed through", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ verdict: "reviewed", verifiedAt: 9 })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.verdict).toBe("reviewed")
    expect(timeline.runs[0]!.verifiedAt).toBe(9)
  })

  test("legacy report-only runs derive reviewed from the shared helpers", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [run({ orders: [reviewedOrder("R1"), reviewedOrder("R2")] })],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.verdict).toBe("reviewed")
    for (const entry of timeline.runs[0]!.orders) {
      expect(entry.reportOnly).toBe(true)
      expect(entry.verdict).toBe("reviewed")
    }
  })

  test("a mixed legacy run of verified writes and a reviewed report derives verified", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              id: "W1",
              files: ["src/a.ts"],
              stage: "verified",
              verify: {
                verdict: "verified",
                reasons: [],
                checks: [],
                attributed: ["src/a.ts"],
                unattributed: [],
                at: 3,
              },
            }),
            reviewedOrder("R1"),
          ],
        }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.runs[0]!.verdict).toBe("verified")
  })

  test("a fan-out run is flagged and never presents a proof verdict", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({ id: "run_fanout_proof", fanout: true, verdict: "verified" }),
        run({ id: "run_fanout_review", fanout: true, orders: [reviewedOrder("R1")] }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    const proof = timeline.runs[0]!
    expect(proof.fanout).toBe(true)
    expect("verdict" in proof).toBe(false)
    const review = timeline.runs[1]!
    expect(review.fanout).toBe(true)
    expect(review.verdict).toBe("reviewed")
  })

  test("a write order is not report-only and keeps its stored proof verdict", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              files: ["src/a.ts"],
              stage: "verified",
              verify: {
                verdict: "verified",
                reasons: [],
                checks: [],
                attributed: ["src/a.ts"],
                unattributed: [],
                at: 3,
              },
            }),
          ],
        }),
      ],
      runsTruncated: false,
      rates: new Map(),
    })
    const entry = timeline.runs[0]!.orders[0]!
    expect("reportOnly" in entry).toBe(false)
    expect(entry.verdict).toBe("verified")
  })
})

describe("missions timeline isolation", () => {
  test("a valid worktree mission projects branch, directory and base branch", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord({ isolation: "worktree", worktree: validWorktree() }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.isolation).toBe("worktree")
    expect(timeline.worktree).toEqual({
      branch: "orca/mis12345",
      directory: "/tmp/orca-mission-worktree",
      baseBranch: "main",
    })
  })

  test("an invalid worktree record is omitted but isolation is kept", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord({
        isolation: "worktree",
        worktree: { directory: "relative", branch: "x", baseHead: "no" } as never,
      }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(timeline.isolation).toBe("worktree")
    expect("worktree" in timeline).toBe(false)
  })

  test("shared and legacy missions omit worktree and legacy omits isolation", () => {
    const shared = buildMissionTimeline({
      mission: missionRecord({ isolation: "shared" }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(shared.isolation).toBe("shared")
    expect("worktree" in shared).toBe(false)
    const legacy = buildMissionTimeline({
      mission: missionRecord(),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect("isolation" in legacy).toBe(false)
    expect("worktree" in legacy).toBe(false)
  })

  test("worktree paths keep whitespace and a newline drops the projection", () => {
    const spaced = buildMissionTimeline({
      mission: missionRecord({
        isolation: "worktree",
        worktree: { ...validWorktree(), directory: "/tmp/a  b\tc" },
      }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(spaced.worktree?.directory).toBe("/tmp/a  b\tc")

    const newline = buildMissionTimeline({
      mission: missionRecord({
        isolation: "worktree",
        worktree: { ...validWorktree(), directory: "/tmp/a\nb" },
      }),
      runs: [],
      runsTruncated: false,
      rates: new Map(),
    })
    expect(newline.worktree).toBeUndefined()
  })

  test("an injected async reader adds bounded state only for live worktree missions", async () => {
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_live",
        isolation: "worktree",
        worktree: validWorktree(),
        updatedAt: 200,
      }),
    )
    store.add(
      missionRecord({
        id: "mis_final",
        coordinatorSessionID: "ses_final",
        isolation: "worktree",
        worktree: validWorktree(),
        final: { outcome: "verified", summary: "s", delivery: "delivered", at: 5 },
        updatedAt: 100,
      }),
    )
    const seen: string[] = []
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({}),
        readWorktreeState: async (mission) => {
          seen.push(mission.id)
          return { commitsAhead: 3, uncommitted: 2 }
        },
      },
      "ses_main",
    )
    expect(seen).toEqual(["mis_live"])
    const live = output.missions.find((entry) => entry.id === "mis_live")!
    expect(live.worktree).toMatchObject({ commitsAhead: 3, uncommitted: true })
    const final = output.missions.find((entry) => entry.id === "mis_final")!
    expect("commitsAhead" in final.worktree!).toBe(false)
    expect("uncommitted" in final.worktree!).toBe(false)
  })

  test("a hung optional reader cannot prevent later missions' runs being read", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_first", coordinatorSessionID: "ses_first" }))
    store.add(missionRecord({ id: "mis_second", coordinatorSessionID: "ses_second", updatedAt: 100 }))
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: { listForStatus: async (rootSessionID: string) => ({
          runs: [run({ id: `run_${rootSessionID}`, rootSessionID })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        }) },
        // Both optional reads hang; the core run reads must already be done.
        readModel: () => new Promise(() => {}),
        deadlineMs: 400,
      },
      "ses_main",
    )
    expect(
      output.missions.flatMap((entry) => entry.runs.map((entryRun) => entryRun.id)).sort(),
    ).toEqual(["run_ses_first", "run_ses_second"])
  })

  test("a hung worktree reader cannot hold the missions read past its cap", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord({ isolation: "worktree", worktree: validWorktree() }))
    const started = Date.now()
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({}),
        readWorktreeState: () => new Promise(() => {}),
        deadlineMs: 600,
      },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(600)
    expect(output.missions).toHaveLength(1)
    expect("commitsAhead" in output.missions[0]!.worktree!).toBe(false)
  })
})

describe("missions timeline coordinator and total", () => {
  const rates = new Map<string, ModelRates>([
    ["openai/gpt-4o", { input: 2, output: 10 }],
  ])

  test("a host coordinator cost is added to the worker total", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0.1,
              sessionModel: "openai/gpt-4o",
            }),
          ],
        }),
      ],
      runsTruncated: false,
      rates,
      coordinatorCost: resolveCoordinatorCost(
        { model: "openai/gpt-4o", cost: 0.5 },
        rates,
      ),
    })
    expect(timeline.coordinator).toMatchObject({
      model: "openai/gpt-4o",
      cost: 0.5,
      costSource: "host",
    })
    expect(timeline.total).toEqual({
      cost: 0.6,
      includesCoordinator: true,
      estimated: false,
      listPrice: false,
      partial: false,
    })
  })

  test("an estimated coordinator cost is labelled and counted", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [],
      runsTruncated: false,
      rates,
      coordinatorCost: resolveCoordinatorCost(
        {
          model: "openai/gpt-4o",
          cost: 0,
          tokens: 1_000_000,
          usage: {
            input: 1_000_000,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
        rates,
      ),
    })
    expect(timeline.coordinator?.costSource).toBe("estimated")
    expect(timeline.coordinator?.cost).toBeCloseTo(2, 10)
    expect(timeline.total).toMatchObject({
      includesCoordinator: true,
      estimated: true,
      listPrice: false,
    })
  })

  test("a list-priced coordinator estimate sets total.listPrice", () => {
    const listRates = new Map<string, ModelRates>([
      [
        "claude-agent/fable",
        {
          input: 8,
          output: 40,
          cacheRead: 0.2,
          cacheWrite: 10,
          listPriceFrom: "amazon-bedrock/claude-fable",
        },
      ],
    ])
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [],
      runsTruncated: false,
      rates: listRates,
      coordinatorCost: resolveCoordinatorCost(
        {
          model: "claude-agent/fable#medium",
          cost: 0,
          tokens: 1_000_000,
          usage: {
            input: 1_000_000,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
        listRates,
      ),
    })
    expect(timeline.coordinator?.costBasis).toBe("list-price")
    expect(timeline.coordinator?.costSource).toBe("estimated")
    expect(timeline.total.listPrice).toBe(true)
  })

  test("an unknown coordinator cost is omitted with a reason, never zero", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0.25,
              sessionModel: "openai/gpt-4o",
            }),
          ],
        }),
      ],
      runsTruncated: false,
      rates,
      coordinatorCost: resolveCoordinatorCost({ tokens: 500 }, rates),
    })
    expect("cost" in timeline.coordinator!).toBe(false)
    expect(timeline.coordinator?.costReason).toContain("no token breakdown")
    expect(timeline.total.cost).toBe(0.25)
    expect(timeline.total.includesCoordinator).toBe(false)
    expect(timeline.total.partial).toBe(true)
  })

  test("a workers-only total says it excludes the coordinator", () => {
    const timeline = buildMissionTimeline({
      mission: missionRecord(),
      runs: [
        run({
          orders: [
            order({
              usage: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              cost: 0.25,
              sessionModel: "openai/gpt-4o",
            }),
          ],
        }),
      ],
      runsTruncated: false,
      rates,
    })
    expect("coordinator" in timeline).toBe(false)
    expect(timeline.total.cost).toBe(0.25)
    expect(timeline.total.includesCoordinator).toBe(false)
    expect(timeline.total.partial).toBe(true)
  })

  test("a hung coordinator reader is cut at the deadline with a reason", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const started = Date.now()
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({}),
        readCoordinatorUsage: () => new Promise(() => {}),
        deadlineMs: 150,
      },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output.missions).toHaveLength(1)
    const coordinator = output.missions[0]!.coordinator!
    expect(coordinator.costReason).toBe("coordinator session not read (deadline)")
    expect("cost" in coordinator).toBe(false)
    expect(output.missions[0]!.total.includesCoordinator).toBe(false)
  })

  test("a failing coordinator reader is reported as unreadable", async () => {
    const store = new FakeMissionStore()
    store.add(missionRecord())
    const output = await readMissionsTimeline(
      {
        missions: store,
        ledger: ledgerFor({}),
        readCoordinatorUsage: async () => {
          throw new Error("host unavailable")
        },
      },
      "ses_main",
    )
    expect(output.missions[0]!.coordinator?.costReason).toBe(
      "coordinator session unreadable",
    )
    expect(output.missions[0]!.total.includesCoordinator).toBe(false)
  })
})

describe("missions list summaries", () => {
  test("returns owned summaries newest first and never reads ledger, usage, models or git", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_list_a", updatedAt: 100 }))
    store.add(missionRecord({ id: "mis_list_b", updatedAt: 300, state: "done" }))
    store.add(
      missionRecord({
        id: "mis_list_foreign",
        mainSessionID: "ses_other",
        coordinatorSessionID: "ses_other_coord",
      }),
    )
    const calls = { ledger: 0, model: 0, coordinator: 0, worktree: 0, get: 0 }
    const originalGet = store.get.bind(store)
    store.get = async (id: string) => {
      calls.get += 1
      return originalGet(id)
    }
    const output = await readMissionList(
      {
        missions: store,
        ledger: {
          async listForStatus(): Promise<StatusLedgerSnapshot> {
            calls.ledger += 1
            return { runs: [], indexedRuns: 0, truncated: false, unreadable: 0 }
          },
        },
        readModel: async () => {
          calls.model += 1
          return "provider/model"
        },
        readCoordinatorUsage: async () => {
          calls.coordinator += 1
          return undefined
        },
        readWorktreeState: async () => {
          calls.worktree += 1
          return undefined
        },
      },
      "ses_main",
    )
    expect(output.missions.map((mission) => mission.id)).toEqual([
      "mis_list_b",
      "mis_list_a",
    ])
    expect(output.missions[0]).not.toHaveProperty("runs")
    expect(output.missions[0]).not.toHaveProperty("orders")
    expect(JSON.stringify(output)).not.toContain("runs")
    expect(calls).toEqual({ ledger: 0, model: 0, coordinator: 0, worktree: 0, get: 0 })
  })

  test("a coordinator id and an unknown id both return an empty list", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord())
    for (const input of ["ses_coord", "ses_unknown", ""]) {
      expect(
        await readMissionList({ missions: store, ledger: ledgerFor({}) }, input),
      ).toEqual({ missions: [] })
    }
  })

  test("is bounded by TIMELINE_MISSION_LIMIT with missionsTruncated", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    for (let index = 0; index < TIMELINE_MISSION_LIMIT + 3; index += 1) {
      store.add(
        missionRecord({
          id: `mis_bound_${String(index).padStart(2, "0")}`,
          coordinatorSessionID: `ses_bound_${index}`,
          updatedAt: 100 + index,
        }),
      )
    }
    const output = await readMissionList({ missions: store, ledger: ledgerFor({}) }, "ses_main")
    expect(output.missions).toHaveLength(TIMELINE_MISSION_LIMIT)
    expect(output.missions[0]!.id).toBe(`mis_bound_${TIMELINE_MISSION_LIMIT + 2}`)
    expect(output.missions.at(-1)!.id).toBe("mis_bound_03")
    expect(output.missionsTruncated).toBe(true)
  })

  test("opens no body for enriched refs, and at most the limit for index-only ids", async () => {
    clearMissionTotalCache()
    const records = Array.from({ length: TIMELINE_MISSION_LIMIT + 5 }, (_, index) =>
      missionRecord({
        id: `mis_cold_${String(index).padStart(2, "0")}`,
        coordinatorSessionID: `ses_cold_${index}`,
        updatedAt: 100 + index,
      }),
    )
    let gets = 0
    const indexOnly = {
      async listMainIndex() {
        return { ids: records.map((record) => record.id), refs: [] }
      },
      async listByMain() {
        return []
      },
      async get(id: string) {
        gets += 1
        return records.find((record) => record.id === id)
      },
    }
    const output = await readMissionList(
      { missions: indexOnly, ledger: ledgerFor({}) },
      "ses_main",
    )
    expect(gets).toBe(TIMELINE_MISSION_LIMIT)
    expect(output.missions).toHaveLength(TIMELINE_MISSION_LIMIT)
    expect(output.missionsTruncated).toBe(true)
  })

  test("a total appears only after a detail read cached it, under the same revision", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_total_cache",
        state: "done",
        final: { outcome: "verified", summary: "s", delivery: "delivered", at: 250 },
      }),
    )
    const deps = () => ({
      missions: store,
      ledger: ledgerFor({
        ses_coord: {
          runs: [run({ orders: [order({ cost: 1 })] })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
      readCoordinatorUsage: async () => ({ model: "openai/gpt-4o", cost: 0.5 }),
    })
    const before = await readMissionList(deps(), "ses_main")
    expect("total" in before.missions[0]!).toBe(false)

    const detail = await readMissionDetail(deps(), "ses_main", "mis_total_cache")
    expect(detail.mission?.total).toBeDefined()
    const after = await readMissionList(deps(), "ses_main")
    expect(after.missions[0]!.revision).toBe(detail.mission!.revision!)
  })

  test("a detail read caches workerCount and reviewed for collapsed summaries", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_facts",
        state: "done",
        final: { outcome: "verified", summary: "s", delivery: "delivered", at: 250 },
      }),
    )
    const deps = () => ({
      missions: store,
      ledger: ledgerFor({
        ses_coord: {
          runs: [
            run({
              orders: [reviewedOrder("R1"), reviewedOrder("R2")],
              verifiedAt: 9,
              verdict: "reviewed",
            }),
          ],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
    })
    const before = await readMissionList(deps(), "ses_main")
    expect(before.missions[0]!.workerCount).toBeUndefined()
    expect(before.missions[0]!.reviewed).toBeUndefined()

    const detail = await readMissionDetail(deps(), "ses_main", "mis_facts")
    expect(detail.mission?.runs[0]!.verdict).toBe("reviewed")
    const after = await readMissionList(deps(), "ses_main")
    expect(after.missions[0]!.workerCount).toBe(2)
    expect(after.missions[0]!.reviewed).toBe(true)
    assertSchema(missionListOutputSchema, after)
  })

  test("a hung index reports partial instead of hanging", async () => {
    const store = {
      async listMainIndex(): Promise<{ ids: string[]; refs: MissionRef[] }> {
        return new Promise(() => {})
      },
      async listByMain(): Promise<MissionRef[]> {
        return []
      },
      async get(): Promise<MissionRecord | undefined> {
        return undefined
      },
    }
    const started = Date.now()
    const output = await readMissionList(
      { missions: store, ledger: ledgerFor({}), deadlineMs: 10 },
      "ses_main",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output).toEqual({ missions: [], partial: true })
  })
})

describe("mission detail ownership and bounds", () => {
  const deps = (store: TimelineMissionStore) => ({
    missions: store,
    ledger: ledgerFor({}),
  })

  test("unknown, foreign and coordinator ids leak nothing", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_detail_own" }))
    expect(await readMissionDetail(deps(store), "ses_other", "mis_detail_own")).toEqual({})
    expect(await readMissionDetail(deps(store), "ses_coord", "mis_detail_own")).toEqual({})
    expect(await readMissionDetail(deps(store), "ses_main", "mis_unknown")).toEqual({})
    expect(await readMissionDetail(deps(store), "ses_main", "ses_coord")).toEqual({})
    expect(await readMissionDetail(deps(store), "", "mis_detail_own")).toEqual({})
    expect(await readMissionDetail(deps(store), "ses_main", "")).toEqual({})
  })

  test("a record whose id no longer matches is not returned", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_detail_own" }))
    const original = store.get.bind(store)
    store.get = async (id: string) => {
      const record = await original(id)
      return record ? { ...record, id: "mis_mismatched" } : undefined
    }
    expect(await readMissionDetail(deps(store), "ses_main", "mis_detail_own")).toEqual({})
  })

  test("reads runs for exactly one mission and drops foreign-root runs", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_detail_runs", coordinatorSessionID: "ses_own_coord" }))
    const seen: string[] = []
    const output = await readMissionDetail(
      {
        missions: store,
        ledger: {
          async listForStatus(rootSessionID: string): Promise<StatusLedgerSnapshot> {
            seen.push(rootSessionID)
            return {
              runs: [
                run({ id: "run_owned", rootSessionID: "ses_own_coord" }),
                run({ id: "run_foreign", rootSessionID: "ses_other_coord" }),
              ],
              indexedRuns: 2,
              truncated: false,
              unreadable: 0,
            }
          },
        },
      },
      "ses_main",
      "mis_detail_runs",
    )
    expect(seen).toEqual(["ses_own_coord"])
    expect(output.mission?.runs.map((entry) => entry.id)).toEqual(["run_owned"])
    expect(output.partial).toBe(true)
  })

  test("reads the optional per-mission evidence only once and only for this mission", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_detail_full",
        isolation: "worktree",
        worktree: validWorktree(),
      }),
    )
    const counts = { get: 0, ledger: 0, model: 0, coordinator: 0, worktree: 0 }
    const originalGet = store.get.bind(store)
    store.get = async (id: string) => {
      counts.get += 1
      return originalGet(id)
    }
    const output = await readMissionDetail(
      {
        missions: store,
        ledger: {
          async listForStatus(): Promise<StatusLedgerSnapshot> {
            counts.ledger += 1
            return {
              runs: [run({ rootSessionID: "ses_coord" })],
              indexedRuns: 1,
              truncated: false,
              unreadable: 0,
            }
          },
        },
        readModel: async () => {
          counts.model += 1
          return "openai/gpt-4o"
        },
        readCoordinatorUsage: async () => {
          counts.coordinator += 1
          return {
            model: "openai/gpt-4o",
            usage: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          }
        },
        readWorktreeState: async () => {
          counts.worktree += 1
          return { commitsAhead: 2, uncommitted: false }
        },
      },
      "ses_main",
      "mis_detail_full",
    )
    expect(counts).toEqual({ get: 1, ledger: 1, model: 2, coordinator: 1, worktree: 1 })
    expect(output.mission?.worktree?.commitsAhead).toBe(2)
    expect(output.mission?.coordinator?.usage).toEqual({
      input: 10,
      output: 5,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })
  })

  test("a hung mission body reports partial instead of hanging", async () => {
    const store = {
      async listMainIndex(): Promise<{ ids: string[]; refs: MissionRef[] }> {
        return { ids: [], refs: [] }
      },
      async listByMain(): Promise<MissionRef[]> {
        return []
      },
      async get(): Promise<MissionRecord | undefined> {
        return new Promise(() => {})
      },
    }
    const started = Date.now()
    const output = await readMissionDetail(
      { missions: store, ledger: ledgerFor({}), deadlineMs: 10 },
      "ses_main",
      "mis_hung",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(output).toEqual({ partial: true })
  })

  test("a hung ledger reports the mission with runsTruncated and partial", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_detail_hung_runs" }))
    const output = await readMissionDetail(
      {
        missions: store,
        ledger: {
          async listForStatus(): Promise<StatusLedgerSnapshot> {
            return new Promise(() => {})
          },
        },
        deadlineMs: 10,
      },
      "ses_main",
      "mis_detail_hung_runs",
    )
    expect(output.mission?.id).toBe("mis_detail_hung_runs")
    expect(output.mission?.runsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })

  test("a truncated ledger snapshot marks the detail partial", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_detail_truncated" }))
    const output = await readMissionDetail(
      {
        missions: store,
        ledger: {
          async listForStatus(): Promise<StatusLedgerSnapshot> {
            return {
              runs: [run({ rootSessionID: "ses_coord" })],
              indexedRuns: 9,
              truncated: true,
              unreadable: 0,
            }
          },
        },
      },
      "ses_main",
      "mis_detail_truncated",
    )
    expect(output.mission?.runsTruncated).toBe(true)
    expect(output.partial).toBe(true)
  })
})

describe("mission revision and detail schema", () => {
  test("a finished mission's revision is stable and list/detail agree", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    const record = missionRecord({
      id: "mis_revision",
      state: "done",
      final: { outcome: "verified", summary: "s", delivery: "delivered", at: 250 },
    })
    store.add(record)
    const first = await readMissionDetail(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
      "mis_revision",
    )
    const second = await readMissionDetail(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
      "mis_revision",
    )
    const list = await readMissionList({ missions: store, ledger: ledgerFor({}) }, "ses_main")
    expect(first.mission?.revision).toBe(missionRevision(record))
    expect(second.mission?.revision).toBe(first.mission?.revision)
    expect(list.missions[0]!.revision).toBe(first.mission!.revision!)
  })

  test("the revision changes when the mission record changes", () => {
    expect(missionRevision({ updatedAt: 100, revision: 1 })).not.toBe(
      missionRevision({ updatedAt: 101, revision: 1 }),
    )
    expect(missionRevision({ updatedAt: 100, revision: 1 })).not.toBe(
      missionRevision({ updatedAt: 100, revision: 2 }),
    )
  })

  test("list and detail outputs validate against their schemas", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_schema_summary" }))
    const list = await readMissionList({ missions: store, ledger: ledgerFor({}) }, "ses_main")
    assertSchema(missionListOutputSchema, list)
    expect(() =>
      assertSchema(missionListOutputSchema, {
        missions: [{ ...list.missions[0], extra: true }],
      }),
    ).toThrow()

    const detail = await readMissionDetail(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
      "mis_schema_summary",
    )
    assertSchema(missionDetailOutputSchema, detail)
    expect(() =>
      assertSchema(missionDetailOutputSchema, {
        mission: { ...detail.mission, extra: true },
      }),
    ).toThrow()
    expect(() =>
      assertSchema(missionDetailOutputSchema, { mission: detail.mission, extra: true }),
    ).toThrow()
    assertSchema(missionDetailOutputSchema, {})
  })
})

describe("mission detail read-only", () => {
  test("no storage writes happen during a detail read", async () => {
    const values = new Map<string, unknown>()
    const writes: string[] = []
    const storage = {
      async get(key: string) {
        return values.get(key)
      },
      async set(key: string, value: unknown) {
        writes.push(key)
        values.set(key, value)
      },
      async remove(key: string) {
        writes.push(key)
        values.delete(key)
      },
    }
    const missions = new MissionStore(storage)
    const created = await missions.create({
      mainSessionID: "ses_main",
      coordinatorSessionID: "ses_coord",
      goal: "goal",
    })
    writes.length = 0
    clearMissionTotalCache()
    const output = await readMissionDetail(
      {
        missions,
        ledger: ledgerFor({
          ses_coord: { runs: [run()], indexedRuns: 1, truncated: false, unreadable: 0 },
        }),
      },
      "ses_main",
      created.id,
    )
    expect(output.mission?.id).toBe(created.id)
    // The only write is the collapsed-mission facts on this record; the
    // record's revision and update time are deliberately untouched so a
    // backfill cannot reorder the list or invalidate revision-keyed caches.
    expect(writes).toEqual([`orca/mission/rec/${created.id}`])
    const after = await missions.get(created.id)
    expect(after?.revision).toBe(created.revision)
    expect(after?.updatedAt).toBe(created.updatedAt)
    expect(after?.summaryFacts).toBeDefined()
  })
})

describe("mission total cache correctness", () => {
  function cacheDeps(store: FakeMissionStore, coordinatorCost = 0.5) {
    return {
      missions: store,
      ledger: ledgerFor({
        ses_coord: {
          runs: [run({ orders: [order({ cost: 1, sessionModel: "openai/gpt-4o" })] })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
      rates: new Map<string, ModelRates>([["openai/gpt-4o", { input: 1, output: 1 }]]),
      readCoordinatorUsage: async () => ({
        model: "openai/gpt-4o",
        cost: coordinatorCost,
      }),
    }
  }

  test("a late run usage update plus invalidation stops the old total", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_late_usage",
        state: "done",
        final: { outcome: "verified", summary: "s", delivery: "delivered", at: 250 },
      }),
    )
    let orderCost = 1
    const deps = () => ({
      ...cacheDeps(store),
      ledger: ledgerFor({
        ses_coord: {
          runs: [
            run({
              orders: [
                order({ cost: orderCost, sessionModel: "openai/gpt-4o" }),
              ],
            }),
          ],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
    })

    const first = await readMissionDetail(deps(), "ses_main", "mis_late_usage")
    expect(first.mission?.total.partial).toBe(false)
    const cachedList = await readMissionList(deps(), "ses_main")
    expect(cachedList.missions[0]!.total).toBeDefined()

    // The run gets a late usage/cost update that does not bump the record.
    orderCost = 5
    forgetMissionTotal("mis_late_usage")

    const afterInvalidation = await readMissionList(deps(), "ses_main")
    expect("total" in afterInvalidation.missions[0]!).toBe(false)

    const second = await readMissionDetail(deps(), "ses_main", "mis_late_usage")
    expect(second.mission!.total.cost).toBeGreaterThan(first.mission!.total.cost!)
  })

  test("a clipped goal and a 21-order run still cache a complete total", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(
      missionRecord({
        id: "mis_cache_clipped",
        goal: "g".repeat(TIMELINE_MAX_GOAL_CHARS + 50),
        state: "running",
      }),
    )
    const orders = Array.from({ length: 21 }, (_, index) =>
      order({ id: `W_cache_${index}`, cost: 0.1 }),
    )
    const deps = () => ({
      ...cacheDeps(store),
      ledger: ledgerFor({
        ses_coord: {
          runs: [run({ orders })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
    })
    const detail = await readMissionDetail(deps(), "ses_main", "mis_cache_clipped")
    // Display clipping sets `partial`, but the cost total is still complete.
    expect(detail.mission?.partial).toBe(true)
    expect(detail.mission?.total.partial).toBe(false)
    const list = await readMissionList(deps(), "ses_main")
    expect(list.missions[0]!.total).toBeDefined()
  })

  test("a coordinator-timeout total is never cached", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    store.add(missionRecord({ id: "mis_cache_timeout", state: "running" }))
    const deps = () => ({
      missions: store,
      ledger: ledgerFor({
        ses_coord: {
          runs: [run({ orders: [order({ cost: 1 })] })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
      readCoordinatorUsage: () => new Promise<undefined>(() => {}),
      deadlineMs: 20,
    })
    const detail = await readMissionDetail(deps(), "ses_main", "mis_cache_timeout")
    expect(detail.mission?.total.partial).toBe(true)
    const list = await readMissionList(deps(), "ses_main")
    expect("total" in list.missions[0]!).toBe(false)
  })

  test("a cached total is never attached under another main session", async () => {
    clearMissionTotalCache()
    const record = missionRecord({
      id: "mis_cache_scope",
      mainSessionID: "ses_main_a",
      coordinatorSessionID: "ses_coord_scope",
    })
    const storeA = new FakeMissionStore()
    storeA.add(record)
    const depsA = () => ({
      ...cacheDeps(storeA),
      ledger: ledgerFor({
        ses_coord_scope: {
          runs: [run({ rootSessionID: "ses_coord_scope", orders: [order({ cost: 1 })] })],
          indexedRuns: 1,
          truncated: false,
          unreadable: 0,
        },
      }),
    })
    await readMissionDetail(depsA(), "ses_main_a", "mis_cache_scope")
    const listA = await readMissionList(depsA(), "ses_main_a")
    expect(listA.missions[0]!.total).toBeDefined()

    const foreignRef: MissionRef = { ...ref(record), mainSessionID: "ses_main_b" }
    const storeB: TimelineMissionStore = {
      async listByMain(mainSessionID: string) {
        return mainSessionID === "ses_main_b" ? [foreignRef] : []
      },
      async get() {
        return record
      },
    }
    const listB = await readMissionList(
      { missions: storeB, ledger: ledgerFor({}) },
      "ses_main_b",
    )
    expect(listB.missions).toHaveLength(1)
    expect("total" in listB.missions[0]!).toBe(false)
  })
})

describe("mission list body-read cap", () => {
  test("unknown index-only ids cost at most the hard body-read cap", async () => {
    clearMissionTotalCache()
    let gets = 0
    const ids = Array.from(
      { length: TIMELINE_MAX_LIST_BODY_READS + 15 },
      (_, index) => `mis_missing_${index}`,
    )
    const store: TimelineMissionStore = {
      async listMainIndex() {
        return { ids, refs: [] }
      },
      async listByMain() {
        return []
      },
      async get() {
        gets += 1
        return undefined
      },
    }
    const output = await readMissionList(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
    )
    expect(gets).toBe(TIMELINE_MAX_LIST_BODY_READS)
    expect(output.missions).toEqual([])
    expect(output.partial).toBe(true)
    expect(output.missionsTruncated).toBe(true)
  })

  test("a legacy ref without createdAt/revision falls back to one body read", async () => {
    clearMissionTotalCache()
    const store = new FakeMissionStore()
    const record = missionRecord({ id: "mis_legacy_ref", updatedAt: 400 })
    store.add(record)
    const legacyRef: MissionRef = {
      id: record.id,
      mainSessionID: record.mainSessionID,
      coordinatorSessionID: record.coordinatorSessionID,
      state: record.state,
      goal: record.goal,
      updatedAt: record.updatedAt,
    }
    store.listByMain = async () => [legacyRef]
    let gets = 0
    const original = store.get.bind(store)
    store.get = async (id: string) => {
      gets += 1
      return original(id)
    }
    const output = await readMissionList(
      { missions: store, ledger: ledgerFor({}) },
      "ses_main",
    )
    expect(gets).toBe(1)
    expect(output.missions.map((mission) => mission.id)).toEqual(["mis_legacy_ref"])
    expect(output.missions[0]!.revision).toBe(missionRevision(record))
  })
})
