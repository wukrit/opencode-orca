import { describe, expect, test } from "bun:test"
import {
  REFRESH_LEADING_MS,
  createRunController,
  type RunClient,
  type TimerHandle,
} from "../src/gui/controller.ts"
import type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
  TimelineOrder,
} from "../src/gui/contract.ts"
import { buildTimeline, type TimelineEvent, type TimelineWorkerBar } from "../src/gui/timeline-model.ts"
import { buildAllMissions } from "../src/gui/all-model.ts"

// Bun resolves `node` conditions to Solid's server build; the panel runs the
// browser build, so these tests use the same one Vite bundles.
const { createRoot } = (await import("solid-js/dist/solid.js" as string)) as typeof import("solid-js")
const { createStore, reconcile } = (await import("solid-js/store/dist/store.js" as string)) as typeof import("solid-js/store")

const NOW = 1_762_000_000_000

function order(id: string, at: number, stage: TimelineOrder["stage"] = "verified"): TimelineOrder {
  return {
    id,
    goal: `worker ${id}`,
    agent: "orca-builder",
    stage,
    createdAt: at,
    startedAt: at,
    ...(stage === "running" ? {} : { returnedAt: at + 60_000, verdict: "verified" as const }),
    childSessionID: `ses_${id}`,
    model: "opencode-go/deepseek-v4.1-flash",
    usage: { input: 1_000, output: 200, reasoning: 20, cacheRead: 4_000, cacheWrite: 100 },
    cost: 0.01,
    costSource: "host",
  }
}

/** Ten waves of five workers: 71 events, 50 bars, matching the harness fixture. */
function heavyMission(): MissionTimeline {
  const createdAt = NOW - 45 * 60_000
  return {
    id: "mis_heavy",
    goal: "Rebuild the Orca Run panel into independently scrolling regions",
    state: "running",
    coordinatorSessionID: "ses_coord_heavy",
    revision: "rev-1",
    createdAt,
    updatedAt: NOW,
    decisions: [],
    notices: [],
    totals: {
      usageKnown: 10,
      usageUnknown: 0,
      costKnown: 10,
      costUnknown: 0,
      costEstimated: 0,
      costListPrice: 0,
    },
    total: { cost: 0.5, includesCoordinator: false, estimated: false, listPrice: false, partial: false },
    runs: Array.from({ length: 10 }, (_, runIndex) => {
      const runAt = createdAt + (runIndex + 1) * 3 * 60_000
      const last = runIndex === 9
      return {
        id: `run_${runIndex}`,
        createdAt: runAt,
        ...(last ? {} : { verifiedAt: runAt + 2 * 60_000, verdict: "verified" as const }),
        orders: Array.from({ length: 5 }, (_, index) =>
          order(`O${runIndex}-${index}`, runAt + index * 10_000, last ? "running" : "verified"),
        ),
      }
    }),
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

describe("timeline model budget", () => {
  test("a ~70-event model builds well under a frame", () => {
    const mission = heavyMission()
    // Warm up the JIT.
    for (let index = 0; index < 20; index += 1) buildTimeline(mission)
    const times: number[] = []
    let model = buildTimeline(mission)
    for (let index = 0; index < 100; index += 1) {
      const start = performance.now()
      model = buildTimeline(mission)
      times.push(performance.now() - start)
    }
    expect(model.events.length).toBeGreaterThanOrEqual(60)
    expect(model.bars.length).toBeGreaterThanOrEqual(40)
    expect(median(times)).toBeLessThan(8)
  })

  test("20 missions and a 70-event timeline do not need virtualization", () => {
    const base = heavyMission()
    // Really build twenty models, one heavy and nineteen one-wave missions.
    const missions = Array.from({ length: 20 }, (_, index) =>
      index === 0
        ? base
        : {
            ...base,
            id: `mis_${index}`,
            goal: `mission ${index}`,
            runs: base.runs.slice(0, 1),
          },
    )
    const models = missions.map((mission) => buildTimeline(mission))
    expect(models).toHaveLength(20)
    expect(models[0]!.events.length).toBeGreaterThan(60)
    expect(models[0]!.events.length).toBeLessThan(200)
    expect(models[0]!.bars.length).toBeLessThan(200)
    expect(models[1]!.events.length).toBeGreaterThan(0)
  })
})

describe("reconcile budget", () => {
  test("reconciling 70 events and 50 bars keeps identity and stays under 8ms", () => {
    const mission = heavyMission()
    createRoot((dispose) => {
      const first = buildTimeline(mission)
      const [events, setEvents] = createStore<TimelineEvent[]>([])
      const [bars, setBars] = createStore<TimelineWorkerBar[]>([])
      setEvents(reconcile(first.events, { key: "id" }))
      setBars(reconcile(first.bars, { key: "id" }))
      const keptEvents = events.map((event) => event)
      const keptBars = bars.map((bar) => bar)

      const next = buildTimeline({
        ...mission,
        updatedAt: mission.updatedAt,
        runs: mission.runs.map((run) => ({
          ...run,
          orders: run.orders.map((item) =>
            item.id === "O4-2" ? { ...item, usage: { input: 90_000, output: 200, reasoning: 20, cacheRead: 4_000, cacheWrite: 100 } } : item,
          ),
        })),
      })

      const times: number[] = []
      for (let index = 0; index < 20; index += 1) {
        const start = performance.now()
        setEvents(reconcile(next.events, { key: "id" }))
        setBars(reconcile(next.bars, { key: "id" }))
        times.push(performance.now() - start)
      }
      expect(median(times)).toBeLessThan(8)
      expect(events.length).toBe(keptEvents.length)
      for (let index = 0; index < keptEvents.length; index += 1) {
        expect(events[index]).toBe(keptEvents[index])
      }
      for (let index = 0; index < keptBars.length; index += 1) {
        expect(bars[index]).toBe(keptBars[index])
      }
      expect(bars.find((bar) => bar.orderID === "O4-2")?.usage?.input).toBe(90_000)
      dispose()
    })
  })
})

class Clock {
  now = 0
  private nextID = 1
  private queue = new Map<number, { at: number; run: () => void }>()

  set = (run: () => void, ms: number): number => {
    const id = this.nextID++
    this.queue.set(id, { at: this.now + ms, run })
    return id
  }

  clear = (handle: TimerHandle): void => {
    this.queue.delete(handle as number)
  }

  advance(ms: number): void {
    const target = this.now + ms
    for (;;) {
      let dueID: number | undefined
      let due: { at: number; run: () => void } | undefined
      for (const [id, item] of this.queue) {
        if (item.at <= target && (due === undefined || item.at < due.at)) {
          dueID = id
          due = item
        }
      }
      if (due === undefined || dueID === undefined) break
      this.queue.delete(dueID)
      this.now = due.at
      due.run()
    }
    this.now = target
  }
}

function summary(revision: string): MissionSummary {
  return {
    id: "mis_heavy",
    goal: "heavy",
    state: "running",
    createdAt: 1,
    updatedAt: 2,
    revision,
  }
}

function detail(revision: string): MissionTimeline {
  return { ...heavyMission(), revision }
}

describe("controller budget", () => {
  test("a 50-event / 2s burst costs at most 5 list and 5 detail calls with 150ms fetches", async () => {
    const clock = new Clock()
    let listCalls = 0
    let detailCalls = 0
    let revision = 1
    const listStarts: number[] = []
    const listRevisions: number[] = []
    const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>([
      ["missionChanged", new Set()],
      ["changed", new Set()],
    ])
    const client: RunClient = {
      rpc() {
        return {
          missionList() {
            listCalls += 1
            listStarts.push(clock.now)
            return new Promise<MissionListOutput>((resolve) => {
              clock.set(() => {
                revision += 1
                listRevisions.push(revision)
                resolve({ missions: [summary(`r${revision}`)] })
              }, 150)
            })
          },
          missionDetail(input) {
            detailCalls += 1
            return new Promise<MissionDetailOutput>((resolve) => {
              clock.set(() => resolve({ mission: detail(`r${revision}`) }), 150)
            })
          },
          events: {
            on(event, handler) {
              listeners.get(event)!.add(handler)
              return () => listeners.get(event)!.delete(handler)
            },
          },
        }
      },
    }
    const controller = createRunController({
      getSession: () => ({ id: "ses_root", client }),
      now: () => clock.now,
      setTimer: clock.set,
      clearTimer: clock.clear,
    })
    const flush = async () => {
      for (let step = 0; step < 6; step += 1) await Promise.resolve()
    }
    controller.sync()
    for (let index = 0; index < 50; index += 1) {
      const event = index % 2 === 0 ? "missionChanged" : "changed"
      const data =
        event === "missionChanged"
          ? { mainSessionID: "ses_root", missionID: "mis_heavy" }
          : { rootSessionID: "ses_coord_heavy", runID: "run_1", revision: index }
      for (const listener of [...listeners.get(event)!]) listener({ data })
      clock.advance(40)
      await flush()
    }
    clock.advance(2_000)
    await flush()

    expect(listCalls).toBeLessThanOrEqual(5)
    expect(detailCalls).toBeLessThanOrEqual(5)
    expect(listCalls).toBeGreaterThanOrEqual(1)
    // No starvation: the last event (t=1960) is followed by a fetch that
    // starts after it, and the final published list is that response.
    expect(listStarts.some((at) => at > 49 * 40)).toBe(true)
    const lastRevision = listRevisions.at(-1)!
    expect(controller.state().missions[0]?.revision).toBe(`r${lastRevision}`)
    controller.dispose()
  })

  test("hidden panels spend nothing and refresh once when shown", async () => {
    const clock = new Clock()
    let listCalls = 0
    let detailCalls = 0
    const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>([
      ["missionChanged", new Set()],
      ["changed", new Set()],
    ])
    const client: RunClient = {
      rpc() {
        return {
          missionList() {
            listCalls += 1
            return Promise.resolve({ missions: [summary("r1")] })
          },
          missionDetail() {
            detailCalls += 1
            return Promise.resolve({ mission: detail("r1") })
          },
          events: {
            on(event, handler) {
              listeners.get(event)!.add(handler)
              return () => listeners.get(event)!.delete(handler)
            },
          },
        }
      },
    }
    const controller = createRunController({
      getSession: () => ({ id: "ses_root", client }),
      now: () => clock.now,
      setTimer: clock.set,
      clearTimer: clock.clear,
    })
    controller.setVisible(false)
    controller.sync()
    for (let index = 0; index < 20; index += 1) {
      for (const listener of [...listeners.get("missionChanged")!]) {
        listener({ data: { mainSessionID: "ses_root", missionID: "mis_heavy" } })
      }
      clock.advance(100)
    }
    expect(listCalls).toBe(0)
    expect(detailCalls).toBe(0)

    controller.setVisible(true)
    clock.advance(REFRESH_LEADING_MS)
    await Promise.resolve()
    await Promise.resolve()
    expect(listCalls).toBe(1)
    expect(detailCalls).toBe(1)
    controller.dispose()
  })
})

describe("All missions view budget", () => {
  function summary(index: number, state: MissionSummary["state"]): MissionSummary {
    return {
      id: `mis_all_${index}`,
      goal: `mission ${index}`,
      state,
      createdAt: NOW - (20 - index) * 60_000,
      updatedAt: NOW - 30_000,
      revision: `r${index}`,
      ...(state === "done"
        ? { final: { outcome: "verified" as const, at: NOW - 40_000 } }
        : {}),
    }
  }

  test("20 collapsed segments build well under a frame and keep row identity", () => {
    const missions = [
      summary(0, "running"),
      ...Array.from({ length: 19 }, (_, index) => summary(index + 1, "done")),
    ]
    const details = new Map([["mis_all_0", heavyMission()]])
    const times: number[] = []
    let model = buildAllMissions(missions, details, { now: NOW })
    for (let index = 0; index < 50; index += 1) {
      const start = performance.now()
      model = buildAllMissions(missions, details, { now: NOW })
      times.push(performance.now() - start)
    }
    expect(model.segments).toHaveLength(20)
    expect(model.segments.filter((segment) => segment.expanded)).toHaveLength(1)
    expect(model.segments.filter((segment) => !segment.timeline)).toHaveLength(19)
    expect(median(times)).toBeLessThan(8)
  })

  test("reconciling All segments by id keeps unchanged segment identity", () => {
    createRoot((dispose) => {
      const missions = [
        summary(0, "running"),
        ...Array.from({ length: 19 }, (_, index) => summary(index + 1, "done")),
      ]
      const first = buildAllMissions(missions, new Map(), { now: NOW })
      const [segments, setSegments] = createStore(first.segments)
      const kept = segments.map((segment) => segment)
      const changed = missions.map((mission, index) =>
        index === 5 ? { ...mission, goal: "changed goal", updatedAt: mission.updatedAt + 1 } : mission,
      )
      const second = buildAllMissions(changed, new Map(), { now: NOW })
      setSegments(reconcile(second.segments, { key: "id" }))
      for (let index = 0; index < segments.length; index += 1) {
        if (index === 5) continue
        expect(segments[index]).toBe(kept[index])
      }
      expect(segments[5]!.summary.goal).toBe("changed goal")
      dispose()
    })
  })

  test("an unrelated summary change keeps every unchanged segment object", () => {
    createRoot((dispose) => {
      const first = [
        summary(0, "running"),
        ...Array.from({ length: 19 }, (_, index) => summary(index + 1, "done")),
      ]
      const [rows, setRows] = createStore(first)
      const kept = rows.map((row) => row)
      setRows(
        reconcile(
          first.map((row, index) =>
            index === 7 ? { ...row, updatedAt: row.updatedAt + 1_000 } : { ...row },
          ),
          { key: "id" },
        ),
      )
      for (let index = 0; index < rows.length; index += 1) {
        if (index === 7) continue
        expect(rows[index]).toBe(kept[index])
      }
      dispose()
    })
  })
})
