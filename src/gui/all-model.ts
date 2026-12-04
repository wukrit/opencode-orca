/**
 * The view model behind the default "All missions" view.
 *
 * Every mission in the open main session is one segment of a single main rail,
 * oldest at the top and newest at the bottom. Segments are ordered by start
 * time; missions that overlap in time are assigned separate coordinator lanes
 * (three visible, then one shared overflow lane with a `+N` count). A finished
 * mission is collapsed unless the human expanded it; an active mission is
 * always expanded.
 *
 * This module is pure: it takes bounded `missionList` summaries, the details
 * already fetched for expanded missions, and the panel's expansion choices.
 * It never reads the ledger and never fetches anything.
 */

import type { MissionSummary, MissionTimeline } from "./contract.ts"

type MissionState = MissionSummary["state"]
import {
  buildTimeline,
  MAX_WORKER_COLUMNS,
  type TimelineEvent,
  type TimelineLayout,
  type TimelineModel,
  timelineLayout,
  packWorkerColumns,
} from "./timeline-model.ts"

/** Visible parallel coordinator lanes before missions share the overflow lane. */
export const MAX_MISSION_LANES = 3
/**
 * The All view gives the coordinator lane and the shared workers track more
 * room than the single-mission view. The text column never depends on the
 * worker sub-column count of a mission: it is a single value for the list.
 */
export const ALL_GUTTER_MAX_FRACTION = 0.6
/**
 * The worker band reserved by the All view for the whole list: three parallel
 * worker sub-columns. It is a constant, never derived from the segments that
 * happen to be expanded, so toggling a mission never moves any row's text.
 * Extra sub-columns are clipped into the last visible column by the same
 * `workerBarLeft` clamp the single view uses when it runs out of width, and the
 * '+N' badge shares that last column.
 */
export const ALL_WORKER_COLUMNS = MAX_WORKER_COLUMNS
/** Floor for the space between the workers track and the first extra lane. */
export const ALL_LANE_TURN_GAP = 12
/**
 * Space between the shared workers track and the first extra lane. Wider than
 * the turn gap so a 16px coordinator node never sits on the workers track and
 * the two pinned header chips stay apart at the 20px narrow-panel pitch.
 */
export function allLaneTurnGap(pitch: number): number {
  return Math.max(ALL_LANE_TURN_GAP, pitch * 0.6)
}
/** Height of a collapsed finished segment: a one-line goal and a one-line meta. */
export const COLLAPSED_SEGMENT_PX = 46
/** Gap between two stacked segments. */
export const SEGMENT_GAP_PX = 10
/** Minimum height of an expanded mission's rails. */
export const EXPANDED_MIN_PX = 120

/**
 * The one horizontal geometry for the whole All view. It is derived from the
 * measured panel width and the number of coordinator lanes in view, and every
 * segment, the pinned lane headers and the continuous rails read from it.
 *
 * Base lanes never move: Main, the first Coordinator lane and Workers keep the
 * single-mission x positions. Additional parallel coordinator lanes (missions
 * that overlap in time) are placed to the right of the shared workers track,
 * and the text column follows the last lane. This keeps the three base lanes
 * identical across every segment and identical to the single view.
 */
export interface AllMissionsLayout extends TimelineLayout {
  /** Coordinator rail centre per visible lane, lane 0 first. */
  laneX: readonly number[]
  laneCount: number
}

/**
 * Build the one All-view layout. `maxLane` is the highest lane index in view;
 * `columns` is the worker band reserved for the whole list.
 */
export function allMissionsLayout(
  width: number,
  maxLane = 0,
  columns = ALL_WORKER_COLUMNS,
): AllMissionsLayout {
  const base = timelineLayout(width, columns)
  const lanes = Math.max(1, Math.min(MAX_MISSION_LANES, Math.floor(maxLane) + 1))
  const laneX: number[] = [base.coordinatorX]
  const turnGap = allLaneTurnGap(base.lanePitch)
  for (let index = 1; index < lanes; index += 1) {
    laneX.push(base.workerLaneRight + turnGap + base.lanePitch * (index - 1))
  }
  const labelLeft =
    lanes > 1 ? laneX[lanes - 1]! + base.nodeSize / 2 + 8 : base.labelLeft
  return {
    ...base,
    laneX,
    laneCount: lanes,
    labelLeft,
  }
}

export type MissionOutcome = "verified" | "reviewed" | "unverified" | "failed"

/** One wake-up arrow from a segment's coordinator rail back to the main rail. */
export interface AllMissionEvent {
  id: string
  kind: "decision-asked" | "decision-answered" | "stalled" | "failed" | "final"
  at: number
  /** Absolute y inside the All timeline. */
  y: number
  wakeup: boolean
  outcome?: "verified" | "unverified" | "failed"
}

/** One mission's block on the single main rail. */
export interface AllMissionSegment {
  /** Stable key for keyed rendering: the mission id. */
  id: string
  summary: MissionSummary
  detail?: MissionTimeline
  /** Built only for an expanded mission with a loaded detail. */
  timeline?: TimelineModel
  expanded: boolean
  /** 0..MAX_MISSION_LANES-1. Overflow missions share the last visible lane. */
  lane: number
  /** The mission was assigned beyond the visible lane cap. */
  overflow: boolean
  startAt: number
  endAt: number
  durationMs?: number
  /** Block top, head top and (for expanded) the nested timeline top. */
  startY: number
  headY: number
  detailY: number
  height: number
  workerCount?: number
  reviewed: boolean
  outcome?: MissionOutcome
  events: AllMissionEvent[]
}

export interface AllMissionsModel {
  segments: AllMissionSegment[]
  laneCount: number
  overflowCount: number
  height: number
  /** The y of the `now` marker at the bottom of the whole rail. */
  nowY: number
  lastEventAt: number
  stateCounts: Readonly<Record<MissionState, number>>
  cost: {
    known: number
    estimated: number
    unknown: number
    total?: number
    listPrice: boolean
    partial: boolean
    includesCoordinator: boolean
  }
}

export interface BuildAllMissionsOptions {
  now: number
  /** The human's explicit expansion choices; active missions ignore this. */
  expanded?: ReadonlyMap<string, boolean> | Readonly<Record<string, boolean>>
  maxLanes?: number
  maxEvents?: number
}

/** Whether a mission is still active enough to be expanded automatically. */
export function isActiveState(state: MissionState): boolean {
  return state === "running" || state === "needs-decision" || state === "stalled"
}

/** A finished mission is collapsed until the human expands it. */
export function defaultMissionExpanded(state: MissionState): boolean {
  return isActiveState(state)
}

/** Resolve an explicit expansion choice against the active-forever default. */
export function resolveMissionExpanded(
  state: MissionState,
  choice: boolean | undefined,
): boolean {
  return isActiveState(state) || choice === true
}

/** The next value a click on a finished segment should remember. */
export function nextMissionExpansion(
  state: MissionState,
  choice: boolean | undefined,
): boolean | undefined {
  if (isActiveState(state)) return undefined
  return !(choice === true)
}

/**
 * Strictly oldest first by start time, newest last. `now` is always the end of
 * the whole rail; an active mission keeps its live tick inside its own segment
 * rather than being moved to the bottom. Ties fall back to the id.
 */
export function orderMissionSummaries(
  missions: readonly MissionSummary[],
): MissionSummary[] {
  return [...missions].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  )
}

/**
 * When a segment ends: the final report time, the last record update for a
 * finished mission, or the live now for an unfinished one.
 */
export function missionEndAt(summary: MissionSummary, now: number): number {
  if (summary.final !== undefined) return Math.max(summary.createdAt, summary.final.at)
  if (summary.state === "done" || summary.state === "failed") {
    return Math.max(summary.createdAt, summary.updatedAt)
  }
  return Math.max(summary.createdAt, summary.updatedAt, now)
}

export function missionDurationMs(summary: MissionSummary, now: number): number | undefined {
  const endAt = missionEndAt(summary, now)
  if (endAt < summary.createdAt) return undefined
  return endAt - summary.createdAt
}

export interface MissionLaneAssignment {
  /** Lane per mission, in input order. Overflow missions use the last lane. */
  lanes: number[]
  overflow: boolean[]
  laneCount: number
  overflowCount: number
}

/**
 * Interval-graph lane packing. Overlapping missions take separate coordinator
 * lanes; beyond the visible cap they share the last visible lane and are
 * counted by `overflowCount` (the panel draws the `+N` badge).
 */
export function assignMissionLanes(
  missions: readonly MissionSummary[],
  now: number,
  cap = MAX_MISSION_LANES,
): MissionLaneAssignment {
  const visible = Math.max(1, Math.floor(cap))
  const intervals = missions.map((mission) => ({
    startAt: mission.createdAt,
    endAt: Math.max(mission.createdAt + 1, missionEndAt(mission, now)),
  }))
  const packed = packWorkerColumns(intervals, visible)
  const lanes = packed.columns.map((column) =>
    column >= visible ? visible - 1 : column,
  )
  return {
    lanes,
    overflow: packed.columns.map((column) => column >= visible),
    laneCount: Math.min(visible, packed.columnsUsed),
    overflowCount: packed.overflowCount,
  }
}

/**
 * A mission's outcome. Precedence is failed > verified > reviewed >
 * unverified: a stored final outcome wins, and `reviewed` is only the fallback
 * when the final outcome is not verified or failed.
 */
export function missionOutcome(
  summary: MissionSummary,
  detail: MissionTimeline | undefined,
): MissionOutcome | undefined {
  const outcome = detail?.final?.outcome ?? summary.final?.outcome
  if (outcome === "failed") return "failed"
  if (outcome === "verified") return "verified"
  const reviewed =
    summary.reviewed === true ||
    detail?.runs.some((run) => run.verdict === "reviewed") === true
  if (reviewed) return "reviewed"
  if (outcome === "unverified") return "unverified"
  return undefined
}

/**
 * The shared All-view geometry re-centred on one mission's coordinator lane.
 * Only the coordinator rail moves: Main, the workers track and the text column
 * are the same for every segment. Nothing is recomputed per segment.
 */
export function allMissionLaneLayout(
  layout: AllMissionsLayout,
  lane: number,
): TimelineLayout {
  const index = Math.max(0, Math.min(layout.laneX.length - 1, Math.floor(lane)))
  const coordinatorX = layout.laneX[index]!
  if (coordinatorX === layout.coordinatorX) return layout
  return { ...layout, coordinatorX }
}

/** A model with no events, used only when an expanded segment has no detail yet. */
const EMPTY_RAILS_TIMELINE: TimelineModel = {
  missionID: "",
  events: [],
  bars: [],
  waits: [],
  headers: [],
  scale: { points: [], top: 0, toY: () => 0 },
  lastEventAt: 0,
  lastEventY: 0,
  height: 0,
  columns: 0,
  overflowCount: 0,
  eventsTruncated: 0,
}

/**
 * The rails model for one expanded segment. The All model's store is reconciled
 * one tick after a detail prop arrives, so during that tick `segment.timeline`
 * is still undefined while `segment.detail` is already the new timeline.
 * Building from the detail keeps the rails render valid instead of rendering
 * against an undefined model.
 */
export function missionRailsTimeline(
  segment: Pick<AllMissionSegment, "timeline" | "detail">,
  now: number,
): TimelineModel {
  if (segment.timeline !== undefined) return segment.timeline
  const detail = segment.detail
  if (detail === undefined) return EMPTY_RAILS_TIMELINE
  return buildTimeline(detail, {
    now: detail.state === "running" ? now : detail.updatedAt,
  })
}

/** Distance from the end that still counts as "at the bottom". */
export function isNearEnd(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  slop: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= slop
}

/**
 * The scroll position the panel should apply after an append. `undefined`
 * means the human scrolled up: do not move their viewport, show "Jump to now".
 */
export function followScrollTop(
  following: boolean,
  scrollHeight: number,
  clientHeight: number,
): number | undefined {
  if (!following) return undefined
  return Math.max(0, scrollHeight - clientHeight)
}

/** A concise state tally for the one-line session summary. */
export function missionStateCounts(
  missions: readonly MissionSummary[],
): Record<MissionState, number> {
  const counts: Record<MissionState, number> = {
    running: 0,
    "needs-decision": 0,
    done: 0,
    failed: 0,
    stalled: 0,
  }
  for (const mission of missions) counts[mission.state] += 1
  return counts
}

/**
 * Sum the mission totals that are already cached in the summaries. Unknown
 * contributions stay counted so the headline can say "partly unknown" instead
 * of presenting a fabricated zero.
 */
export function allMissionsCost(missions: readonly MissionSummary[]): AllMissionsModel["cost"] {
  let total = 0
  let anyTotal = false
  let known = 0
  let estimated = 0
  let unknown = 0
  let listPrice = false
  let partial = false
  let includesCoordinator = false
  for (const mission of missions) {
    const value = mission.total
    if (value === undefined) {
      unknown += 1
      continue
    }
    if (typeof value.cost === "number" && Number.isFinite(value.cost)) {
      total += value.cost
      anyTotal = true
      known += 1
    } else {
      unknown += 1
    }
    if (value.estimated) estimated += 1
    if (value.listPrice) listPrice = true
    if (value.partial) partial = true
    if (value.includesCoordinator) includesCoordinator = true
  }
  return {
    known,
    estimated,
    unknown,
    ...(anyTotal ? { total } : {}),
    listPrice,
    partial,
    includesCoordinator,
  }
}

function wakeupEvents(
  timeline: TimelineModel | undefined,
  summary: MissionSummary,
  detailY: number,
  headY: number,
  bottomY: number,
): AllMissionEvent[] {
  if (timeline !== undefined) {
    return timeline.events
      .filter(
        (event): event is TimelineEvent & { kind: AllMissionEvent["kind"] } =>
          event.kind === "decision-asked" ||
          event.kind === "decision-answered" ||
          event.kind === "stalled" ||
          event.kind === "failed" ||
          event.kind === "final",
      )
      .map((event) => ({
        id: `all:${summary.id}:${event.id}`,
        kind: event.kind,
        at: event.at,
        y: detailY + event.y,
        wakeup: event.wakeup,
        ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
      }))
  }
  // A collapsed summary has no event rows. The final is still a wake-up at the
  // end of the segment; an open decision is drawn at the top of the head.
  const events: AllMissionEvent[] = []
  if (summary.final !== undefined) {
    events.push({
      id: `all:${summary.id}:final`,
      kind: "final",
      at: summary.final.at,
      y: bottomY,
      wakeup: true,
      outcome: summary.final.outcome,
    })
  }
  if ((summary.openDecisions ?? 0) > 0) {
    events.push({
      id: `all:${summary.id}:decision`,
      kind: "decision-asked",
      at: Math.max(summary.createdAt, summary.updatedAt),
      y: headY + 8,
      wakeup: true,
    })
  }
  if (summary.state === "stalled" || summary.state === "failed") {
    events.push({
      id: `all:${summary.id}:notice`,
      kind: summary.state,
      at: Math.max(summary.createdAt, summary.updatedAt),
      y: Math.max(headY + 8, bottomY - 10),
      wakeup: true,
    })
  }
  return events
}

/**
 * Build the complete All-missions model. Only summaries take part in ordering,
 * lane assignment and collapsed geometry; a detail is used only for a mission
 * the panel has already decided to expand.
 */
export function buildAllMissions(
  missions: readonly MissionSummary[],
  details: ReadonlyMap<string, MissionTimeline>,
  options: BuildAllMissionsOptions,
): AllMissionsModel {
  const now = options.now
  const cap = Math.max(1, Math.floor(options.maxLanes ?? MAX_MISSION_LANES))
  const ordered = orderMissionSummaries(missions)
  const assignment = assignMissionLanes(ordered, now, cap)
  const segments: AllMissionSegment[] = []
  let y = 0

  for (let index = 0; index < ordered.length; index += 1) {
    const summary = ordered[index]!
    const choice =
      options.expanded === undefined
        ? undefined
        : options.expanded instanceof Map
          ? options.expanded.get(summary.id)
          : (options.expanded as Readonly<Record<string, boolean>>)[summary.id]
    const expanded = resolveMissionExpanded(summary.state, choice)
    const detail = expanded ? details.get(summary.id) : undefined
    const timeline = detail
      ? buildTimeline(detail, {
          now: detail.state === "running" ? now : detail.updatedAt,
          ...(options.maxEvents !== undefined ? { maxEvents: options.maxEvents } : {}),
        })
      : undefined
    const headY = y
    const headHeight = COLLAPSED_SEGMENT_PX
    const detailY = headY + headHeight
    // An expanded mission reserves its rails even before the detail arrives, so
    // the loading placeholder does not collapse and later jump the rail.
    const detailHeight = expanded
      ? Math.max(EXPANDED_MIN_PX, timeline?.height ?? 0)
      : 0
    const height = headHeight + detailHeight
    const endY = y + height
    const bottomY = Math.max(headY + 8, endY - 8)
    const endAt = missionEndAt(summary, now)
    const startAt = summary.createdAt
    const workerCount =
      summary.workerCount ??
      (timeline !== undefined
        ? timeline.bars.length
        : undefined)
    segments.push({
      id: summary.id,
      summary,
      ...(detail !== undefined ? { detail } : {}),
      ...(timeline !== undefined ? { timeline } : {}),
      expanded,
      lane: assignment.lanes[index] ?? 0,
      overflow: assignment.overflow[index] ?? false,
      startAt,
      endAt,
      ...(endAt >= startAt ? { durationMs: endAt - startAt } : {}),
      startY: y,
      headY,
      detailY,
      height,
      ...(workerCount !== undefined ? { workerCount } : {}),
      reviewed: summary.reviewed === true,
      ...(missionOutcome(summary, detail) !== undefined
        ? { outcome: missionOutcome(summary, detail) }
        : {}),
      events: wakeupEvents(timeline, summary, detailY, headY, bottomY),
    })
    y = endY + SEGMENT_GAP_PX
  }

  const height = Math.max(0, y - (segments.length > 0 ? SEGMENT_GAP_PX : 0))
  const lastEventAt = segments.reduce(
    (latest, segment) => Math.max(latest, segment.endAt),
    0,
  )
  return {
    segments,
    laneCount: assignment.laneCount,
    overflowCount: assignment.overflowCount,
    height,
    nowY: height,
    lastEventAt,
    stateCounts: missionStateCounts(ordered),
    cost: allMissionsCost(ordered),
  }
}
