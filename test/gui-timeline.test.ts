import { describe, expect, test } from "bun:test"
import type {
  MissionSummary,
  MissionTimeline,
  TimelineOrder,
  TimelineRun,
  TimelineUsage,
} from "../src/gui/contract.ts"
import {
  GUTTER_MAX_FRACTION,
  LANE_PITCH_CAP,
  LANE_PITCH_FLOOR,
  MAX_WORKER_COLUMNS,
  agentRole,
  buildTimeScale,
  buildTimeline,
  canOpenWorker,
  dispatchRoles,
  gutterFraction,
  isActiveMission,
  isWakeup,
  laneHeaders,
  lanePitch,
  laneRailX,
  overflowBadgeLeft,
  overflowBadgeWidth,
  packWorkerColumns,
  pickMission,
  pickPinnedMission,
  timelineLayout,
  wakeupConnector,
  workerBarLeft,
  workerOutcome,
} from "../src/gui/timeline-model.ts"
import {
  ALL_GUTTER_MAX_FRACTION,
  ALL_WORKER_COLUMNS,
  COLLAPSED_SEGMENT_PX,
  EXPANDED_MIN_PX,
  MAX_MISSION_LANES,
  allMissionLaneLayout,
  allMissionsLayout,
  assignMissionLanes,
  buildAllMissions,
  defaultMissionExpanded,
  missionOutcome,
  followScrollTop,
  isNearEnd,
  nextMissionExpansion,
  orderMissionSummaries,
  resolveMissionExpanded,
} from "../src/gui/all-model.ts"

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
    totals: {
      usageKnown: 0,
      usageUnknown: 0,
      costKnown: 0,
      costUnknown: 0,
      costEstimated: 0,
      costListPrice: 0,
    },
    total: { includesCoordinator: false, estimated: false, listPrice: false, partial: true },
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

describe("timeline rails", () => {
  test("lane pitch has a 20px sidebar floor and a 34px wide-panel cap", () => {
    expect(lanePitch(260)).toBe(LANE_PITCH_FLOOR)
    expect(lanePitch(320)).toBeCloseTo(22.4, 5)
    expect(lanePitch(640)).toBe(LANE_PITCH_CAP)
    expect(lanePitch(Number.NaN)).toBe(LANE_PITCH_FLOOR)
    expect(LANE_PITCH_FLOOR).toBe(20)
    expect(LANE_PITCH_CAP).toBe(34)
  })

  test("rails are separated by the pitch and nodes and bars are readable", () => {
    for (const width of [260, 320, 640]) {
      const layout = timelineLayout(width, 3)
      expect(layout.coordinatorX - layout.mainX).toBeCloseTo(layout.lanePitch, 5)
      expect(layout.workersX - layout.coordinatorX).toBeCloseTo(layout.lanePitch, 5)
      expect(laneRailX(layout, "main")).toBe(layout.mainX)
      expect(laneRailX(layout, "coordinator")).toBe(layout.coordinatorX)
      expect(laneRailX(layout, "workers")).toBe(layout.workersX)
      expect(layout.railWidths.main).toBe(2)
      expect(layout.railWidths.coordinator).toBe(3)
      expect(layout.railWidths.workers).toBeLessThanOrEqual(3)
      expect(layout.nodeSize).toBeGreaterThanOrEqual(14)
      expect(layout.nodeSize).toBeLessThanOrEqual(16)
      expect(layout.wakeNodeSize).toBeLessThanOrEqual(layout.nodeSize)
      expect(layout.barWidth).toBeGreaterThanOrEqual(10)
      expect(layout.barWidth).toBeLessThanOrEqual(12)
      expect(layout.barStep - layout.barWidth).toBeGreaterThanOrEqual(3)
    }
    expect(timelineLayout(640, 3).lanePitch).toBeGreaterThanOrEqual(28)
    expect(timelineLayout(260, 3).lanePitch).toBeGreaterThanOrEqual(20)
  })

  test("the wake-up arrowhead fits between both node boxes at every width", () => {
    for (const width of [260, 320, 640]) {
      const layout = timelineLayout(width, 1)
      const connector = wakeupConnector(layout)
      const mainNode = {
        left: layout.mainX - layout.wakeNodeSize / 2,
        right: layout.mainX + layout.wakeNodeSize / 2,
      }
      const coordinatorNode = {
        left: layout.coordinatorX - layout.nodeSize / 2,
        right: layout.coordinatorX + layout.nodeSize / 2,
      }
      expect(connector.arrowWidth).toBeGreaterThanOrEqual(6)
      expect(connector.arrowWidth).toBeLessThanOrEqual(8)
      expect(connector.arrowLeft).toBeCloseTo(mainNode.right + 1, 5)
      expect(connector.arrowLeft + connector.arrowWidth).toBeLessThanOrEqual(
        coordinatorNode.left + 0.001,
      )
      expect(connector.lineWidth).toBeGreaterThanOrEqual(3)
      expect(connector.lineLeft + connector.lineWidth).toBeLessThanOrEqual(
        coordinatorNode.left + 0.001,
      )
    }
  })

  test("the '+N' badge stays clear of the label gutter", () => {
    for (const width of [260, 320, 640]) {
      const layout = timelineLayout(width, 4)
      for (const count of [1, 12, 99]) {
        const left = overflowBadgeLeft(layout, count)
        const right = left + overflowBadgeWidth(count) / 2
        expect(right).toBeLessThanOrEqual(layout.labelLeft - 6 + 0.001)
        expect(left).toBeGreaterThan(0)
      }
    }
  })

  test("a single bar is centred and parallel sub-columns never overlap", () => {
    for (const width of [260, 320, 640]) {
      const single = timelineLayout(width, 1)
      expect(workerBarLeft(single, 0) + single.barWidth / 2).toBeCloseTo(single.workersX, 5)

      const three = timelineLayout(width, 3)
      const bars = [0, 1, 2].map((column) => ({
        left: workerBarLeft(three, column),
        right: workerBarLeft(three, column) + three.barWidth,
      }))
      expect(bars[0]!.right).toBeLessThan(bars[1]!.left)
      expect(bars[1]!.right).toBeLessThan(bars[2]!.left)
      expect(bars[0]!.left).toBeGreaterThan(three.coordinatorX)
      expect(three.workerLaneLeft).toBeGreaterThan(three.coordinatorX)
      expect(bars[2]!.right).toBeLessThanOrEqual(three.workerLaneRight)
      expect(three.workerLaneWidth).toBeGreaterThan(single.workerLaneWidth)
      expect(three.workerColumns).toBe(3)
    }
  })

  test("the workers lane widens only to the cap plus the '+N' column", () => {
    const overflow = timelineLayout(260, 4)
    expect(overflow.workerColumns).toBe(MAX_WORKER_COLUMNS + 1)
    const tooMany = timelineLayout(260, 12)
    expect(tooMany.workerColumns).toBe(MAX_WORKER_COLUMNS + 1)
    expect(tooMany.workerLaneWidth).toBe(overflow.workerLaneWidth)
  })

  test("the rail plus label gutter stays a modest share of the panel", () => {
    for (const width of [260, 320, 640]) {
      const layout = timelineLayout(width, 4)
      expect(layout.labelLeft).toBeGreaterThan(layout.workerLaneRight)
      expect(gutterFraction(layout)).toBeLessThanOrEqual(GUTTER_MAX_FRACTION)
    }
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
    expect(idle.waits[0]!.labelY!).toBeGreaterThanOrEqual(idle.waits[0]!.startY)
    expect(idle.waits[0]!.labelY!).toBeLessThanOrEqual(idle.waits[0]!.endY)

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
      if (wait.labelY === undefined) continue
      for (const event of onWorkers.events) {
        // 14px event labels and 13px captions need a full line of clearance.
        expect(Math.abs(event.y - wait.labelY)).toBeGreaterThanOrEqual(16)
      }
    }

    // A real wait can still be too short to fit a caption line: keep the
    // inference and screen-reader text, omit only the visual caption.
    const tight = buildTimeline(
      mission({
        decisions: [{ id: "dec_1", question: "Ship it?", askedAt: 20_000, status: "open" }],
      }),
      { now: 30_000 },
    )
    const tightWait = tight.waits.find((wait) => wait.durationMs === 20_000)
    expect(tightWait).toBeDefined()
    expect(tightWait!.labelY).toBeUndefined()

    // A done-style gap of about 64px and minutes of wall time has plenty of
    // room, so its caption must survive the clearance rule.
    const roomy = buildTimeline(
      mission({
        decisions: [
          { id: "dec_1", question: "Ship it?", askedAt: 3 * 60_000, status: "open" },
        ],
      }),
      { now: 4 * 60_000 },
    )
    const roomyWait = roomy.waits.find((wait) => wait.durationMs === 3 * 60_000)
    expect(roomyWait).toBeDefined()
    expect(roomyWait!.labelY).toBeDefined()
    expect(roomyWait!.endY - roomyWait!.startY).toBeGreaterThanOrEqual(32)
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

describe("reviewed and fan-out runs", () => {
  test("a reviewed run gets a reviewed coordinator event, not unverified", () => {
    const timeline = buildTimeline(
      mission({
        runs: [
          run(
            "run_1",
            1_000,
            [
              order("r1", "returned", {
                reportOnly: true,
                verdict: "reviewed",
                startedAt: 2_000,
                returnedAt: 5_000,
              }),
            ],
            { verdict: "reviewed", verifiedAt: 6_000 },
          ),
        ],
      }),
      { now: 10_000 },
    )
    const verify = timeline.events.find((event) => event.kind === "verify")!
    expect(verify.verdict).toBe("reviewed")
    expect(verify.lane).toBe("coordinator")
    expect(verify.wakeup).toBe(false)
    expect(verify.fanout).toBeUndefined()
  })

  test("report-only worker bars read as Reviewed or Report, never Unverified", () => {
    const timeline = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [
            order("reviewed", "returned", {
              reportOnly: true,
              verdict: "reviewed",
              startedAt: 2_000,
              returnedAt: 5_000,
            }),
            order("awaiting", "returned", {
              reportOnly: true,
              startedAt: 2_000,
              returnedAt: 5_000,
            }),
            order("malformed", "returned", {
              reportOnly: true,
              verdict: "unverified",
              startedAt: 2_000,
              returnedAt: 5_000,
            }),
            order("returned", "returned", { startedAt: 2_000, returnedAt: 5_000 }),
            order("verified", "verified", {
              startedAt: 2_000,
              returnedAt: 5_000,
              verdict: "verified",
            }),
          ]),
        ],
      }),
      { now: 10_000 },
    )
    const byID = new Map(timeline.bars.map((bar) => [bar.orderID, bar]))
    expect(workerOutcome(byID.get("reviewed")!)).toBe("reviewed")
    expect(workerOutcome(byID.get("awaiting")!)).toBe("report")
    // A malformed report recorded as unverified is not awaiting review.
    expect(workerOutcome(byID.get("malformed")!)).toBe("returned")
    expect(byID.get("malformed")!.verdict).toBe("unverified")
    expect(workerOutcome(byID.get("returned")!)).toBe("returned")
    expect(workerOutcome(byID.get("verified")!)).toBe("verified")
    expect(byID.get("reviewed")!.verdict).toBe("reviewed")
    expect(byID.get("awaiting")!.reportOnly).toBe(true)
    // A run without proof evidence still produces no verify event.
    expect(timeline.events.some((event) => event.kind === "verify")).toBe(false)
  })

  test("a fan-out run is its own event and never unverified proof", () => {
    const timeline = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [
            order("f1", "returned", { startedAt: 2_000, returnedAt: 5_000 }),
            order("f2", "running", { startedAt: 2_000 }),
          ], { fanout: true }),
        ],
      }),
      { now: 10_000 },
    )
    const verify = timeline.events.find((event) => event.kind === "verify")!
    expect(verify.fanout).toBe(true)
    expect(verify.verdict).toBeUndefined()
    expect(timeline.events.some((event) => event.verdict === "unverified")).toBe(false)

    const reviewed = buildTimeline(
      mission({
        runs: [
          run("run_1", 1_000, [order("f1", "returned", { returnedAt: 5_000 })], {
            fanout: true,
            verdict: "reviewed",
            verifiedAt: 6_000,
          }),
        ],
      }),
      { now: 10_000 },
    )
    expect(reviewed.events.find((event) => event.kind === "verify")!.verdict).toBe("reviewed")
  })

  test("stale still wins over a stored reviewed verdict", () => {
    expect(
      workerOutcome({ stale: true, status: "returned", verdict: "reviewed", reportOnly: true }),
    ).toBe("stale")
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

describe("render keys", () => {
  test("returned events carry the packed sub-column of their own bar", () => {
    const both = [
      order("A", "returned", { createdAt: 1, startedAt: 1_000, returnedAt: 2_000 }),
      order("B", "returned", { createdAt: 1, startedAt: 1_000, returnedAt: 2_000 }),
    ]
    const model = buildTimeline(
      mission({
        runs: [run("run_1", 1, both)],
      }),
    )
    const bars = new Map(model.bars.map((bar) => [bar.orderID, bar]))
    const returned = model.events.filter((event) => event.kind === "returned")
    expect(returned).toHaveLength(2)
    for (const event of returned) {
      expect(event.nodeColumn).toBe(bars.get(event.orderID!)!.column)
    }
    // Different columns, so the nodes do not stack on one another.
    expect(new Set(returned.map((event) => event.nodeColumn)).size).toBe(2)
  })

  test("waits have stable, unique keys for keyed rendering", () => {
    const model = buildTimeline(
      mission({
        createdAt: 0,
        updatedAt: 200_000,
        runs: [
          run("run_1", 1, [order("A", "verified", { createdAt: 1, startedAt: 1, returnedAt: 2_000 })], {
            verifiedAt: 2_000,
            verdict: "verified",
          }),
          run("run_2", 150_000, [order("B", "verified", { createdAt: 150_000, startedAt: 150_000, returnedAt: 151_000 })], {
            verifiedAt: 151_000,
            verdict: "verified",
          }),
        ],
      }),
    )
    expect(model.waits.length).toBeGreaterThan(0)
    for (const wait of model.waits) {
      expect(wait.id).toStartWith("wait:")
    }
    expect(new Set(model.waits.map((wait) => wait.id)).size).toBe(model.waits.length)
  })
})

describe("All missions view model", () => {
  const at = 1_700_000_000_000
  function summary(
    id: string,
    createdAt: number,
    state: MissionSummary["state"] = "done",
    extra: Partial<MissionSummary> = {},
  ): MissionSummary {
    return {
      id,
      goal: `mission ${id}`,
      state,
      createdAt,
      updatedAt: createdAt + 60_000,
      revision: `rev-${id}`,
      ...extra,
    }
  }

  test("orders segments strictly by createdAt, tie by id", () => {
    const rows = [
      summary("newest-done", at + 200_000),
      summary("running-old", at + 100_000, "running"),
      summary("oldest-done", at + 50_000),
      summary("stalled", at + 150_000, "stalled"),
      summary("b-tie", at + 120_000),
      summary("a-tie", at + 120_000),
    ]
    expect(orderMissionSummaries(rows).map((mission) => mission.id)).toEqual([
      "oldest-done",
      "running-old",
      "a-tie",
      "b-tie",
      "stalled",
      "newest-done",
    ])
  })

  test("overlapping missions take separate lanes; the cap and +N stay stable", () => {
    const rows = Array.from({ length: 5 }, (_, index) =>
      summary(`overlap-${index}`, at, "running", {
        updatedAt: at + 100_000,
      }),
    )
    const assigned = assignMissionLanes(rows, at + 120_000)
    expect(assigned.lanes).toEqual([0, 1, 2, 2, 2])
    expect(assigned.overflow).toEqual([false, false, false, true, true])
    expect(assigned.overflowCount).toBe(2)
    expect(assigned.laneCount).toBe(3)
    expect(MAX_MISSION_LANES).toBe(3)
  })

  test("a lane is reused only after the previous segment ended", () => {
    const rows = [
      summary("a", at),
      summary("b", at + 90_000),
      summary("c", at + 30_000),
    ]
    const assigned = assignMissionLanes(rows, at + 200_000)
    expect(assigned.lanes).toEqual([0, 0, 1])
    expect(assigned.overflowCount).toBe(0)
  })

  test("finished missions collapse; active ones stay expanded; choices persist", () => {
    expect(defaultMissionExpanded("done")).toBe(false)
    expect(defaultMissionExpanded("failed")).toBe(false)
    expect(defaultMissionExpanded("running")).toBe(true)
    expect(defaultMissionExpanded("needs-decision")).toBe(true)
    expect(defaultMissionExpanded("stalled")).toBe(true)
    expect(resolveMissionExpanded("done", true)).toBe(true)
    expect(resolveMissionExpanded("done", undefined)).toBe(false)
    expect(resolveMissionExpanded("running", false)).toBe(true)
    expect(nextMissionExpansion("done", undefined)).toBe(true)
    expect(nextMissionExpansion("done", true)).toBe(false)
    expect(nextMissionExpansion("running", undefined)).toBeUndefined()
  })

  test("follow only moves the viewport when the human is at the end", () => {
    expect(isNearEnd(900, 1_000, 100, 24)).toBe(true)
    expect(isNearEnd(850, 1_000, 100, 24)).toBe(false)
    expect(followScrollTop(true, 1_000, 100)).toBe(900)
    expect(followScrollTop(false, 1_000, 100)).toBeUndefined()
  })

  test("a collapsed finished segment uses the summary and never builds rails", () => {
    const model = buildAllMissions(
      [summary("done", at, "done", { final: { outcome: "verified", at: at + 60_000 } })],
      new Map(),
      { now: at + 120_000 },
    )
    const segment = model.segments[0]!
    expect(segment.expanded).toBe(false)
    expect(segment.timeline).toBeUndefined()
    expect(segment.events.map((event) => event.kind)).toEqual(["final"])
    expect(model.height).toBeGreaterThan(0)
    expect(model.nowY).toBe(model.height)
    expect(model.stateCounts.done).toBe(1)
  })

  test("an expanded active segment keeps its start order and builds rails", () => {
    const active = mission({
      id: "running",
      state: "running",
      createdAt: at,
      updatedAt: at + 60_000,
      runs: [run("run_1", at + 1_000, [order("a", "running", { startedAt: at + 1_000 })])],
    })
    const model = buildAllMissions(
      [
        summary("done", at + 10_000, "done"),
        summary("running", at, "running"),
      ],
      new Map([["running", active]]),
      { now: at + 120_000 },
    )
    expect(model.segments.map((segment) => segment.summary.id)).toEqual(["running", "done"])
    const expanded = model.segments[0]!
    expect(expanded.expanded).toBe(true)
    expect(expanded.timeline).toBeDefined()
    expect(expanded.timeline!.bars).toHaveLength(1)
    expect(expanded.height).toBeGreaterThan(COLLAPSED_SEGMENT_PX)
  })

  test("outcome precedence is failed, verified, reviewed, unverified", () => {
    const base = summary("precedence", at, "done", {
      final: { outcome: "verified", at: at + 60_000 },
    })
    expect(missionOutcome(base, undefined)).toBe("verified")
    expect(missionOutcome({ ...base, reviewed: true }, undefined)).toBe("verified")
    expect(
      missionOutcome(
        { ...base, final: { outcome: "failed", at: at + 60_000 }, reviewed: true },
        undefined,
      ),
    ).toBe("failed")
    expect(
      missionOutcome(
        { ...base, final: { outcome: "unverified", at: at + 60_000 }, reviewed: true },
        undefined,
      ),
    ).toBe("reviewed")
    expect(
      missionOutcome(
        { ...base, final: { outcome: "unverified", at: at + 60_000 } },
        undefined,
      ),
    ).toBe("unverified")
    expect(missionOutcome({ ...base, final: undefined }, undefined)).toBeUndefined()
  })

  test("an expanded segment reserves rail height before its detail arrives", () => {
    const model = buildAllMissions(
      [summary("running", at, "running")],
      new Map(),
      { now: at + 120_000, expanded: new Map([["running", true]]) },
    )
    const segment = model.segments[0]!
    expect(segment.expanded).toBe(true)
    expect(segment.timeline).toBeUndefined()
    expect(segment.height).toBeGreaterThanOrEqual(EXPANDED_MIN_PX)
    expect(model.height).toBeGreaterThanOrEqual(EXPANDED_MIN_PX)
  })

  test("the lane layout keeps the label gutter inside its documented share", () => {
    for (const width of [260, 320, 640]) {
      for (let lanes = 1; lanes <= MAX_MISSION_LANES; lanes += 1) {
        const layout = allMissionsLayout(width, lanes - 1)
        expect(layout.labelLeft).toBeGreaterThan(0)
        expect(layout.labelLeft / layout.width).toBeLessThanOrEqual(
          ALL_GUTTER_MAX_FRACTION + 0.001,
        )
        expect(layout.coordinatorX).toBeGreaterThan(layout.mainX)
      }
    }
  })

  test("the shared layout keeps the three base lanes exactly where the single view puts them", () => {
    for (const width of [260, 320, 480, 640]) {
      const single = timelineLayout(width, ALL_WORKER_COLUMNS)
      for (let lanes = 1; lanes <= MAX_MISSION_LANES; lanes += 1) {
        const shared = allMissionsLayout(width, lanes - 1)
        expect(shared.mainX).toBe(single.mainX)
        expect(shared.coordinatorX).toBe(single.coordinatorX)
        expect(shared.workersX).toBe(single.workersX)
        expect(shared.nodeSize).toBe(single.nodeSize)
        expect(shared.lanePitch).toBe(single.lanePitch)
        expect(shared.railWidths).toEqual(single.railWidths)
        expect(shared.laneX[0]).toBe(single.coordinatorX)
      }
    }
  })

  test("extra parallel lanes sit right of the shared workers track and never move it", () => {
    for (const width of [260, 320, 640]) {
      const layout = allMissionsLayout(width, MAX_MISSION_LANES - 1)
      expect(layout.laneCount).toBe(MAX_MISSION_LANES)
      expect(layout.laneX).toHaveLength(MAX_MISSION_LANES)
      for (let index = 1; index < layout.laneX.length; index += 1) {
        expect(layout.laneX[index]!).toBeGreaterThan(layout.workerLaneRight)
        if (index >= 2) {
          expect(layout.laneX[index]! - layout.laneX[index - 1]!).toBeCloseTo(
            layout.lanePitch,
            5,
          )
        }
      }
      expect(layout.labelLeft).toBeGreaterThan(layout.laneX[layout.laneX.length - 1]!)
    }
  })

  test("rail positions never depend on one mission's worker sub-column count", () => {
    for (const width of [260, 320, 640]) {
      const one = allMissionsLayout(width, 0, 1)
      const four = allMissionsLayout(width, 0, ALL_WORKER_COLUMNS)
      for (const key of ["mainX", "coordinatorX", "workersX", "nodeSize", "wakeNodeSize", "lanePitch"] as const) {
        expect(four[key]).toBe(one[key])
      }
      expect(four.railWidths).toEqual(one.railWidths)
      // Only the reserved worker band and the text column may grow.
      expect(four.labelLeft).toBeGreaterThan(one.labelLeft)
    }
  })

  test("one layout serves every segment at the same lane positions and text column", () => {
    const layout = allMissionsLayout(320, MAX_MISSION_LANES - 1)
    for (let lane = 0; lane < MAX_MISSION_LANES; lane += 1) {
      const projected = allMissionLaneLayout(layout, lane)
      expect(projected.coordinatorX).toBe(layout.laneX[lane]!)
      expect(projected.mainX).toBe(layout.mainX)
      expect(projected.workersX).toBe(layout.workersX)
      expect(projected.labelLeft).toBe(layout.labelLeft)
      expect(projected.workerLaneLeft).toBe(layout.workerLaneLeft)
      expect(projected.barWidth).toBe(layout.barWidth)
      expect(projected.nodeSize).toBe(layout.nodeSize)
    }
  })

  test("the reserved worker band fits three parallel workers and shares its last column with overflow", () => {
    for (const width of [260, 320, 640]) {
      const layout = allMissionsLayout(width, 0)
      expect(layout.workerColumns).toBe(ALL_WORKER_COLUMNS)
      // Three parallel workers sit inside the track; extra columns clamp into
      // the last visible one, exactly like the single view when it runs out.
      const lastLeft = workerBarLeft(layout, ALL_WORKER_COLUMNS - 1)
      expect(lastLeft + layout.barWidth).toBeLessThanOrEqual(layout.workerLaneRight)
      expect(workerBarLeft(layout, ALL_WORKER_COLUMNS)).toBe(lastLeft)
      expect(layout.labelLeft).toBeGreaterThan(layout.workerLaneRight)
    }
  })
})
