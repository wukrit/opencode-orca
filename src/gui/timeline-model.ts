import type { MissionSummary, MissionTimeline, TimelineOrder, TimelineRun, TimelineUsage } from "./contract.ts"
import { shortModel } from "./format.ts"

/** The three rails: the human's main session, the coordinator, and its workers. */
export type TimelineLane = "main" | "coordinator" | "workers"

/** Stored verification outcomes, including the non-proof `reviewed` outcome. */
export type TimelineVerdict = NonNullable<TimelineOrder["verdict"]>

export type TimelineEventKind =
  | "delegated"
  | "dispatched"
  | "returned"
  | "verify"
  | "decision-asked"
  | "decision-answered"
  | "resumed"
  | "stalled"
  | "failed"
  | "final"

/** One short label beside the rails. */
export interface TimelineEvent {
  id: string
  kind: TimelineEventKind
  at: number
  lane: TimelineLane
  y: number
  /** A decision, a stall/failure notice, or the final wake the main session up. */
  wakeup: boolean
  /** For a returned event: the packed worker sub-column its bar occupies. */
  nodeColumn?: number
  runID?: string
  orderID?: string
  decisionID?: string
  noticeKind?: "stalled" | "failed"
  verdict?: TimelineVerdict
  outcome?: "verified" | "unverified" | "failed"
  /** A read-only `orca_fanout` run: it carries no proof verdict. */
  fanout?: true
  count?: number
  role?: string
  mixedRoles?: boolean
}

/** One worker's visible bar, with the session goal needed to expand it. */
export interface TimelineWorkerBar {
  id: string
  runID: string
  orderID: string
  goal: string
  agent: string
  status: TimelineOrder["stage"]
  startAt: number
  endAt: number
  startY: number
  endY: number
  /** 0..cap-1 for visible columns; cap for the collapsed overflow column. */
  column: number
  overflow: boolean
  durationMs?: number
  usage?: TimelineUsage
  cost?: number
  costSource?: "host" | "estimated"
  costBasis?: "list-price"
  /** Stored per-order outcome; `reviewed` is not a proof verdict. */
  verdict?: TimelineVerdict
  /** The order declared no files, so its report was reviewed rather than proven. */
  reportOnly?: boolean
  childSessionID?: string
  model?: string
  stale?: boolean
}

/**
 * A gap between recorded main/coordinator events. `waiting on workers` means
 * a worker bar overlaps the gap; `waiting` means no recorded activity at all.
 */
export interface TimelineWait {
  /** Stable key for keyed rendering: the gap's endpoints identify it. */
  id: string
  startAt: number
  endAt: number
  startY: number
  endY: number
  /** A free row between event labels, when a full caption line fits. */
  labelY?: number
  durationMs: number
  kind: "waiting" | "waiting-on-workers"
  inferred: true
}

/** One lane's role and stored model. `someUnknown` keeps mixed unknowns visible. */
export interface LaneHeader {
  lane: TimelineLane
  role: "main" | "coordinator" | "workers"
  model:
    | { kind: "model"; name: string; someUnknown?: boolean }
    | { kind: "mixed"; someUnknown?: boolean }
    | { kind: "unknown" }
}

export interface TimelineModel {
  missionID: string
  events: TimelineEvent[]
  bars: TimelineWorkerBar[]
  waits: TimelineWait[]
  headers: LaneHeader[]
  /** Scale anchors for the now marker; excludes the live tick from the model rebuild. */
  scale: TimelineScale
  lastEventAt: number
  lastEventY: number
  nowY?: number
  height: number
  columns: number
  overflowCount: number
  /** Top of the earliest overflow bar, for the '+N' badge. */
  overflowY?: number
  eventsTruncated: number
}

export interface BuildTimelineOptions {
  now?: number
  maxWorkerColumns?: number
  maxEvents?: number
  waitThresholdMs?: number
}

/** Enough columns to tell a parallel wave apart at 260px, then one '+N' column. */
export const MAX_WORKER_COLUMNS = 3
/** Shorter silences still read as a wait; this version never claims precision. */
export const DEFAULT_WAIT_THRESHOLD_MS = 15_000

/**
 * Rail geometry. The timeline must stay readable in the 260px sidebar and use
 * the extra width of a wide panel, so every number is derived from the measured
 * width and pinned here instead of being scattered through the stylesheet.
 */
export interface TimelineLayout {
  /** Measured timeline width in CSS pixels. */
  width: number
  /** Distance between two rail centres. */
  lanePitch: number
  /** Per-lane thickness: main and coordinator also differ in form, not only colour. */
  railWidths: Readonly<Record<TimelineLane, number>>
  /** Rail centre x positions, left to right. */
  mainX: number
  coordinatorX: number
  workersX: number
  /** Event node diameter. */
  nodeSize: number
  /** The main session's wake node, slightly smaller at the 20px pitch floor. */
  wakeNodeSize: number
  /** One worker bar's width and the gap to its parallel neighbour. */
  barWidth: number
  barGap: number
  barStep: number
  /** Visible worker columns, including the '+N' overflow column. */
  workerColumns: number
  /** The workers track that the bars sit in. */
  workerLaneWidth: number
  workerLaneLeft: number
  workerLaneRight: number
  /** First x where an event label may start. */
  labelLeft: number
}

export const LANE_PITCH_FLOOR = 20
export const LANE_PITCH_CAP = 34
/** Share of the measured width a lane pitch takes before it is clamped. */
export const LANE_PITCH_RATIO = 0.07
export const MAIN_RAIL_WIDTH = 2
export const COORDINATOR_RAIL_WIDTH = 3
export const WORKER_RAIL_WIDTH = 2
export const NODE_SIZE_MIN = 14
export const NODE_SIZE_MAX = 16
export const WAKE_NODE_SIZE = 6
export const BAR_WIDTH_MIN = 10
export const BAR_WIDTH_MAX = 12
export const BAR_GAP_MIN = 3
export const BAR_GAP_MAX = 4
/** Breathing room between the bars and the edges of the workers track. */
export const WORKER_TRACK_PADDING = 3
/** The label gutter may never take more than this share of the panel. */
export const GUTTER_MAX_FRACTION = 0.45
/** A caption needs a full line of clear space between two event-label rows. */
export const WAIT_LABEL_MIN_GAP = 32
const LABEL_GAP = 8

function clampNumber(min: number, value: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** Lane pitch: a 20px floor in the sidebar, a 34px cap on a wide panel. */
export function lanePitch(width: number): number {
  const usable = Number.isFinite(width) && width > 0 ? width : 260
  return clampNumber(LANE_PITCH_FLOOR, usable * LANE_PITCH_RATIO, LANE_PITCH_CAP)
}

export function laneRailX(layout: TimelineLayout, lane: TimelineLane): number {
  if (lane === "main") return layout.mainX
  if (lane === "coordinator") return layout.coordinatorX
  return layout.workersX
}

/** Geometry for the coordinator-to-main wake-up connector, in rail space. */
export interface WakeupConnector {
  lineLeft: number
  lineWidth: number
  /** The arrowhead box, pointing left at the main node. */
  arrowLeft: number
  arrowWidth: number
}

/**
 * Run the wake-up connector between the two node edges, not their centres. At
 * the 20px floor the main wake marker shrinks so the shaft stays readable, the
 * arrow tip keeps a 1px gap from the marker, and the arrowhead stays outside
 * both node boxes.
 */
export function wakeupConnector(layout: TimelineLayout): WakeupConnector {
  const coordinatorNodeLeft = layout.coordinatorX - layout.nodeSize / 2
  const mainNodeRight = layout.mainX + layout.wakeNodeSize / 2
  const gap = Math.max(0, coordinatorNodeLeft - mainNodeRight)
  const arrowLeft = mainNodeRight + Math.min(1, gap)
  const available = Math.max(0, gap - (arrowLeft - mainNodeRight))
  const arrowWidth = Math.min(available, Math.min(8, Math.max(6, available - 3)))
  const lineLeft = arrowLeft + arrowWidth
  return {
    lineLeft,
    lineWidth: Math.max(0, coordinatorNodeLeft - lineLeft),
    arrowLeft,
    arrowWidth,
  }
}

/** Width reserved for the '+N' badge, from its digit count. */
export function overflowBadgeWidth(count: number): number {
  const digits = String(Math.max(0, Math.floor(count))).length
  return 10 + digits * 7
}

/**
 * Centre the '+N' badge over the overflow sub-column, but pull it left if
 * needed so its right edge keeps at least 6px clear of the label gutter.
 */
export function overflowBadgeLeft(layout: TimelineLayout, count: number): number {
  const center = workerBarLeft(layout, layout.workerColumns - 1) + layout.barWidth / 2
  const half = overflowBadgeWidth(count) / 2
  return Math.max(0, Math.min(center, layout.labelLeft - 6 - half))
}

/** The left edge of one worker bar: the first sub-column is centred on the rail. */
export function workerBarLeft(layout: TimelineLayout, column: number): number {
  const clamped = clampNumber(0, Math.floor(column), layout.workerColumns - 1)
  return layout.workersX - layout.barWidth / 2 + clamped * layout.barStep
}

/**
 * Derive every horizontal rail number from the measured width. `columns` is
 * `TimelineModel.columns` (visible columns plus overflow); the overflow column
 * is the only extra column ever drawn. Worker sub-columns grow to the right of
 * the workers rail so a parallel wave can never cover the coordinator rail.
 */
export function timelineLayout(
  width: number,
  columns = 0,
  cap = MAX_WORKER_COLUMNS,
): TimelineLayout {
  const usable = Number.isFinite(width) && width > 0 ? width : 260
  const pitch = lanePitch(usable)
  const nodeSize = clampNumber(NODE_SIZE_MIN, pitch * 0.5, NODE_SIZE_MAX)
  const railWidths = {
    main: MAIN_RAIL_WIDTH,
    coordinator: COORDINATOR_RAIL_WIDTH,
    workers: WORKER_RAIL_WIDTH,
  } as const
  const mainX = nodeSize / 2 + 1
  const coordinatorX = mainX + pitch
  const workersX = mainX + pitch * 2
  const barWidth = clampNumber(BAR_WIDTH_MIN, pitch * 0.36, BAR_WIDTH_MAX)
  const barGap = barWidth >= BAR_WIDTH_MAX ? BAR_GAP_MAX : BAR_GAP_MIN
  const barStep = barWidth + barGap
  const visibleCap = Math.max(1, Math.floor(cap))
  const workerColumns = clampNumber(1, Math.floor(columns) || 1, visibleCap + 1)
  const contentWidth = workerColumns * barStep - barGap
  const workerLaneWidth = contentWidth + WORKER_TRACK_PADDING * 2
  const workerLaneLeft = workersX - barWidth / 2 - WORKER_TRACK_PADDING
  const workerLaneRight = workerLaneLeft + workerLaneWidth
  const labelLeft = workerLaneRight + LABEL_GAP
  return {
    width: usable,
    lanePitch: pitch,
    railWidths,
    mainX,
    coordinatorX,
    workersX,
    nodeSize,
    wakeNodeSize: pitch < 26 ? WAKE_NODE_SIZE : nodeSize,
    barWidth,
    barGap,
    barStep,
    workerColumns,
    workerLaneWidth,
    workerLaneLeft,
    workerLaneRight,
    labelLeft,
  }
}

/** Share of the panel consumed by the rails and their label gutter. */
export function gutterFraction(layout: TimelineLayout): number {
  return layout.labelLeft / layout.width
}

/**
 * Time is compressed by clamping each gap between consecutive points. A long
 * idle stretch still takes more room than a short one, but never the hundreds
 * of screens a raw linear scale would need. When several events share one
 * timestamp their label rows are allocated inside the scale, so bars, nodes
 * and labels all read from one mapping instead of drifting apart.
 */
export const MIN_STEP_PX = 28
export const MAX_STEP_PX = 64
/** Half a pixel per second before clamping, so a normal turn is compact. */
export const PX_PER_MS = 1 / 2_000
export const TIMELINE_TOP = 14
export const TIMELINE_BOTTOM = 18
/** Vertical room one label needs when it shares a timestamp with another. */
export const EVENT_ROW_GAP = 24

export interface TimelineScale {
  points: ReadonlyArray<{ at: number; y: number }>
  top: number
  toY(at: number): number
}

/** The agent roles the panel names in copy; unknown roles pass through raw. */
export const AGENT_ROLES = ["builder", "reviewer", "general", "worker", "researcher"] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function timeAt(value: unknown, fallback: number): number {
  return finite(value) ? value : fallback
}

function clampGap(delta: number): number {
  return Math.max(MIN_STEP_PX, Math.min(MAX_STEP_PX, delta * PX_PER_MS))
}

/** Ordered, clamped mapping from epoch milliseconds to vertical pixels. */
export function buildTimeScale(times: readonly number[], top = TIMELINE_TOP): TimelineScale {
  const sorted = [...new Set(times.filter(finite))].sort((left, right) => left - right)
  const points: Array<{ at: number; y: number }> = []
  let y = top
  let previous: number | undefined
  for (const at of sorted) {
    if (previous !== undefined) y += clampGap(at - previous)
    points.push({ at, y })
    previous = at
  }
  if (points.length === 0) points.push({ at: 0, y })
  return { points, top, toY: mapper(points) }
}

function mapper(points: ReadonlyArray<{ at: number; y: number }>): (at: number) => number {
  const first = points[0]!
  const last = points[points.length - 1]!
  return (at: number): number => {
    if (!finite(at)) return first.y
    if (at <= first.at) return first.y
    if (at >= last.at) {
      if (at === last.at) return last.y
      return last.y + clampGap(at - last.at)
    }
    let low = 0
    let high = points.length - 1
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (points[mid]!.at <= at) low = mid
      else high = mid
    }
    const left = points[low]!
    const right = points[high]!
    if (at === left.at) return left.y
    if (right.at === left.at) return left.y
    return left.y + ((at - left.at) / (right.at - left.at)) * (right.y - left.y)
  }
}

/**
 * Build a scale whose gaps include the stacked label rows at each timestamp.
 * `rows` is the number of event labels at that instant; the returned `toY` is
 * the first row, and event y values add their row index on top of it.
 */
function buildRowScale(
  rowsAt: ReadonlyMap<number, number>,
  times: readonly number[],
  top = TIMELINE_TOP,
): TimelineScale {
  const sorted = [...new Set(times.filter(finite))].sort((left, right) => left - right)
  const points: Array<{ at: number; y: number }> = []
  let y = top
  let previous: number | undefined
  for (const at of sorted) {
    if (previous !== undefined) y += clampGap(at - previous)
    points.push({ at, y })
    const rows = Math.max(1, rowsAt.get(at) ?? 1)
    y += (rows - 1) * EVENT_ROW_GAP
    previous = at
  }
  if (points.length === 0) points.push({ at: 0, y })
  return { points, top, toY: mapper(points) }
}

/** The last of a set of epoch times, or undefined when none are usable. */
export function lastTimestamp(times: readonly (number | undefined)[]): number | undefined {
  let last: number | undefined
  for (const at of times) {
    if (!finite(at)) continue
    if (last === undefined || at > last) last = at
  }
  return last
}

/** Worker models: one stored name, mixed when they differ, unknown when absent. */
export function laneHeaders(mission: MissionTimeline): LaneHeader[] {
  const workerModels = new Set<string>()
  let workerCount = 0
  let missingWorkerModel = false
  for (const run of mission.runs) {
    for (const order of run.orders) {
      workerCount += 1
      const model = shortModel(order.model)
      if (model) workerModels.add(model)
      else missingWorkerModel = true
    }
  }
  const coordinator = shortModel(mission.coordinatorModel)
  const main = shortModel(mission.mainModel)

  let workers: LaneHeader["model"]
  if (workerCount === 0 || workerModels.size === 0) workers = { kind: "unknown" }
  else if (workerModels.size === 1) {
    workers = {
      kind: "model",
      name: [...workerModels][0]!,
      ...(missingWorkerModel ? { someUnknown: true } : {}),
    }
  } else {
    workers = { kind: "mixed", ...(missingWorkerModel ? { someUnknown: true } : {}) }
  }

  return [
    {
      lane: "main",
      role: "main",
      model: main ? { kind: "model", name: main } : { kind: "unknown" },
    },
    {
      lane: "coordinator",
      role: "coordinator",
      model: coordinator ? { kind: "model", name: coordinator } : { kind: "unknown" },
    },
    { lane: "workers", role: "workers", model: workers },
  ]
}

/** The role a dispatched order names: `orca-builder` reads as `builder`. */
export function agentRole(agent: string | undefined): string {
  const value = agent?.trim().replace(/^orca[-_]/, "")
  if (!value) return "worker"
  const tail = (value.split(/[/:]/).filter(Boolean).at(-1) ?? value).replace(/^orca[-_]/, "")
  return tail.replace(/[-_]+/g, " ").trim() || "worker"
}

/** Name a dispatched wave by its shared role, or as mixed workers. */
export function dispatchRoles(orders: readonly TimelineOrder[]): { role?: string; mixed: boolean } {
  const roles = new Set(orders.map((order) => agentRole(order.agent)))
  if (roles.size === 1) return { role: [...roles][0]!, mixed: false }
  return { mixed: true }
}

/** Only a decision, a stalled/failed notice or the final wake the main session. */
export function isWakeup(kind: TimelineEventKind): boolean {
  return kind === "decision-asked" || kind === "stalled" || kind === "failed" || kind === "final"
}

interface Interval {
  startAt: number
  endAt: number
}

export interface PackedColumns {
  /** Column per interval, in input order; `cap` means the collapsed overflow column. */
  columns: number[]
  /** Number of visible worker columns plus the overflow column when used. */
  columnsUsed: number
  overflowCount: number
}

/**
 * Interval-graph greedy packing: each worker takes the first column whose
 * last bar already ended. Beyond the visible cap every extra worker collapses
 * into one '+N' column instead of widening the rail.
 */
export function packWorkerColumns(intervals: readonly Interval[], cap = MAX_WORKER_COLUMNS): PackedColumns {
  const visibleCap = Math.max(1, Math.floor(cap))
  const order = intervals
    .map((interval, index) => ({ interval, index }))
    .sort((left, right) => left.interval.startAt - right.interval.startAt || left.index - right.index)
  const ends: number[] = []
  const columns = new Array<number>(intervals.length).fill(0)
  let overflowCount = 0
  for (const item of order) {
    const start = item.interval.startAt
    // A zero-length bar still occupies a slot at that instant, so two queued
    // workers do not hide behind one another.
    const end = Math.max(item.interval.endAt, start + 1)
    let column = ends.findIndex((columnEnd) => columnEnd <= start)
    if (column < 0) {
      column = ends.length
      ends.push(end)
    } else {
      ends[column] = end
    }
    if (column >= visibleCap) {
      columns[item.index] = visibleCap
      overflowCount += 1
    } else {
      columns[item.index] = column
    }
  }
  return {
    columns,
    columnsUsed: Math.min(ends.length, visibleCap) + (overflowCount > 0 ? 1 : 0),
    overflowCount,
  }
}

function eventPriority(kind: TimelineEventKind): number {
  switch (kind) {
    case "delegated":
      return 0
    case "dispatched":
      return 1
    case "decision-asked":
      return 2
    case "resumed":
      return 3
    case "returned":
      return 4
    case "verify":
      return 5
    case "decision-answered":
      return 6
    case "stalled":
      return 7
    case "failed":
      return 8
    case "final":
      return 9
  }
}

function orderStatusExtends(order: TimelineOrder): boolean {
  return order.stage === "running" || order.stage === "verifying" || order.stage === "needs-input"
}

/** The visible worker state, including the report-only and reviewed outcomes. */
export type WorkerOutcome =
  | "stale"
  | "queued"
  | "running"
  | "report"
  | "returned"
  | "verifying"
  | "verified"
  | "reviewed"
  | "failed"
  | "needs-input"

/**
 * A reviewed report is its own outcome, never unverified proof. A report-only
 * order that has returned but is not reviewed reads as a report awaiting
 * review, but only when no stored verdict contradicts it: a malformed report
 * recorded as `unverified` must still read as the existing Unverified outcome.
 */
export function workerOutcome(
  bar: Pick<TimelineWorkerBar, "stale" | "status" | "verdict" | "reportOnly">,
): WorkerOutcome {
  if (bar.stale) return "stale"
  if (bar.verdict === "unverified") return "returned"
  if (bar.verdict === "failed") return "failed"
  if (bar.verdict === "reviewed") return "reviewed"
  if (bar.reportOnly && bar.status === "returned") return "report"
  return bar.status
}

/** Build one mission's deterministic, presentation-ready timeline. */
export function buildTimeline(
  mission: MissionTimeline,
  options: BuildTimelineOptions = {},
): TimelineModel {
  const maxColumns = options.maxWorkerColumns ?? MAX_WORKER_COLUMNS
  const maxEvents = Math.max(1, options.maxEvents ?? 200)
  const waitThreshold = options.waitThresholdMs ?? DEFAULT_WAIT_THRESHOLD_MS
  const created = timeAt(mission.createdAt, 0)
  const live = mission.state === "running"
  const now = live ? timeAt(options.now, mission.updatedAt) : undefined

  const runs = [...mission.runs].sort(
    (left, right) =>
      timeAt(left.createdAt, created) - timeAt(right.createdAt, created) ||
      left.id.localeCompare(right.id),
  )

  const events: Array<Omit<TimelineEvent, "y"> & { sequence: number }> = []
  let sequence = 0
  function push(event: Omit<TimelineEvent, "y">): void {
    events.push({ ...event, sequence: sequence++ })
  }

  push({
    id: "mission:delegated",
    kind: "delegated",
    at: created,
    lane: "main",
    wakeup: false,
  })

  const orderIntervals: Array<{
    order: TimelineOrder
    run: TimelineRun
    startAt: number
    endAt: number
  }> = []

  for (const run of runs) {
    const runCreated = timeAt(run.createdAt, created)
    if (run.orders.length > 0) {
      const roles = dispatchRoles(run.orders)
      push({
        id: `run:${run.id}:dispatched`,
        kind: "dispatched",
        at: runCreated,
        lane: "coordinator",
        wakeup: false,
        runID: run.id,
        count: run.orders.length,
        role: roles.role,
        mixedRoles: roles.mixed,
      })
    }

    let latestReturn: number | undefined
    for (const order of run.orders) {
      const startAt = timeAt(order.startedAt, timeAt(order.createdAt, runCreated))
      let endAt: number
      if (finite(order.returnedAt)) endAt = Math.max(startAt, order.returnedAt)
      else if (orderStatusExtends(order)) endAt = Math.max(startAt, now ?? timeAt(mission.updatedAt, startAt))
      else endAt = startAt
      latestReturn = lastTimestamp([latestReturn, finite(order.returnedAt) ? order.returnedAt : undefined])
      orderIntervals.push({ order, run, startAt, endAt })
      if (finite(order.returnedAt)) {
        push({
          id: `run:${run.id}:order:${order.id}:returned`,
          kind: "returned",
          at: Math.max(runCreated, order.returnedAt),
          lane: "workers",
          wakeup: false,
          runID: run.id,
          orderID: order.id,
        })
      }
    }

    // A fan-out run is read-only, so it is shown as its own event even when it
    // has no proof verdict, and it never borrows an unverified outcome.
    const fanout = run.fanout === true
    const verdict: TimelineVerdict | undefined = fanout
      ? run.verdict === "reviewed"
        ? "reviewed"
        : undefined
      : run.verdict
    if (fanout || finite(run.verifiedAt) || verdict !== undefined) {
      const at = timeAt(run.verifiedAt, latestReturn ?? runCreated)
      push({
        id: `run:${run.id}:verify`,
        kind: "verify",
        at: Math.max(runCreated, at),
        lane: "coordinator",
        wakeup: false,
        runID: run.id,
        ...(verdict !== undefined ? { verdict } : {}),
        ...(fanout ? { fanout: true as const } : {}),
      })
    }
  }

  for (const decision of mission.decisions) {
    const askedAt = timeAt(decision.askedAt, created)
    push({
      id: `decision:${decision.id}:asked`,
      kind: "decision-asked",
      at: askedAt,
      lane: "coordinator",
      wakeup: true,
      decisionID: decision.id,
    })
    if (decision.status === "answered" && finite(decision.answeredAt)) {
      push({
        id: `decision:${decision.id}:answered`,
        kind: "decision-answered",
        at: Math.max(askedAt, decision.answeredAt),
        lane: "coordinator",
        wakeup: false,
        decisionID: decision.id,
      })
    }
  }

  for (const resumed of mission.resumedAt ?? []) {
    if (!finite(resumed)) continue
    push({
      id: `resumed:${resumed}:${sequence}`,
      kind: "resumed",
      at: resumed,
      lane: "coordinator",
      wakeup: false,
    })
  }

  for (const notice of mission.notices) {
    if (!finite(notice.at)) continue
    push({
      id: `notice:${notice.kind}:${notice.at}`,
      kind: notice.kind,
      at: notice.at,
      lane: "coordinator",
      wakeup: true,
      noticeKind: notice.kind,
    })
  }

  if (mission.final && finite(mission.final.at)) {
    push({
      id: "mission:final",
      kind: "final",
      at: mission.final.at,
      lane: "coordinator",
      wakeup: true,
      outcome: mission.final.outcome,
    })
  }

  events.sort(
    (left, right) =>
      left.at - right.at ||
      eventPriority(left.kind) - eventPriority(right.kind) ||
      left.sequence - right.sequence,
  )

  let eventsTruncated = 0
  let kept = events
  if (events.length > maxEvents) {
    // Keep the origin and the newest events. The middle is what the hint
    // above the list accounts for; we never silently drop the beginning.
    const tail = maxEvents - 1
    eventsTruncated = events.length - maxEvents
    kept = [events[0]!, ...events.slice(events.length - tail)]
  }

  const barTimes: number[] = []
  for (const interval of orderIntervals) barTimes.push(interval.startAt, interval.endAt)
  const scaleTimes = [...kept.map((event) => event.at), ...barTimes]
  if (now !== undefined) scaleTimes.push(now)

  const rowsAt = new Map<number, number>()
  for (const event of kept) rowsAt.set(event.at, (rowsAt.get(event.at) ?? 0) + 1)
  const scale = buildRowScale(rowsAt, scaleTimes)

  const rowIndexAt = new Map<number, number>()
  const placedEvents: TimelineEvent[] = kept.map(({ sequence: _sequence, ...event }) => {
    const index = rowIndexAt.get(event.at) ?? 0
    rowIndexAt.set(event.at, index + 1)
    return { ...event, y: scale.toY(event.at) + index * EVENT_ROW_GAP }
  })

  const returnY = new Map<string, number>()
  for (const event of placedEvents) {
    if (event.kind === "returned" && event.orderID) returnY.set(event.orderID, event.y)
  }

  const packed = packWorkerColumns(
    orderIntervals.map((interval) => ({ startAt: interval.startAt, endAt: interval.endAt })),
    maxColumns,
  )

  // Returned events sit on the sub-column of their own bar; record it on the
  // event so rendering does not have to walk the whole model on every update.
  const columnByOrder = new Map<string, number>()
  orderIntervals.forEach((interval, index) => {
    columnByOrder.set(interval.order.id, packed.columns[index] ?? 0)
  })
  for (const event of placedEvents) {
    if (event.kind === "returned" && event.orderID !== undefined) {
      event.nodeColumn = columnByOrder.get(event.orderID) ?? 0
    }
  }

  const bars: TimelineWorkerBar[] = orderIntervals.map((interval, index) => {
    const startY = scale.toY(interval.startAt)
    const rawEnd = returnY.get(interval.order.id) ?? scale.toY(interval.endAt)
    const endY = Math.max(startY + (interval.endAt === interval.startAt ? 3 : 5), rawEnd)
    return {
      id: `${interval.run.id}:${interval.order.id}`,
      runID: interval.run.id,
      orderID: interval.order.id,
      goal: interval.order.goal,
      agent: interval.order.agent,
      status: interval.order.stage,
      startAt: interval.startAt,
      endAt: interval.endAt,
      startY,
      endY,
      column: packed.columns[index] ?? 0,
      overflow: (packed.columns[index] ?? 0) >= Math.max(1, Math.floor(maxColumns)),
      ...(interval.order.stage === "queued"
        ? {}
        : { durationMs: Math.max(0, interval.endAt - interval.startAt) }),
      ...(interval.order.usage !== undefined ? { usage: interval.order.usage } : {}),
      ...(interval.order.cost !== undefined ? { cost: interval.order.cost } : {}),
      ...(interval.order.costSource !== undefined ? { costSource: interval.order.costSource } : {}),
      ...(interval.order.costBasis !== undefined ? { costBasis: interval.order.costBasis } : {}),
      ...(interval.order.verdict !== undefined ? { verdict: interval.order.verdict } : {}),
      ...(interval.order.reportOnly === true ? { reportOnly: true } : {}),
      ...(interval.order.childSessionID !== undefined
        ? { childSessionID: interval.order.childSessionID }
        : {}),
      ...(interval.order.model !== undefined ? { model: interval.order.model } : {}),
      ...(interval.order.stale === true ? { stale: true } : {}),
    }
  })

  const lastEvent = placedEvents.at(-1)
  const lastEventY = lastEvent?.y ?? TIMELINE_TOP
  const lastEventAt = lastEvent?.at ?? created
  const nowAt = now === undefined ? undefined : Math.max(now, lastEventAt)
  let nowY = nowAt === undefined ? undefined : scale.toY(nowAt)
  if (nowY !== undefined && nowY <= lastEventY) nowY = lastEventY + EVENT_ROW_GAP

  // Waits are inferred only between recorded main/coordinator events. A worker
  // visible in the gap means the coordinator was waiting on workers; no worker
  // means there was no recorded activity at all. Neither label claims precision.
  const waits: TimelineWait[] = []
  const coordinatorEvents = placedEvents.filter((event) => event.lane !== "workers")
  for (let index = 1; index < coordinatorEvents.length; index += 1) {
    const previous = coordinatorEvents[index - 1]!
    const event = coordinatorEvents[index]!
    const durationMs = event.at - previous.at
    if (durationMs < waitThreshold) continue
    const startY = previous.y
    const endY = event.y
    if (endY - startY < 24) continue
    const workerRunning = bars.some(
      (bar) =>
        bar.endAt > bar.startAt &&
        bar.startAt < event.at &&
        bar.endAt > previous.at,
    )
    const occupied = [
      startY,
      endY,
      ...placedEvents
        .filter((item) => item.y > startY && item.y < endY)
        .map((item) => item.y),
    ]
      .filter((y, index, all) => all.indexOf(y) === index)
      .sort((left, right) => left - right)
    const preferred = (startY + endY) / 2
    let labelY: number | undefined
    let best = Number.POSITIVE_INFINITY
    for (let slot = 1; slot < occupied.length; slot += 1) {
      const gap = occupied[slot]! - occupied[slot - 1]!
      if (gap < WAIT_LABEL_MIN_GAP) continue
      const candidate = (occupied[slot]! + occupied[slot - 1]!) / 2
      const distance = Math.abs(candidate - preferred)
      if (distance < best) {
        best = distance
        labelY = candidate
      }
    }
    waits.push({
      id: `wait:${previous.at}:${event.at}:${workerRunning ? "workers" : "idle"}`,
      startAt: previous.at,
      endAt: event.at,
      startY,
      endY,
      ...(labelY !== undefined ? { labelY } : {}),
      durationMs,
      kind: workerRunning ? "waiting-on-workers" : "waiting",
      inferred: true,
    })
  }

  const barBottom = bars.reduce((bottom, bar) => Math.max(bottom, bar.endY), TIMELINE_TOP)
  const height = Math.max(lastEventY, barBottom, nowY ?? 0) + TIMELINE_BOTTOM
  const overflowBars = bars.filter((bar) => bar.overflow)

  return {
    missionID: mission.id,
    events: placedEvents,
    bars,
    waits,
    headers: laneHeaders(mission),
    scale,
    lastEventAt,
    lastEventY,
    ...(nowY !== undefined ? { nowY } : {}),
    height,
    columns: packed.columnsUsed,
    overflowCount: packed.overflowCount,
    ...(overflowBars.length > 0
      ? { overflowY: Math.min(...overflowBars.map((bar) => bar.startY)) }
      : {}),
    eventsTruncated,
  }
}

/** Active missions are preferred over a newer finished one for the default selection. */
export function isActiveMission(mission: Pick<MissionTimeline, "state">): boolean {
  return mission.state === "running" || mission.state === "needs-decision" || mission.state === "stalled"
}

/**
 * Keep an explicit selection while it still exists, then the newest active
 * mission, else the newest mission in served order. Summaries carry the same
 * id/state pair as the detail, so selection works before the detail is read.
 */
export function pickMissionSummary(
  missions: readonly MissionSummary[],
  selectedID?: string,
): MissionSummary | undefined {
  if (selectedID) {
    const selected = missions.find((mission) => mission.id === selectedID)
    if (selected) return selected
  }
  return missions.find(isActiveMission) ?? missions[0]
}

/**
 * Keep an explicit selection while it still exists, then the pinned default,
 * then the newest active mission, else the newest mission in served order.
 */
export function pickMission(
  missions: readonly MissionTimeline[],
  selectedID?: string,
): MissionTimeline | undefined {
  if (selectedID) {
    const selected = missions.find((mission) => mission.id === selectedID)
    if (selected) return selected
  }
  return missions.find(isActiveMission) ?? missions[0]
}

/** The default is chosen once and pinned; a newly active mission only joins the list. */
export function pickPinnedMission(
  missions: readonly MissionTimeline[],
  pinnedID?: string,
  selectedID?: string,
): MissionTimeline | undefined {
  if (selectedID) {
    const selected = missions.find((mission) => mission.id === selectedID)
    if (selected) return selected
  }
  if (pinnedID) {
    const pinned = missions.find((mission) => mission.id === pinnedID)
    if (pinned) return pinned
  }
  return pickMission(missions)
}

/** Whether a worker's bar can open a child session. */
export function canOpenWorker(bar: TimelineWorkerBar): boolean {
  return typeof bar.childSessionID === "string" && bar.childSessionID.length > 0
}
