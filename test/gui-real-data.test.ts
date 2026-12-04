import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  buildAllMissions,
  missionRailsTimeline,
  type AllMissionSegment,
} from "../src/gui/all-model.ts"
import { buildTimeline } from "../src/gui/timeline-model.ts"
import {
  REAL_NOW,
  activeSummaries,
  realDetail,
  realSparseListOutput,
  realSparseSummaries,
} from "./fixtures/gui-real.ts"

/** The live `missionList` shape: 18 done, 1 failed, none active, sparse fields. */
describe("real sparse mission list", () => {
  test("has only the missions key and the live counts", () => {
    const output = realSparseListOutput()
    expect(Object.keys(output)).toEqual(["missions"])
    expect(output.missions).toHaveLength(19)
    expect(output.missions.filter((mission) => mission.state === "done")).toHaveLength(18)
    expect(output.missions.filter((mission) => mission.state === "failed")).toHaveLength(1)
    expect(output.missions.filter((mission) => mission.state === "running")).toHaveLength(0)
  })

  test("keeps optional fields sparse and the failed mission final-less", () => {
    const missions = realSparseSummaries()
    expect(missions.some((mission) => mission.total !== undefined)).toBe(false)
    expect(missions.some((mission) => mission.workerCount !== undefined)).toBe(true)
    expect(missions.some((mission) => mission.reviewed !== undefined)).toBe(true)
    const failed = missions.find((mission) => mission.state === "failed")!
    expect(failed.final).toBeUndefined()
    for (const done of missions.filter((mission) => mission.state === "done")) {
      expect(done.final).toEqual({ outcome: "verified", at: done.updatedAt })
    }
  })

  test("builds one collapsed segment per mission with an unknown total", () => {
    const model = buildAllMissions(realSparseListOutput().missions, new Map(), { now: REAL_NOW })
    expect(model.segments).toHaveLength(19)
    expect(model.segments.every((segment) => segment.expanded === false)).toBe(true)
    expect(model.segments.every((segment) => segment.timeline === undefined)).toBe(true)
    expect(model.height).toBeGreaterThan(0)
    expect(model.cost.total).toBeUndefined()
    expect(model.cost.unknown).toBe(19)
    expect(model.stateCounts.done).toBe(18)
    expect(model.stateCounts.failed).toBe(1)
  })

  test("a running first mission is the only expanded segment", () => {
    const model = buildAllMissions(activeSummaries(), new Map(), { now: REAL_NOW })
    expect(model.segments).toHaveLength(20)
    expect(model.segments.filter((segment) => segment.expanded)).toHaveLength(1)
    expect(model.segments.find((segment) => segment.expanded)?.summary.state).toBe("running")
  })
})

/** The All store lags the detail prop by one tick; rails must still have a model. */
describe("missionRailsTimeline", () => {
  test("builds from the detail when the reconciled segment has no timeline yet", () => {
    const summary = realSparseSummaries()[0]!
    const detail = realDetail(summary)
    const segment = {
      id: summary.id,
      summary,
      detail,
      expanded: true,
    } as unknown as AllMissionSegment
    expect(segment.timeline).toBeUndefined()
    const timeline = missionRailsTimeline(segment, REAL_NOW)
    expect(timeline).toBeDefined()
    expect(timeline!.missionID).toBe(summary.id)
    expect(timeline!.bars).toHaveLength(1)
    const expected = buildTimeline(detail, {
      now: detail.state === "running" ? REAL_NOW : detail.updatedAt,
    })
    expect(timeline!.height).toBe(expected.height)
    expect(timeline!.events.length).toBe(expected.events.length)
  })

  test("reuses the reconciled model when it is present", () => {
    const summary = realSparseSummaries()[0]!
    const detail = realDetail(summary)
    const built = buildTimeline(detail, { now: detail.updatedAt })
    const segment = {
      id: summary.id,
      summary,
      detail,
      timeline: built,
      expanded: true,
    } as unknown as AllMissionSegment
    expect(missionRailsTimeline(segment, REAL_NOW)).toBe(built)
  })

  test("returns an empty model, never undefined, when there is neither a model nor a detail", () => {
    const summary = realSparseSummaries()[0]!
    const segment = { id: summary.id, summary, expanded: false } as unknown as AllMissionSegment
    const timeline = missionRailsTimeline(segment, REAL_NOW)
    expect(timeline.height).toBe(0)
    expect(timeline.bars).toHaveLength(0)
  })

  // Cheap source contract: the browser harness proves the behavior; this keeps
  // the old non-null assertion from coming back in a DOM-less test run.
  test("the panel never asserts a missing segment timeline", () => {
    const source = readFileSync(new URL("../src/gui/panel.tsx", import.meta.url), "utf8")
    expect(source).not.toContain("props.segment.timeline!")
    expect(source).toMatch(/missionRailsTimeline\(props\.segment, props\.now\)/)
  })
})
