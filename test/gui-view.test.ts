import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
// Bun resolves `node` conditions to Solid's server build, where stores do not
// preserve object identity. The panel runs in the browser, so the tests use the
// same browser build Vite bundles.
const { createRoot } = (await import("solid-js/dist/solid.js" as string)) as typeof import("solid-js")
const { createStore, reconcile } = (await import("solid-js/store/dist/store.js" as string)) as typeof import("solid-js/store")
import {
  AGENT_ROLES,
  buildTimeline,
  pickMissionSummary,
  type TimelineEvent,
  type TimelineWorkerBar,
} from "../src/gui/timeline-model.ts"
import {
  missionsCapPx,
  missionsMinPx,
  timelineMinPx,
  workerDetailsCapPx,
} from "../src/gui/layout.ts"
import {
  formatCoordinatorCost,
  formatCostValue,
  formatDuration,
  formatMissionTotalCost,
  formatOrderCost,
  formatOrderCostLabel,
  formatTokenValue,
  formatTokens,
  formatUsage,
  shortModel,
  summarizeCost,
  truncateMiddle,
} from "../src/gui/format.ts"
import type {
  MissionSummary as Summary,
  MissionTimeline,
  TimelineCoordinator,
  TimelineTotal,
} from "../src/gui/contract.ts"

const t = (key: string, params: Record<string, string | number | boolean> = {}) => {
  const messages: Record<string, string> = {
    "cost.unknown": "cost unknown",
    "cost.unknownValue": "unknown",
    "cost.approx": "~{{value}}",
    "cost.estimated": "est.",
    "cost.estimatedLong": "estimated",
    "cost.listPrice": "estimated (list price)",
    "cost.workersOnly": "workers only",
    "cost.inclCoordinator": "incl. coordinator",
    "cost.partial": "partial",
  }
  return (messages[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    String(params[name] ?? ""),
  )
}

function total(overrides: Partial<TimelineTotal> = {}): TimelineTotal {
  return { includesCoordinator: false, estimated: false, listPrice: false, partial: false, ...overrides }
}

function coordinator(overrides: Partial<TimelineCoordinator> = {}): TimelineCoordinator {
  return { ...overrides }
}

function totals(overrides: Partial<Parameters<typeof summarizeCost>[0]> = {}) {
  return {
    usageKnown: 0,
    usageUnknown: 0,
    costKnown: 0,
    costUnknown: 0,
    costEstimated: 0,
    costListPrice: 0,
    ...overrides,
  }
}

describe("formatTokenValue", () => {
  test("distinguishes a real zero from unknown", () => {
    expect(formatTokenValue(0)).toBe("0")
    expect(formatTokenValue()).toBeUndefined()
    expect(formatTokenValue(-1)).toBeUndefined()
    expect(formatTokenValue(Number.NaN)).toBeUndefined()
    expect(formatTokenValue(Number.POSITIVE_INFINITY)).toBeUndefined()
  })

  test("uses a compact unit-free count", () => {
    expect(formatTokenValue(1)).toBe("1")
    expect(formatTokenValue(999)).toBe("999")
    expect(formatTokenValue(1_000)).toBe("1k")
    expect(formatTokenValue(1_234)).toBe("1.2k")
    expect(formatTokenValue(12_345)).toBe("12k")
    expect(formatTokenValue(999_499)).toBe("999k")
    expect(formatTokenValue(999_500)).toBe("1M")
    expect(formatTokenValue(1_500_000)).toBe("1.5M")
  })
})

describe("formatTokens", () => {
  test("names the unit and keeps unknown separate", () => {
    expect(formatTokens()).toBeUndefined()
    expect(formatTokens(0)).toBe("0 tokens")
    expect(formatTokens(1)).toBe("1 token")
    expect(formatTokens(1_234)).toBe("1.2k tokens")
  })
})

describe("formatUsage", () => {
  test("keeps fresh input, output, reasoning and cached reads separate", () => {
    expect(
      formatUsage({ input: 1_000, output: 0, reasoning: 5, cacheRead: 2_000, cacheWrite: 0 }),
    ).toEqual({
      input: "1k",
      output: "0",
      reasoning: "5",
      cacheRead: "2k",
      cacheWrite: "0",
    })
  })

  test("does not invent missing parts", () => {
    expect(formatUsage()).toBeUndefined()
    expect(formatUsage({ input: 2, output: 3, reasoning: 0, cacheRead: 7, cacheWrite: 0 })).toEqual({
      input: "2",
      output: "3",
      reasoning: "0",
      cacheRead: "7",
      cacheWrite: "0",
    })
  })
})

describe("formatDuration", () => {
  test("rounds to whole units and never claims sub-second precision", () => {
    expect(formatDuration()).toBeUndefined()
    expect(formatDuration(-1)).toBeUndefined()
    expect(formatDuration(0)).toBe("0s")
    expect(formatDuration(500)).toBe("<1s")
    expect(formatDuration(1_000)).toBe("1s")
    expect(formatDuration(61_000)).toBe("1m 1s")
    expect(formatDuration(120_000)).toBe("2m")
    expect(formatDuration(3_661_000)).toBe("1h 1m")
    expect(formatDuration(90_000_000)).toBe("1d 1h")
  })
})

describe("shortModel", () => {
  test("drops the provider prefix and keeps absent models absent", () => {
    expect(shortModel("opencode-go/deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash")
    expect(shortModel("gpt-5")).toBe("gpt-5")
    expect(shortModel("/model")).toBe("model")
    expect(shortModel()).toBeUndefined()
    expect(shortModel("   ")).toBeUndefined()
  })
})

describe("cost", () => {
  test("formats a host or estimated worker cost and keeps unknown unknown", () => {
    expect(formatCostValue(0)).toBe("$0.00")
    expect(formatCostValue(0.001)).toBe("<$0.01")
    expect(formatCostValue(0.0432)).toBe("$0.04")
    expect(formatCostValue(12.5)).toBe("$12.50")
    expect(formatOrderCost(0, "host")).toEqual({ value: "$0.00", estimated: false })
    expect(formatOrderCost(0.0432, "estimated")).toEqual({ value: "$0.04", estimated: true })
    expect(formatOrderCost()).toBeUndefined()
  })

  test("a real zero plus an unknown worker stays both known and unknown", () => {
    expect(
      summarizeCost(totals({ cost: 0, costKnown: 1, costUnknown: 1 })),
    ).toEqual({
      known: true,
      estimated: false,
      unknown: true,
      value: "$0.00",
    })
  })

  test("a total with only unknown workers is unknown, never $0.00", () => {
    expect(summarizeCost(totals({ costUnknown: 3 }))).toEqual({
      known: false,
      estimated: false,
      unknown: true,
    })
  })

  test("reports known, estimated and partly unknown totals honestly", () => {
    expect(summarizeCost(totals({ cost: 0.04, costKnown: 1 }))).toEqual({
      known: true,
      estimated: false,
      unknown: false,
      value: "$0.04",
    })
    expect(summarizeCost(totals({ cost: 0.04, costKnown: 1, costUnknown: 1 }))).toEqual({
      known: true,
      estimated: false,
      unknown: true,
      value: "$0.04",
    })
    expect(
      summarizeCost(totals({ cost: 0.04, costKnown: 0, costEstimated: 1 })),
    ).toEqual({
      known: true,
      estimated: true,
      unknown: false,
      value: "$0.04",
    })
  })
})

describe("mission and coordinator cost copy", () => {
  test("host, estimated, list-price and unknown coordinator cost wording", () => {
    expect(formatCoordinatorCost(coordinator({ cost: 0.0432, costSource: "host" }), t)).toBe(
      "$0.04",
    )
    expect(
      formatCoordinatorCost(coordinator({ cost: 0.0432, costSource: "estimated" }), t),
    ).toBe("~$0.04 estimated")
    expect(
      formatCoordinatorCost(
        coordinator({ cost: 0.0432, costSource: "estimated", costBasis: "list-price" }),
        t,
      ),
    ).toBe("~$0.04 estimated (list price)")
    expect(
      formatCoordinatorCost(
        coordinator({ costReason: "coordinator session unreadable" }),
        t,
      ),
    ).toBe("unknown (coordinator session unreadable)")
    expect(formatCoordinatorCost(coordinator(), t)).toBe("unknown")
    expect(formatCoordinatorCost(undefined, t)).toBe("unknown")
  })

  test("a mission total says whether the coordinator is included", () => {
    expect(formatMissionTotalCost(total({ cost: 0.12, includesCoordinator: true }), t)).toBe(
      "$0.12 · incl. coordinator",
    )
    expect(formatMissionTotalCost(total({ cost: 0.12 }), t)).toBe("$0.12 · workers only")
    expect(
      formatMissionTotalCost(
        total({ cost: 0.12, includesCoordinator: true, estimated: true }),
        t,
      ),
    ).toBe("~$0.12 estimated · incl. coordinator")
    expect(
      formatMissionTotalCost(
        total({ cost: 0.12, includesCoordinator: true, estimated: true, listPrice: true }),
        t,
      ),
    ).toBe("~$0.12 estimated (list price) · incl. coordinator")
    expect(formatMissionTotalCost(total({ includesCoordinator: false }), t)).toBe(
      "cost unknown · workers only",
    )
    expect(
      formatMissionTotalCost(
        total({ cost: 0.12, includesCoordinator: true, partial: true }),
        t,
      ),
    ).toBe("$0.12 · incl. coordinator · partial")
  })

  test("a worker list-price estimate carries the same wording", () => {
    const cost = formatOrderCost(0.0432, "estimated", "list-price")
    expect(cost).toEqual({ value: "$0.04", estimated: true, listPrice: true })
    expect(formatOrderCostLabel(cost, t)).toBe("~$0.04 estimated (list price)")
    expect(formatOrderCostLabel(formatOrderCost(0.0432, "estimated"), t)).toBe("~$0.04 est.")
    expect(formatOrderCostLabel(formatOrderCost(0.0432, "host"), t)).toBe("$0.04")
  })
})

describe("truncateMiddle", () => {
  test("keeps both ends of a path and leaves a short value untouched", () => {
    expect(truncateMiddle("orca/a1b2c3d4", 40)).toBe("orca/a1b2c3d4")
    const path = "/home/user/.local/share/opencode/worktree/1234567890abcdef/orca-a1b2c3d4"
    const clipped = truncateMiddle(path, 32)
    expect(clipped).toHaveLength(32)
    expect(clipped).toContain("…")
    expect(clipped.startsWith("/home/")).toBe(true)
    expect(clipped.endsWith("orca-a1b2c3d4")).toBe(true)
    expect(truncateMiddle("abcdef", 2)).toBe("…")
  })
})

describe("agent role copy", () => {
  test("every named role has an English i18n key", () => {
    const source = readFileSync(new URL("../src/gui.tsx", import.meta.url), "utf8")
    for (const role of AGENT_ROLES) {
      expect(source).toContain(`"role.${role}"`)
    }
  })
})

describe("summary selection", () => {
  test("picks the explicit summary, then the newest active one", () => {
    const rows = [
      { id: "done", goal: "d", state: "done" as const, createdAt: 3, updatedAt: 3, revision: "r3" },
      { id: "running", goal: "r", state: "running" as const, createdAt: 2, updatedAt: 2, revision: "r2" },
      { id: "failed", goal: "f", state: "failed" as const, createdAt: 1, updatedAt: 1, revision: "r1" },
    ]
    expect(pickMissionSummary(rows, "failed")?.id).toBe("failed")
    expect(pickMissionSummary(rows)?.id).toBe("running")
    expect(pickMissionSummary(rows, "missing")?.id).toBe("running")
    expect(pickMissionSummary([])).toBeUndefined()
  })
})

describe("layout rules", () => {
  test("the missions cap is at most 30% and the timeline at least 50% at 480+", () => {
    for (const height of [480, 600, 800, 1300]) {
      expect(missionsCapPx(height)).toBeLessThanOrEqual(height * 0.3 + 0.001)
      expect(timelineMinPx(height)).toBeGreaterThanOrEqual(height * 0.5 - 0.001)
      expect(missionsCapPx(height)).toBeGreaterThanOrEqual(missionsMinPx(height))
    }
    expect(missionsCapPx(480)).toBeGreaterThanOrEqual(96)
    expect(timelineMinPx(480)).toBe(240)
    expect(missionsCapPx(800)).toBeLessThanOrEqual(240)
    expect(missionsCapPx(1300)).toBe(390)
  })

  test("short panels relax the timeline and keep heading plus two rows", () => {
    expect(timelineMinPx(360)).toBe(140)
    expect(missionsCapPx(360)).toBeGreaterThanOrEqual(80)
    // At the 330 floor the timeline still has a 112px minimum.
    expect(timelineMinPx(300)).toBe(112)
  })

  test("the expanded worker details stay within 22..100px", () => {
    for (const height of [360, 480, 800, 1300, 2000]) {
      const cap = workerDetailsCapPx(height)
      expect(cap).toBeGreaterThanOrEqual(22)
      expect(cap).toBeLessThanOrEqual(100)
    }
    expect(workerDetailsCapPx(480)).toBeGreaterThanOrEqual(22)
    expect(workerDetailsCapPx(800)).toBe(90)
    expect(workerDetailsCapPx(925)).toBe(100)
    expect(workerDetailsCapPx(1300)).toBe(100)
  })
})

describe("reconcile identity", () => {
  function identityMission(): MissionTimeline {
    const at = 1_700_000_000_000
    return {
      id: "mis_identity",
      goal: "Keep DOM nodes for unchanged rows",
      state: "running",
      coordinatorSessionID: "ses_coord_identity",
      createdAt: at,
      updatedAt: at,
      decisions: [],
      notices: [],
      totals: totals(),
      total: total(),
      runs: Array.from({ length: 4 }, (_, runIndex) => ({
        id: `run_${runIndex}`,
        createdAt: at + runIndex * 60_000,
        orders: Array.from({ length: 4 }, (_, index) => ({
          id: `O${runIndex}-${index}`,
          goal: `worker ${runIndex}-${index}`,
          agent: "orca-builder",
          stage: "verified" as const,
          createdAt: at + runIndex * 60_000,
          startedAt: at + runIndex * 60_000,
          returnedAt: at + runIndex * 60_000 + 30_000,
          usage: { input: 1_000, output: 200, reasoning: 20, cacheRead: 4_000, cacheWrite: 100 },
        })),
      })),
    }
  }

  test("unchanged mission rows keep their object identity after a list refresh", () => {
    createRoot((dispose) => {
      const first = [
        { id: "a", goal: "one", state: "done" as const, createdAt: 1, updatedAt: 1, revision: "r1" },
        { id: "b", goal: "two", state: "running" as const, createdAt: 2, updatedAt: 2, revision: "r2" },
      ]
      const [rows, setRows] = createStore(first)
      const kept = [rows[0], rows[1]]
      // A refresh sends fresh objects for both, but only b changed.
      setRows(
        reconcile(
          [
            { ...first[0]! },
            { ...first[1]!, goal: "two updated", updatedAt: 3 },
          ],
          { key: "id" },
        ),
      )
      expect(rows[0]).toBe(kept[0])
      expect(rows[1]).toBe(kept[1])
      expect(rows[1]!.goal).toBe("two updated")
      dispose()
    })
  })

  test("unchanged timeline events and bars keep their object identity", () => {
    createRoot((dispose) => {
      const mission = identityMission()
      const before = buildTimeline(mission)
      const [events, setEvents] = createStore<TimelineEvent[]>([])
      const [bars, setBars] = createStore<TimelineWorkerBar[]>([])
      setEvents(reconcile(before.events, { key: "id" }))
      setBars(reconcile(before.bars, { key: "id" }))
      const keptEvents = events.map((event) => event)
      const keptBars = bars.map((bar) => bar)

      // One order's usage changes; the timeline model is rebuilt, but events
      // and the other bars are unchanged.
      const changed: MissionTimeline = {
        ...mission,
        updatedAt: mission.updatedAt + 1_000,
        runs: mission.runs.map((entry, runIndex) => ({
          ...entry,
          orders: entry.orders.map((order, index) =>
            runIndex === 1 && index === 2
              ? { ...order, usage: { input: 99_000, output: 2_000, reasoning: 20, cacheRead: 4_000, cacheWrite: 100 } }
              : order,
          ),
        })),
      }
      const after = buildTimeline(changed)
      setEvents(reconcile(after.events, { key: "id" }))
      setBars(reconcile(after.bars, { key: "id" }))

      for (let index = 0; index < keptEvents.length; index += 1) {
        expect(events[index]).toBe(keptEvents[index])
      }
      for (let index = 0; index < keptBars.length; index += 1) {
        // reconcile patches the changed bar in place; every bar keeps identity.
        expect(bars[index]).toBe(keptBars[index])
      }
      const changedBar = bars.find((bar) => bar.runID === "run_1" && bar.orderID === "O1-2")
      expect(changedBar?.usage?.input).toBe(99_000)
      dispose()
    })
  })
})
