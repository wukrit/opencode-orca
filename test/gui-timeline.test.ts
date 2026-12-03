import { describe, expect, test } from "bun:test"
import type {
  MissionTimeline,
  TimelineOrder,
  TimelineRun,
  TimelineUsage,
} from "../src/gui/contract.ts"
import {
  MAX_WORKER_COLUMNS,
  agentRole,
  buildTimeScale,
  buildTimeline,
  canOpenWorker,
  dispatchRoles,
  isActiveMission,
  isWakeup,
  laneHeaders,
  packWorkerColumns,
  pickMission,
  pickPinnedMission,
} from "../src/gui/timeline-model.ts"

function order(id: string, stage: TimelineOrder["stage"], extra: Partial<TimelineOrder> = {}): TimelineOrder {
  return {
    id,
    goal: `goal ${id}`,
    agent: "orca-builder",
    stage,
    createdAt: 1,
    ...extra,
  }
}

function run(id: string, createdAt: number, orders: TimelineOrder[], extra: Partial<TimelineRun> = {}): TimelineRun {
  return { id, createdAt, orders, ...extra }
}

function mission(overrides: Partial<MissionTimeline> = {}): MissionTimeline {
  return {
    id: "mis_1",
    goal: "Ship the panel",
    state: "running",
    coordinatorSessionID: "ses_coord",
    createdAt: 0,
    updatedAt: 100_000,
    decisions: [],
    notices: [],
    totals: { usageKnown: 0, usageUnknown: 0, costKnown: 0, costUnknown: 0, costEstimated: 0 },
    runs: [],
    ...overrides,
  }
}

const usage: TimelineUsage = {
  input: 1_000,
  output: 200,
  reasoning: 50,
  cacheRead: 5_000,
  cacheWrite: 100,
}

describe("buildTimeScale", () => {
  test("orders points and clamps proportional gaps", () => {
    const scale = buildTimeScale([0, 1_000, 61_000])
    expect(scale.points.map((point) => point.at)).toEqual([0, 1_000, 61_000])
    expect(scale.points[1]!.y - scale.points[0]!.y).toBe(28)
    expect(scale.points[2]!.y - scale.points[1]!.y).toBe(30)
  })

  test("a huge gap is clamped, and equal timestamps still get a row", () => {
    const scale = buildTimeScale([0, 3_600_000])
    expect(scale.points[1]!.y - scale.points[0]!.y).toBe(64)
    const equal = buildTimeScale([0, 0, 0])
    expect(equal.points).toHaveLength(1)
    expect(equal.toY(0)).toBe(equal.points[0]!.y)
  })

  test("maps interior times by interpolation and no time to the top", () => {
    const scale = buildTimeScale([0, 1_000])
    expect(scale.toY(0)).toBe(scale.points[0]!.y)
    expect(scale.toY(1_000)).toBe(scale.points[1]!.y)
    expect(scale.toY(500)).toBeCloseTo((scale.points[0]!.y + scale.points[1]!.y) / 2, 5)
    expect(buildTimeScale([]).points).toHaveLength(1)
    expect(Number.isFinite(buildTimeScale([]).toY(Number.NaN))).toBe(true)
  })
})

describe("worker column packing", () => {
  test("overlapping parallel workers take separate columns", () => {
    const packed = packWorkerColumns([
      { startAt: 0, endAt: 10 },
      { startAt: 0, endAt: 10 },
      { startAt: 0, endAt: 10 },
    ])
    expect(packed.columns).toEqual([0, 1, 2])
    expect(packed.overflowCount).toBe(0)
    expect(packed.columnsUsed).toBe(3)
  })

  test("a column is reused only after its bar ended", () => {
    const packed = packWorkerColumns([
      { startAt: 0, endAt: 10 },
      { startAt: 10, endAt: 20 },
      { startAt: 5, endAt: 8 },
    ])
    expect(packed.columns).toEqual([0, 0, 1])
  })

  test("beyond the cap, extras collapse into one overflow column", () => {
    const packed = packWorkerColumns(
      Array.from({ length: 5 }, () => ({ startAt: 0, endAt: 10 })),
      2,
    )
    expect(packed.columns).toEqual([0, 1, 2, 2, 2])
    expect(packed.overflowCount).toBe(3)
    expect(packed.columnsUsed).toBe(3)
    expect(MAX_WORKER_COLUMNS).toBe(3)
  })

  test("two zero-length queued bars still take two slots", () => {
    const packed = packWorkerColumns([
      { startAt: 10, endAt: 10 },
      { startAt: 10, endAt: 10 },
    ])
    expect(packed.columns).toEqual([0, 1])
  })

  test("cap 0 still gives one visible column, and cap 1 overflows extras", () => {
    const zero = packWorkerColumns(
      [
        { startAt: 0, endAt: 10 },
        { startAt: 0, endAt: 10 },
      ],
      0,
    )
    expect(zero.columns).toEqual([0, 1])
    expect(zero.overflowCount).toBe(1)
    expect(zero.columnsUsed).toBe(2)

    const one = packWorkerColumns(
      [
        { startAt: 0, endAt: 10 },
        { startAt: 0, endAt: 10 },
      ],
      1,
    )
    expect(one.columns).toEqual([0, 1])
    expect(one.columnsUsed).toBe(2)
  })

  test("out-of-order input keeps results in input order", () => {
    const packed = packWorkerColumns([
      { startAt: 20, endAt: 30 },
      { startAt: 0, endAt: 10 },
      { startAt: 0, endAt: 10 },
    ])
    expect(packed.columns).toEqual([0, 0, 1])
    expect(packed.columnsUsed).toBe(2)
  })
})

describe("roles and lane headers", () => {
  test("names the agent role and calls differing roles mixed", () => {
    expect(agentRole("orca-builder")).toBe("builder")
    expect(agentRole("opencode/orca-reviewer")).toBe("reviewer")
    expect(agentRole("orca-researcher")).toBe("researcher")
    expect(agentRole(undefined)).toBe("worker")
    expect(dispatchRoles([order("a", "running"), order("b", "running")])).toEqual({
      role: "builder",
      mixed: false,
    })
    expect(
      dispatchRoles([
        order("a", "running"),
        order("b", "running", { agent: "orca-reviewer" }),
      ]),
    ).toEqual({ mixed: true })
  })

  test("uses stored models, mixed workers, and unknown when absent", () => {
    const headers = laneHeaders(
      mission({
        mainModel: "gpt-5",
        coordinatorModel: "opencode-go/deepseek-v4.1-flash",
        runs: [
          run("run_1", 1, [
            order("a", "running", { model: "acme/model-a" }),
            order("b", "running", { model: "acme/model-b" }),
          ]),
        ],
      }),
    )
    expect(headers[0]).toEqual({ lane: "main", role: "main", model: { kind: "model", name: "gpt-5" } })
    expect(headers[1]!.model).toEqual({ kind: "model", name: "deepseek-v4.1-flash" })
    expect(headers[2]!.model).toEqual({ kind: "mixed" })

    const unknown = laneHeaders(mission())
    expect(unknown.every((header) => header.model.kind === "unknown")).toBe(true)

    const partlyUnknown = laneHeaders(
      mission({
        runs: [
          run("run_1", 1, [
            order("a", "running", { model: "acme/model-a" }),
            order("b", "running"),
          ]),
        ],
      }),
    )
    expect(partlyUnknown[2]!.model).toEqual({ kind: "model", name: "model-a", someUnknown: true })

    const mixedUnknown = laneHeaders(
      mission({
        runs: [
          run("run_1", 1, [
            order("a", "running", { model: "acme/model-a" }),
            order("b", "running", { model: "acme/model-b" }),
            order("c", "running"),
          ]),
        ],
      }),
    )
    expect(mixedUnknown[2]!.model).toEqual({ kind: "mixed", someUnknown: true })
  })
})

describe("wake-up classification", () => {
  test("only a decision, notice or final reaches the main rail", () => {
    expect(isWakeup("decision-asked")).toBe(true)
    expect(isWakeup("stalled")).toBe(true)
    expect(isWakeup("failed")).toBe(true)
    expect(isWakeup("final")).toBe(true)
    expect(isWakeup("dispatched")).toBe(false)
    expect(isWakeup("returned")).toBe(false)
    expect(isWakeup("resumed")).toBe(false)
  })
})

describe("buildTimeline", () => {
  test("orders events and extends running bars to now", () => {
    const timeline = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [
            order("b1", "running", { startedAt: 2_000, childSessionID: "ses_b1" }),
            order("b2", "returned", { startedAt: 3_000, returnedAt: 60_000, usage }),
            order("b3", "queued", { createdAt: 4_000 }),
          ]),
        ],
        decisions: [
          { id: "dec_1", question: "Ship it?", askedAt: 70_000, status: "open" },
        ],
        resumedAt: [80_000],
      }),
      { now: 100_000 },
    )

    expect(timeline.events.map((event) => event.kind)).toEqual([
      "delegated",
      "dispatched",
      "returned",
      "decision-asked",
      "resumed",
    ])
    expect(timeline.events[3]!.wakeup).toBe(true)
    expect(timeline.events[0]!.wakeup).toBe(false)

    const b1 = timeline.bars.find((bar) => bar.orderID === "b1")!
    const b2 = timeline.bars.find((bar) => bar.orderID === "b2")!
    const b3 = timeline.bars.find((bar) => bar.orderID === "b3")!
    expect(b1.endAt).toBe(100_000)
    expect(b1.endY).toBeGreaterThan(b1.startY)
    expect(b1.childSessionID).toBe("ses_b1")
    expect(canOpenWorker(b1)).toBe(true)
    expect(b2.endAt).toBe(60_000)
    expect(b2.usage).toEqual(usage)
    expect(b3.durationMs).toBeUndefined()
    expect(b3.endY).toBeGreaterThan(b3.startY)
    expect(timeline.nowY).toBeDefined()
    expect(timeline.height).toBeGreaterThan(timeline.nowY!)
  })

  test("waits are inferred from recorded gaps and name worker waits", () => {
    const idle = buildTimeline(
      mission({
        decisions: [{ id: "dec_1", question: "Ship it?", askedAt: 120_000, status: "open" }],
      }),
      { now: 130_000 },
    )
    expect(idle.waits).toHaveLength(1)
    expect(idle.waits[0]!.inferred).toBe(true)
    expect(idle.waits[0]!.kind).toBe("waiting")
    expect(idle.waits[0]!.durationMs).toBe(120_000)
    expect(idle.waits[0]!.endY).toBeGreaterThan(idle.waits[0]!.startY)
    expect(idle.waits[0]!.labelY).toBeGreaterThanOrEqual(idle.waits[0]!.startY)
    expect(idle.waits[0]!.labelY).toBeLessThanOrEqual(idle.waits[0]!.endY)

    const onWorkers = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [
            order("a", "running", { startedAt: 2_000, childSessionID: "ses_a" }),
          ]),
        ],
        decisions: [{ id: "dec_1", question: "Ship it?", askedAt: 120_000, status: "open" }],
      }),
      { now: 130_000 },
    )
    expect(onWorkers.waits.some((wait) => wait.kind === "waiting-on-workers")).toBe(true)
    for (const wait of onWorkers.waits) {
      for (const event of onWorkers.events) {
        expect(Math.abs(event.y - wait.labelY)).toBeGreaterThanOrEqual(7)
      }
    }
  })

  test("equal timestamps get distinct rows allocated in the scale", () => {
    const timeline = buildTimeline(mission({ createdAt: 0, runs: [run("run_1", 0, [order("a", "running")])] }), {
      now: 10_000,
    })
    expect(timeline.events[0]!.y).toBeLessThan(timeline.events[1]!.y)

    const simultaneous = buildTimeline(
      mission({
        createdAt: 0,
        runs: [
          run("run_1", 1_000, [
            order("a", "returned", { startedAt: 1_000, returnedAt: 9_000 }),
            order("b", "returned", { startedAt: 1_000, returnedAt: 9_000 }),
            order("c", "returned", { startedAt: 1_000, returnedAt: 9_000 }),
          ]),
        ],
      }),
      { now: 20_000 },
    )
    for (const id of ["a", "b", "c"]) {
      const bar = simultaneous.bars.find((item) => item.orderID === id)!
      const event = simultaneous.events.find((item) => item.orderID === id)!
      expect(bar.endY).toBe(event.y)
    }
  })

  test("the time scale is monotonic across every point", () => {
    const timeline = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [
            order("a", "returned", { startedAt: 2_000, returnedAt: 9_000 }),
            order("b", "running", { startedAt: 3_000 }),
          ]),
        ],
        decisions: [{ id: "dec_1", question: "Ship it?", askedAt: 5_000, status: "open" }],
      }),
      { now: 10_000 },
    )
    for (let index = 1; index < timeline.scale.points.length; index += 1) {
      expect(timeline.scale.points[index]!.y).toBeGreaterThanOrEqual(
        timeline.scale.points[index - 1]!.y,
      )
      expect(timeline.scale.points[index]!.at).toBeGreaterThan(
        timeline.scale.points[index - 1]!.at,
      )
    }
  })

  test("missing startedAt falls back to createdAt and out-of-order returns clamp", () => {
    const timeline = buildTimeline(
      mission({
        createdAt: 100,
        runs: [
          run("run_1", 1_000, [
            order("a", "running", { createdAt: Number.NaN }),
            order("b", "returned", { startedAt: 5_000, returnedAt: 4_000 }),
          ]),
        ],
      }),
      { now: 9_000 },
    )
    const a = timeline.bars.find((bar) => bar.orderID === "a")!
    const b = timeline.bars.find((bar) => bar.orderID === "b")!
    expect(a.startAt).toBe(1_000)
    expect(b.endAt).toBe(5_000)
    expect(b.endY).toBeGreaterThanOrEqual(b.startY)
  })

  test("a mission with zero runs still has the delegated event", () => {
    const timeline = buildTimeline(mission(), { now: 10_000 })
    expect(timeline.events.map((event) => event.kind)).toEqual(["delegated"])
    expect(timeline.bars).toEqual([])
    expect(timeline.columns).toBe(0)
    expect(timeline.overflowCount).toBe(0)
  })

  test("caps event rows and reports how many were hidden", () => {
    const timeline = buildTimeline(
      mission({
        createdAt: 0,
        decisions: Array.from({ length: 30 }, (_, index) => ({
          id: `dec_${index}`,
          question: `Question ${index}?`,
          askedAt: 1_000 + index * 1_000,
          status: "open" as const,
        })),
      }),
      { now: 40_000, maxEvents: 5 },
    )
    expect(timeline.events).toHaveLength(5)
    expect(timeline.eventsTruncated).toBe(26)
    // The origin survives; the hidden slice is the middle, not the beginning.
    expect(timeline.events[0]!.kind).toBe("delegated")
    expect(timeline.events.at(-1)!.decisionID).toBe("dec_29")
  })

  test("answers, notices and finals become events; only notices and the final wake main", () => {
    const timeline = buildTimeline(
      mission({
        state: "failed",
        decisions: [
          {
            id: "dec_1",
            question: "Ship it?",
            askedAt: 1_000,
            answeredAt: 2_000,
            status: "answered",
          },
        ],
        notices: [{ kind: "stalled", at: 3_000 }],
        final: { outcome: "failed", at: 4_000 },
      }),
      { now: 5_000 },
    )
    expect(timeline.events.map((event) => event.kind)).toEqual([
      "delegated",
      "decision-asked",
      "decision-answered",
      "stalled",
      "final",
    ])
    expect(timeline.events.filter((event) => event.wakeup).map((event) => event.kind)).toEqual([
      "decision-asked",
      "stalled",
      "final",
    ])
    expect(timeline.nowY).toBeUndefined()
  })

  test("overflow workers collapse into the extra column and are counted", () => {
    const orders = Array.from({ length: 6 }, (_, index) =>
      order(`b${index}`, "running", { startedAt: 1_000, createdAt: 1_000 }),
    )
    const timeline = buildTimeline(mission({ runs: [run("run_1", 1_000, orders)] }), { now: 10_000 })
    expect(timeline.overflowCount).toBe(3)
    expect(timeline.columns).toBe(4)
    expect(timeline.bars.filter((bar) => bar.overflow)).toHaveLength(3)
  })
})

describe("mission selection", () => {
  test("keeps an explicit selection while it exists", () => {
    const done = mission({ id: "done", state: "done", updatedAt: 30 })
    const running = mission({ id: "running", state: "running", updatedAt: 20 })
    expect(pickMission([done, running], "done")).toBe(done)
    expect(pickMission([done, running], "gone")).toBe(running)
  })

  test("prefers the newest active mission, else the newest mission", () => {
    const done = mission({ id: "done", state: "done", updatedAt: 30 })
    const stalled = mission({ id: "stalled", state: "stalled", updatedAt: 10 })
    expect(pickMission([done, stalled])).toBe(stalled)
    expect(pickMission([done])).toBe(done)
    expect(pickMission([])).toBeUndefined()
    expect(isActiveMission(done)).toBe(false)
    expect(isActiveMission(stalled)).toBe(true)
  })

  test("a pinned default does not move when a newer mission starts", () => {
    const done = mission({ id: "done", state: "done", updatedAt: 30 })
    const started = mission({ id: "started", state: "running", updatedAt: 40 })
    expect(pickPinnedMission([done], "done")).toBe(done)
    expect(pickPinnedMission([started, done], "done")).toBe(done)
    expect(pickPinnedMission([started], "done")).toBe(started)
    expect(pickPinnedMission([started, done], "done", "started")).toBe(started)
  })
})
