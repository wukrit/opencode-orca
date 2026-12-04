/**
 * `missions`: the read model behind the desktop mission timeline panel.
 *
 * One bounded, strictly read-only pass over the missions owned by one main
 * session, the runs rooted at each mission's coordinator session, and the
 * orders inside those runs. Nothing here writes storage: the mission store is
 * read through `listByMain`/`get`, and runs through the same bounded
 * `listForStatus` snapshot `orca_status` uses. Legacy runs rooted at the main
 * session are deliberately not part of a mission's timeline.
 *
 * Everything is a projection. Raw briefs, prompts, answers, option text, final
 * summaries/evidence, notice reasons, check output and file lists never enter
 * the result. Usage and cost are only reported when known; an unknown value is
 * omitted, never zero-filled.
 */

import type { MissionRecord, MissionRef, MissionState } from "./mission.ts"
import type { MissionSummaryFacts } from "./mission/types.ts"
import { buildMissionSummaryFacts, runVerdict } from "./mission/summary-facts.ts"
import { isValidWorktreeRecord } from "./mission/worktree.ts"
import type { StatusLedgerStore } from "./ledger.ts"
import {
  STATUS_COORDINATOR_READ_CONCURRENCY,
  STATUS_COORDINATOR_READ_TIMEOUT_MS,
  STATUS_MAX_GOAL_CHARS,
  STATUS_MAX_MODEL_CHARS,
  STATUS_MAX_ORDERS_PER_RUN,
  STATUS_MAX_QUESTION_CHARS,
  STATUS_MISSION_LIMIT,
  reportedUsage,
} from "./status.ts"
import { STATUS_RUN_LIMIT } from "./ledger.ts"
import type { CoordinatorCost } from "./final-usage.ts"
import { resolveCoordinatorCost } from "./final-usage.ts"
import type { ModelRates } from "./pricing.ts"
import { resolveCost } from "./pricing.ts"
import { isReportOnlyOrder } from "./report-only.ts"
import type { Order, Run, Stage, TokenBreakdown, VerificationVerdict } from "./types.ts"
import type { SessionUsage } from "./usage.ts"

export const TIMELINE_MISSION_LIMIT = STATUS_MISSION_LIMIT
/** Hard cap on mission bodies one summary-list call may open. */
export const TIMELINE_MAX_LIST_BODY_READS = TIMELINE_MISSION_LIMIT * 2
export const TIMELINE_RUN_LIMIT = STATUS_RUN_LIMIT
export const TIMELINE_MAX_ORDERS_PER_RUN = STATUS_MAX_ORDERS_PER_RUN
export const TIMELINE_MAX_GOAL_CHARS = STATUS_MAX_GOAL_CHARS
export const TIMELINE_MAX_QUESTION_CHARS = STATUS_MAX_QUESTION_CHARS
export const TIMELINE_MAX_MODEL_CHARS = STATUS_MAX_MODEL_CHARS
export const TIMELINE_MAX_AGENT_CHARS = 80
/** Most revival timestamps projected onto one mission. */
export const TIMELINE_MAX_RESUMED_AT = 20
/** Wall-clock budget for one `missions` read. */
export const TIMELINE_BUDGET_MS = 1_500
/** Most decision/notice rows one mission timeline carries. */
export const TIMELINE_MAX_DECISIONS = 50
export const TIMELINE_MAX_NOTICES = 2
/** Longest worktree branch/directory/base-branch text projected onto a mission. */
export const TIMELINE_MAX_WORKTREE_CHARS = 400
/** Per-mission cap for the optional async worktree-state read. */
export const TIMELINE_WORKTREE_STATE_TIMEOUT_MS = 250
/** Per-coordinator usage cap, matching the status read. */
export const TIMELINE_COORDINATOR_READ_TIMEOUT_MS = STATUS_COORDINATOR_READ_TIMEOUT_MS
/** Most coordinator usage reads one missions read runs at once. */
export const TIMELINE_COORDINATOR_READ_CONCURRENCY = STATUS_COORDINATOR_READ_CONCURRENCY

export interface TimelineUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface TimelineTotals {
  /** Sum over orders with a known breakdown; omitted when none is known. */
  usage?: TimelineUsage
  usageKnown: number
  usageUnknown: number
  /** Sum over orders with a known cost; omitted when none is known. */
  cost?: number
  costKnown: number
  costUnknown: number
  costEstimated: number
  /** Known orders whose estimate came from another provider's list price. */
  costListPrice: number
  /** Known orders whose estimate used a price from the saved catalog snapshot. */
  costSavedCatalog?: number
}

export type TimelineStage = Stage

export interface TimelineOrder {
  id: string
  /** Clipped display goal; never a raw prompt or brief. */
  goal: string
  agent: string
  stage: TimelineStage
  childSessionID?: string
  /** Actual stored session model only; the requested model is never substituted. */
  model?: string
  createdAt: number
  startedAt?: number
  returnedAt?: number
  usage?: TimelineUsage
  cost?: number
  costSource?: "host" | "estimated"
  /** `list-price` when the estimate borrowed another provider's catalog price. */
  costBasis?: "list-price"
  /** Stored per-order verification outcome; `reviewed` is not a proof verdict. */
  verdict?: VerificationVerdict
  /** The order declared no files, so its report was reviewed rather than proven. */
  reportOnly?: true
  /**
   * The tree changed after verification. Declared for the contract but never
   * produced today: this read does not consult the VCS tree, so staleness is
   * only observable on the full `state` view.
   */
  stale?: boolean
}

export interface TimelineRun {
  id: string
  createdAt: number
  verifiedAt?: number
  verdict?: VerificationVerdict
  /** True for a read-only `orca_fanout` run; it carries no proof verdict. */
  fanout?: true
  orders: TimelineOrder[]
  ordersTruncated?: boolean
}

/** The coordinator's own session model, usage and cost, when readable. */
export interface TimelineCoordinator {
  model?: string
  usage?: TimelineUsage
  /** Resolved USD cost; omitted when unknown, never a fabricated zero. */
  cost?: number
  costSource?: "host" | "estimated"
  /** `list-price` when the estimate borrowed another provider's catalog price. */
  costBasis?: "list-price"
  /** The estimate used a price from the saved catalog snapshot. */
  savedCatalog?: boolean
  /** Short reason the cost is unknown; omitted when the figure is known. */
  costReason?: string
}

/**
 * Worker cost plus the coordinator cost when it is known. `includesCoordinator`
 * is false when the coordinator figure is missing, so a workers-only number is
 * never presented as the whole mission total.
 */
export interface TimelineTotal {
  cost?: number
  includesCoordinator: boolean
  estimated: boolean
  listPrice: boolean
  /** An estimate used a price from the saved catalog snapshot. */
  savedCatalog?: boolean
  partial: boolean
}

/** The persisted mission worktree plus optional read-time state. */
export interface TimelineWorktree {
  branch: string
  directory: string
  baseBranch?: string
  /** Only present when an injected async reader produced it in time. */
  commitsAhead?: number
  /** Only present when an injected async reader produced it in time. */
  uncommitted?: boolean
}

export interface TimelineDecision {
  id: string
  /** Clipped question; never the options, recommendation or answer. */
  question: string
  askedAt: number
  answeredAt?: number
  status: "open" | "answered" | "superseded"
}

export interface TimelineNotice {
  kind: "stalled" | "failed"
  at: number
}

export interface MissionTimeline {
  id: string
  /** Clipped mission goal; never the brief. */
  goal: string
  state: MissionState
  coordinatorSessionID: string
  /**
   * Opaque mission-record revision; equal to the value `MissionSummary.revision`
   * reports. It changes when the mission record changes, not when a run, usage
   * or session-model update lands; clients must invalidate cached detail on the
   * `changed`/`missionChanged` events.
   */
  revision?: string
  coordinatorModel?: string
  mainModel?: string
  /** Persisted isolation; omitted for legacy records that never stored it. */
  isolation?: "shared" | "worktree"
  /** Present only for a valid worktree-isolated mission record. */
  worktree?: TimelineWorktree
  createdAt: number
  updatedAt: number
  decisions: TimelineDecision[]
  decisionsTruncated?: boolean
  final?: { outcome: "verified" | "unverified" | "failed"; at: number }
  notices: TimelineNotice[]
  /** Resume times, newest last, when the store persists them. */
  resumedAt?: number[]
  /** The coordinator's own session usage and cost, read separately. */
  coordinator?: TimelineCoordinator
  /** Worker totals only; never includes the coordinator. */
  totals: TimelineTotals
  /** Worker cost plus coordinator cost when it is known. */
  total: TimelineTotal
  /** Oldest first. */
  runs: TimelineRun[]
  runsTruncated?: boolean
  partial?: boolean
}

export interface MissionsOutput {
  /** Newest first, bounded. */
  missions: MissionTimeline[]
  missionsTruncated?: boolean
  partial?: boolean
}

/** One row of the missions list: no runs, orders or usage. Optional means unknown, never zero. */
export interface MissionSummary {
  id: string
  goal: string // clipped like MissionTimeline.goal
  state: MissionState
  createdAt: number
  updatedAt: number
  /**
   * Opaque mission-record revision. It changes when the mission record changes,
   * not when a run, usage or session-model update lands; a stable value on a
   * finished mission only means the record did not change. Clients must
   * invalidate cached detail on `changed`/`missionChanged`.
   */
  revision: string
  isolation?: "shared" | "worktree"
  final?: { outcome: "verified" | "unverified" | "failed"; at: number }
  /** Count of open decisions, when known. */
  openDecisions?: number
  /**
   * Worker orders recorded across the mission, from the bounded detail cache.
   * Omitted when no detail read has completed, or when a run's order list was
   * truncated (a lower bound is never presented as a count).
   */
  workerCount?: number
  /** A detail read saw a `reviewed` run verdict. Omitted when unknown. */
  reviewed?: boolean
  /** Exact count of runs rooted at the coordinator, from a complete read. */
  runCount?: number
  /** Counts of stored run verdicts, from a complete read. Omitted when unknown. */
  verdicts?: {
    verified: number
    reviewed: number
    unverified: number
    failed: number
  }
  /** Summed worker token usage; omitted when no complete read computed it. */
  usage?: TimelineUsage
  /** Mission cost total when it is known without opening the full timeline (e.g. from a bounded server cache); omitted = unknown. */
  total?: TimelineTotal
}

/** Newest first, bounded. */
export interface MissionListOutput {
  missions: MissionSummary[]
  missionsTruncated?: boolean
  partial?: boolean
}

/** One mission's full timeline. `mission` is omitted when unknown or not owned. */
export interface MissionDetailOutput {
  mission?: MissionTimeline
  partial?: boolean
}

/** The read side of the mission store this module needs. Never writes. */
export interface TimelineMissionStore {
  listByMain(mainSessionID: string): Promise<MissionRef[]>
  get(id: string): Promise<MissionRecord | undefined>
  /**
   * Optional cheap listing: persisted main-index ids plus in-memory refs, with
   * no mission body opened. When present the reader bounds its own body reads.
   */
  listMainIndex?(mainSessionID: string): Promise<{ ids: string[]; refs: MissionRef[] }>
  /**
   * Optional write used only to persist collapsed-mission facts a detail read
   * already computed. Failure must be tolerable; the reader never depends on it.
   */
  recordSummaryFacts?(id: string, facts: MissionSummaryFacts): Promise<unknown>
}

export interface TimelineDeps {
  missions: TimelineMissionStore
  ledger: Pick<StatusLedgerStore, "listForStatus">
  /** Local pricing catalog, or a promise for one already being read. */
  rates?: ReadonlyMap<string, ModelRates> | Promise<ReadonlyMap<string, ModelRates>>
  /**
   * Read an actually stored session model within the deadline, using the same
   * host client the status tool uses. Absent or failing means unknown.
   */
  readModel?: (sessionID: string) => Promise<string | undefined>
  /**
   * Read the coordinator session's own usage within `timeoutMs`, using the same
   * bounded host read `orca_status` uses. Absent or failing means unknown.
   */
  readCoordinatorUsage?: (
    coordinatorSessionID: string,
    timeoutMs: number,
  ) => Promise<SessionUsage | undefined>
  /**
   * Optional async worktree-state read. It must not synchronously shell out on
   * the RPC path; the caller wires a bounded async adapter. Absent means
   * `commitsAhead`/`uncommitted` are simply omitted.
   */
  readWorktreeState?: (
    mission: MissionRecord,
    timeoutMs: number,
  ) => Promise<
    | { commitsAhead?: number; uncommitted?: boolean | number }
    | undefined
  >
  /** Absolute deadline shared with the caller (for example model catalog read). */
  deadlineAt?: number
  deadlineMs?: number
}

interface TextFlags {
  truncated: boolean
}

const STAGES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "returned",
  "verifying",
  "verified",
  "failed",
  "needs-input",
])

const VERDICTS: ReadonlySet<string> = new Set([
  "verified",
  "unverified",
  "failed",
  "reviewed",
])

function clip(value: unknown, max: number, flags: TextFlags): string {
  if (typeof value !== "string") return ""
  const clean = value.trim().replace(/\s+/g, " ")
  if (clean.length <= max) return clean
  flags.truncated = true
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/**
 * Clip a path or branch without rewriting it: consecutive spaces and tabs are
 * part of the value. A newline or NUL cannot be a path, so the whole worktree
 * projection is dropped rather than showing a mangled one.
 */
function clipPath(value: unknown, max: number, flags: TextFlags): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) return undefined
  if (value.length <= max) return value
  flags.truncated = true
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

function stageOf(value: unknown): TimelineStage {
  return typeof value === "string" && STAGES.has(value) ? (value as Stage) : "queued"
}

/**
 * Resolve within `ms`, or resolve `undefined` at the deadline. The task is not
 * cancelled (host calls are not abortable here), but the caller never waits on
 * it, so a hung optional read cannot hold the response.
 */
function withinDeadline<T>(task: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) {
    // The caller will not await the task. Attach a handler so a late rejection
    // is never reported as an unhandled rejection.
    void task.catch(() => {})
    return Promise.resolve(undefined)
  }
  return new Promise<T | undefined>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, ms)
    task.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
}

type CoordinatorRead =
  | { kind: "absent" }
  | { kind: "value"; value: SessionUsage | undefined }
  | { kind: "deadline" }
  | { kind: "error" }

/** Race one coordinator usage read against its cap and the overall deadline. */
function raceCoordinatorUsage(
  read: Promise<SessionUsage | undefined>,
  remainingMs: number,
): Promise<CoordinatorRead> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void read.catch(() => undefined)
      resolve({ kind: "deadline" })
    }, Math.max(0, remainingMs))

    read.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "value", value })
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "error" })
      },
    )
  })
}

function emptyTotals(): TimelineTotals {
  return {
    usageKnown: 0,
    usageUnknown: 0,
    costKnown: 0,
    costUnknown: 0,
    costEstimated: 0,
    costListPrice: 0,
  }
}

function addOrderTotals(
  totals: TimelineTotals,
  order: Order,
  rates: ReadonlyMap<string, ModelRates>,
): void {
  const usage = reportedUsage(order.usage)
  if (usage === null) {
    totals.usageUnknown += 1
  } else {
    totals.usageKnown += 1
    const sum = totals.usage ?? {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }
    sum.input += usage.input
    sum.output += usage.output
    sum.reasoning += usage.reasoning
    sum.cacheRead += usage.cacheRead
    sum.cacheWrite += usage.cacheWrite
    totals.usage = sum
  }

  const resolved = resolveCost(order, rates)
  if (resolved.cost === null) {
    totals.costUnknown += 1
  } else {
    totals.costKnown += 1
    totals.cost = (totals.cost ?? 0) + resolved.cost
    if (resolved.source === "estimated") totals.costEstimated += 1
    if (resolved.basis === "list-price") totals.costListPrice += 1
    if (resolved.savedCatalog === true) {
      totals.costSavedCatalog = (totals.costSavedCatalog ?? 0) + 1
    }
  }
}

function orderView(
  order: Order,
  flags: TextFlags,
  rates: ReadonlyMap<string, ModelRates>,
): TimelineOrder {
  const usage = reportedUsage(order.usage)
  const resolved = resolveCost(order, rates)
  const model =
    typeof order.sessionModel === "string" && order.sessionModel.trim() !== ""
      ? clip(order.sessionModel, TIMELINE_MAX_MODEL_CHARS, flags)
      : undefined
  const createdAt = finiteNumber(order.createdAt)
  const startedAt = finiteNumber(order.startedAt)
  const returnedAt = finiteNumber(order.returnedAt)
  const storedVerdict: VerificationVerdict | undefined =
    typeof order.verify?.verdict === "string" && VERDICTS.has(order.verify.verdict)
      ? (order.verify.verdict as VerificationVerdict)
      : undefined
  return {
    id: typeof order.id === "string" ? order.id : "",
    goal: clip(order.goal, TIMELINE_MAX_GOAL_CHARS, flags),
    agent: clip(order.agent, TIMELINE_MAX_AGENT_CHARS, flags),
    stage: stageOf(order.stage),
    ...(typeof order.childSessionID === "string" && order.childSessionID.length > 0
      ? { childSessionID: order.childSessionID }
      : {}),
    ...(model !== undefined ? { model } : {}),
    createdAt: createdAt ?? 0,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(returnedAt !== undefined ? { returnedAt } : {}),
    ...(usage !== null ? { usage } : {}),
    ...(resolved.cost !== null
      ? {
          cost: resolved.cost,
          ...(resolved.source !== null ? { costSource: resolved.source } : {}),
          ...(resolved.basis === "list-price" ? { costBasis: resolved.basis } : {}),
        }
      : {}),
    ...(storedVerdict !== undefined ? { verdict: storedVerdict } : {}),
    ...(isReportOnlyOrder(order) ? { reportOnly: true as const } : {}),
  }
}

/**
 * A run verdict is only reported from stored verification evidence. New records
 * persist the run-level verdict on `orca_verify`; legacy records derive it from
 * the per-order verdicts they do have, and with no evidence at all it is
 * omitted rather than guessed.
 *
 * A report-only run whose orders are all reviewed derives `reviewed` (reusing
 * the shared report-only helpers). A fan-out run is read-only and never shows a
 * proof verdict: only the non-proof `reviewed` outcome is passed through.
 *
 * Implemented in `mission/summary-facts.ts` so the persisted summary facts and
 * the detail timeline can never disagree about a run's verdict.
 */

function runVerifiedAt(run: Run): number | undefined {
  const stored = finiteNumber(run.verifiedAt)
  if (stored !== undefined) return stored
  let latest: number | undefined
  for (const order of run.orders) {
    const at = finiteNumber(order.verify?.at)
    if (at !== undefined && (latest === undefined || at > latest)) latest = at
  }
  return latest
}

function runView(
  run: Run,
  flags: TextFlags,
  rates: ReadonlyMap<string, ModelRates>,
): { view: TimelineRun; totals: TimelineTotals } {
  const totals = emptyTotals()
  for (const order of run.orders) addOrderTotals(totals, order, rates)
  // Timeline reads are chronological: keep the earliest orders when a run has
  // more than the bound so a later refresh can still show the start of the run.
  const selected = run.orders.slice(0, TIMELINE_MAX_ORDERS_PER_RUN)
  const criteria = finiteNumber(run.createdAt)
  const verifiedAt = runVerifiedAt(run)
  const verdict = runVerdict(run)
  return {
    view: {
      id: typeof run.id === "string" ? run.id : "",
      createdAt: criteria ?? 0,
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(verdict !== undefined ? { verdict } : {}),
      ...(run.fanout === true ? { fanout: true as const } : {}),
      orders: selected.map((order) => orderView(order, flags, rates)),
      ...(run.orders.length > selected.length ? { ordersTruncated: true } : {}),
    },
    totals,
  }
}

function mergeTotals(target: TimelineTotals, source: TimelineTotals): void {
  target.usageKnown += source.usageKnown
  target.usageUnknown += source.usageUnknown
  target.costKnown += source.costKnown
  target.costUnknown += source.costUnknown
  target.costEstimated += source.costEstimated
  target.costListPrice += source.costListPrice
  if (source.costSavedCatalog !== undefined) {
    target.costSavedCatalog = (target.costSavedCatalog ?? 0) + source.costSavedCatalog
  }
  if (source.usage !== undefined) {
    const sum = target.usage ?? {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }
    sum.input += source.usage.input
    sum.output += source.usage.output
    sum.reasoning += source.usage.reasoning
    sum.cacheRead += source.usage.cacheRead
    sum.cacheWrite += source.usage.cacheWrite
    target.usage = sum
  }
  if (source.cost !== undefined) target.cost = (target.cost ?? 0) + source.cost
}

function decisionViews(
  mission: MissionRecord,
  flags: TextFlags,
): { views: TimelineDecision[]; truncated: boolean } {
  const decisions = Array.isArray(mission.decisions) ? mission.decisions : []
  const open = decisions.filter(
    (decision) => decision.status !== "answered" && decision.status !== "superseded",
  )
  const closed = decisions
    .filter((decision) => decision.status === "answered" || decision.status === "superseded")
    .sort((left, right) => {
      const at = (finiteNumber(right.at) ?? 0) - (finiteNumber(left.at) ?? 0)
      return at || left.id.localeCompare(right.id)
    })
  // Every open decision stays visible; remaining room is filled with the newest
  // closed ones. When opens alone exceed the bound they are still all kept.
  const room = Math.max(0, TIMELINE_MAX_DECISIONS - open.length)
  const chosen = [...open, ...closed.slice(0, room)].sort((left, right) => {
    const at = (finiteNumber(left.at) ?? 0) - (finiteNumber(right.at) ?? 0)
    return at || left.id.localeCompare(right.id)
  })
  return {
    views: chosen.map((decision) => {
      const answeredAt = finiteNumber(decision.answeredAt)
      const askedAt = finiteNumber(decision.at)
      return {
        id: typeof decision.id === "string" ? decision.id : "",
        question: clip(decision.question, TIMELINE_MAX_QUESTION_CHARS, flags),
        askedAt: askedAt ?? 0,
        ...(answeredAt !== undefined ? { answeredAt } : {}),
        status:
          decision.status === "answered" || decision.status === "superseded"
            ? decision.status
            : "open",
      }
    }),
    truncated: chosen.length < decisions.length,
  }
}

function noticeViews(mission: MissionRecord): TimelineNotice[] {
  const notices: TimelineNotice[] = []
  for (const kind of ["stalled", "failed"] as const) {
    const notice = mission.notices?.[kind]
    const at = finiteNumber(notice?.at)
    if (at !== undefined) notices.push({ kind, at })
  }
  return notices
    .sort((left, right) => left.at - right.at)
    .slice(0, TIMELINE_MAX_NOTICES)
}

function finalView(
  mission: MissionRecord,
): { outcome: "verified" | "unverified" | "failed"; at: number } | undefined {
  const final = mission.final
  if (!final) return undefined
  if (final.outcome !== "verified" && final.outcome !== "unverified" && final.outcome !== "failed") {
    return undefined
  }
  const at = finiteNumber(final.at)
  if (at === undefined) return undefined
  return { outcome: final.outcome, at }
}

function resumedView(mission: MissionRecord): number[] | undefined {
  const raw = mission.resumedAt
  if (!Array.isArray(raw)) return undefined
  const times = raw.filter((value): value is number => finiteNumber(value) !== undefined)
  return times.length > 0 ? times.slice(-TIMELINE_MAX_RESUMED_AT) : undefined
}

/**
 * The persisted worktree record, projected only for a valid worktree mission.
 * Read-time `commitsAhead`/`uncommitted` are attached separately by the caller
 * when an injected async reader produced them within its cap.
 */
function worktreeView(
  mission: MissionRecord,
  flags: TextFlags,
): TimelineWorktree | undefined {
  if (mission.isolation !== "worktree") return undefined
  const worktree = mission.worktree
  if (!isValidWorktreeRecord(worktree)) return undefined
  const branch = clipPath(worktree.branch, TIMELINE_MAX_WORKTREE_CHARS, flags)
  const directory = clipPath(worktree.directory, TIMELINE_MAX_WORKTREE_CHARS, flags)
  if (branch === undefined || directory === undefined) return undefined
  let baseBranch: string | undefined
  if (typeof worktree.baseBranch === "string" && worktree.baseBranch.trim() !== "") {
    baseBranch = clipPath(worktree.baseBranch, TIMELINE_MAX_WORKTREE_CHARS, flags)
    if (baseBranch === undefined) return undefined
  }
  return {
    branch,
    directory,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
  }
}

/** A coordinator that was never read, with the same reason vocabulary as status. */
function unreadCoordinator(reason: string): CoordinatorCost {
  return {
    model: null,
    usage: null,
    cost: null,
    costSource: null,
    costBasis: null,
    ratesFrom: null,
    costReason: reason,
  }
}

/** One coordinator's resolved cost as an additive, fully optional view. */
function coordinatorView(cost: CoordinatorCost, flags: TextFlags): TimelineCoordinator {
  const model =
    cost.model === null ? "" : clip(cost.model, TIMELINE_MAX_MODEL_CHARS, flags)
  const reason =
    cost.costReason === null ? "" : clip(cost.costReason, TIMELINE_MAX_MODEL_CHARS, flags)
  return {
    ...(model.length > 0 ? { model } : {}),
    ...(cost.usage !== null ? { usage: { ...cost.usage } } : {}),
    ...(cost.cost !== null ? { cost: cost.cost } : {}),
    ...(cost.costSource !== null ? { costSource: cost.costSource } : {}),
    ...(cost.costBasis !== null ? { costBasis: cost.costBasis } : {}),
    ...(cost.costSavedCatalog === true ? { savedCatalog: true } : {}),
    ...(reason.length > 0
      ? { costReason: reason }
      : cost.costReason !== null
        ? { costReason: "cost unavailable" }
        : {}),
  }
}

/**
 * Worker cost plus coordinator cost when known, mirroring `StatusTotalCost`.
 * A workers-only figure is only returned with `includesCoordinator: false`.
 */
function missionTotal(
  totals: TimelineTotals,
  coordinator: TimelineCoordinator | undefined,
  workerRunsComplete: boolean,
): TimelineTotal {
  const includesCoordinator = coordinator?.cost !== undefined
  const cost = includesCoordinator
    ? (totals.cost ?? 0) + (coordinator.cost as number)
    : totals.costKnown > 0
      ? totals.cost
      : undefined
  return {
    ...(cost !== undefined ? { cost } : {}),
    includesCoordinator,
    estimated:
      totals.costEstimated > 0 ||
      (includesCoordinator && coordinator.costSource === "estimated"),
    listPrice:
      totals.costListPrice > 0 ||
      (includesCoordinator && coordinator.costBasis === "list-price"),
    ...((totals.costSavedCatalog ?? 0) > 0 ||
    (includesCoordinator && coordinator.savedCatalog === true)
      ? { savedCatalog: true }
      : {}),
    partial: !includesCoordinator || totals.costUnknown > 0 || !workerRunsComplete,
  }
}

export interface MissionTimelineInput {
  mission: MissionRecord
  runs: readonly Run[]
  runsTruncated: boolean
  rates: ReadonlyMap<string, ModelRates>
  coordinatorModel?: string
  mainModel?: string
  /** Already-resolved coordinator cost, when the caller read it. */
  coordinatorCost?: CoordinatorCost
  /** Read-time worktree state, when an injected async reader produced it. */
  worktreeState?: { commitsAhead?: number; uncommitted?: boolean | number }
}

/** Pure projection from an already-read mission and its root-scoped runs. */
export function buildMissionTimeline(input: MissionTimelineInput): MissionTimeline {
  const flags: TextFlags = { truncated: false }
  const totals = emptyTotals()
  const runs = [...input.runs].sort(
    (left, right) =>
      (finiteNumber(left.createdAt) ?? 0) - (finiteNumber(right.createdAt) ?? 0) ||
      left.id.localeCompare(right.id),
  )
  const runViews: TimelineRun[] = []
  let ordersTruncated = false
  for (const run of runs) {
    const { view, totals: runTotals } = runView(run, flags, input.rates)
    mergeTotals(totals, runTotals)
    if (view.ordersTruncated) ordersTruncated = true
    runViews.push(view)
  }

  const mission = input.mission
  const goal = clip(mission.goal, TIMELINE_MAX_GOAL_CHARS, flags)
  const decisions = decisionViews(mission, flags)
  const notices = noticeViews(mission)
  const final = finalView(mission)
  const resumedAt = resumedView(mission)
  const worktree = worktreeView(mission, flags)
  if (worktree !== undefined && input.worktreeState !== undefined) {
    const ahead = nonNegative(input.worktreeState.commitsAhead)
    if (ahead !== undefined) worktree.commitsAhead = ahead
    const uncommitted = input.worktreeState.uncommitted
    if (typeof uncommitted === "boolean") worktree.uncommitted = uncommitted
    else if (
      typeof uncommitted === "number" &&
      Number.isFinite(uncommitted) &&
      uncommitted >= 0
    ) {
      worktree.uncommitted = uncommitted > 0
    }
  }
  const coordinator =
    input.coordinatorCost !== undefined
      ? coordinatorView(input.coordinatorCost, flags)
      : undefined
  const total = missionTotal(totals, coordinator, !input.runsTruncated)
  // Compute partial only after every projection (run orders, decisions, goal,
  // notices, coordinator, worktree) has had a chance to clip or truncate.
  const partial =
    input.runsTruncated ||
    ordersTruncated ||
    decisions.truncated ||
    flags.truncated
  return {
    id: mission.id,
    goal,
    state: mission.state,
    coordinatorSessionID: mission.coordinatorSessionID,
    ...(input.coordinatorModel !== undefined
      ? { coordinatorModel: input.coordinatorModel }
      : {}),
    ...(input.mainModel !== undefined ? { mainModel: input.mainModel } : {}),
    ...(mission.isolation === "shared" || mission.isolation === "worktree"
      ? { isolation: mission.isolation }
      : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    createdAt: finiteNumber(mission.createdAt) ?? 0,
    updatedAt: finiteNumber(mission.updatedAt) ?? 0,
    revision: missionRevision(mission),
    decisions: decisions.views,
    ...(decisions.truncated ? { decisionsTruncated: true } : {}),
    ...(final !== undefined ? { final } : {}),
    notices,
    ...(resumedAt !== undefined ? { resumedAt } : {}),
    ...(coordinator !== undefined ? { coordinator } : {}),
    totals,
    total,
    runs: runViews,
    ...(input.runsTruncated ? { runsTruncated: true } : {}),
    ...(partial ? { partial } : {}),
  }
}

function modelValue(value: unknown, flags: TextFlags): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined
  return clip(value, TIMELINE_MAX_MODEL_CHARS, flags)
}

/**
 * Opaque mission-record revision. It pairs the record's monotonic revision with
 * its update time, so a record mutation always changes it and a finished
 * mission's value is stable across calls while the record is untouched.
 *
 * It deliberately does not cover ledger-run, usage or session-model updates:
 * those can change detail without bumping the mission record. Clients
 * invalidate cached detail on `changed`/`missionChanged`; this value is used by
 * the server's bounded total cache only together with explicit invalidation.
 */
export function missionRevision(
  mission: Pick<MissionRecord, "updatedAt" | "revision">,
): string {
  const updatedAt = finiteNumber(mission.updatedAt) ?? 0
  const revision =
    typeof mission.revision === "number" && Number.isFinite(mission.revision)
      ? Math.trunc(mission.revision)
      : 0
  return `${Math.trunc(updatedAt)}:${revision}`
}

/** Bound on the detail-derived mission total cache. */
export const TIMELINE_TOTAL_CACHE_LIMIT = 256
const missionTotalCache = new Map<string, TimelineTotal>()

/**
 * A few summary facts a detail read already knows. They let a collapsed
 * finished segment show a worker count and a reviewed outcome without opening
 * a body on the list path. Omitted keys mean unknown, never zero.
 */
interface MissionFacts {
  workerCount?: number
  reviewed?: boolean
}

const missionFactsCache = new Map<string, MissionFacts>()

/** Test/support hook: drop every cached mission total and summary fact. */
export function clearMissionTotalCache(): void {
  missionTotalCache.clear()
  missionFactsCache.clear()
}

/**
 * Drop every cached total for one mission. The host calls this whenever it
 * emits `changed`/`missionChanged`, because a run, usage or model update does
 * not necessarily bump the mission record revision.
 */
export function forgetMissionTotal(missionID: string): void {
  if (typeof missionID !== "string" || missionID.length === 0) return
  const prefix = `${missionID}\u0000`
  for (const key of [...missionTotalCache.keys()]) {
    if (key.startsWith(prefix)) missionTotalCache.delete(key)
  }
  for (const key of [...missionFactsCache.keys()]) {
    if (key.startsWith(prefix)) missionFactsCache.delete(key)
  }
}

function missionTotalKey(mainSessionID: string, id: string, revision: string): string {
  // The main session is part of the key so a stale/foreign ref can never pick
  // up another session's cached total, even for an equal id and revision.
  return `${id}\u0000${mainSessionID}\u0000${revision}`
}

function cachedMissionTotal(
  mainSessionID: string,
  id: string,
  revision: string,
): TimelineTotal | undefined {
  return missionTotalCache.get(missionTotalKey(mainSessionID, id, revision))
}

function cachedMissionFacts(
  mainSessionID: string,
  id: string,
  revision: string,
): MissionFacts | undefined {
  return missionFactsCache.get(missionTotalKey(mainSessionID, id, revision))
}

/**
 * Remember the summary facts a detail read already computed. The worker count
 * is only usable when every run and every order list was read completely; an
 * order list cut by the display cap would turn a lower bound into a count.
 */
function rememberMissionFacts(
  mainSessionID: string,
  timeline: MissionTimeline,
  ledgerComplete: boolean,
): void {
  if (timeline.revision === undefined) return
  const key = missionTotalKey(mainSessionID, timeline.id, timeline.revision)
  // Only a settled mission's worker count is stable enough to show from a
  // summary. An active mission is expanded anyway, so its detail is present.
  if (timeline.state !== "done" && timeline.state !== "failed") {
    missionFactsCache.delete(key)
    return
  }
  const complete =
    ledgerComplete &&
    !timeline.runsTruncated &&
    !timeline.runs.some((run) => run.ordersTruncated === true)
  const workerCount = complete
    ? timeline.runs.reduce((count, run) => count + run.orders.length, 0)
    : undefined
  const reviewed = timeline.runs.some((run) => run.verdict === "reviewed")
  if (workerCount === undefined && !reviewed) {
    missionFactsCache.delete(key)
    return
  }
  missionFactsCache.delete(key)
  missionFactsCache.set(key, {
    ...(workerCount !== undefined ? { workerCount } : {}),
    ...(reviewed ? { reviewed: true } : {}),
  })
  while (missionFactsCache.size > TIMELINE_TOTAL_CACHE_LIMIT) {
    const oldest = missionFactsCache.keys().next().value
    if (oldest === undefined) break
    missionFactsCache.delete(oldest)
  }
}

/**
 * Remember a detail total only when it is genuinely complete: the ledger read
 * was not truncated/unreadable/deadline-cut, and the total itself has no
 * unknown worker cost, missing coordinator cost or missing rates. Display
 * clipping (`timeline.partial`) is irrelevant here: a clipped goal or order
 * list still has a complete cost total.
 */
function rememberMissionTotal(
  mainSessionID: string,
  timeline: MissionTimeline,
  ledgerComplete: boolean,
): void {
  if (!ledgerComplete || timeline.total.partial || timeline.revision === undefined) return
  const key = missionTotalKey(mainSessionID, timeline.id, timeline.revision)
  if (missionTotalCache.has(key)) missionTotalCache.delete(key)
  missionTotalCache.set(key, timeline.total)
  while (missionTotalCache.size > TIMELINE_TOTAL_CACHE_LIMIT) {
    const oldest = missionTotalCache.keys().next().value
    if (oldest === undefined) break
    missionTotalCache.delete(oldest)
  }
}

interface MissionCandidate {
  id: string
  ref?: MissionRef
}

interface CandidateListing {
  candidates: MissionCandidate[]
  totalCandidates: number
  partial: boolean
  /** The cheap listing itself did not complete before the deadline. */
  failed: boolean
}

/**
 * Enumerate candidate missions from the cheap main index when the store offers
 * it, else from the refs-only legacy listing. No mission body is opened here.
 */
async function collectMissionCandidates(
  deps: TimelineDeps,
  mainSessionID: string,
  remaining: () => number,
): Promise<CandidateListing> {
  const candidates: MissionCandidate[] = []

  if (deps.missions.listMainIndex) {
    const index = await withinDeadline(
      deps.missions.listMainIndex(mainSessionID),
      remaining(),
    )
    if (index === undefined) {
      return { candidates: [], totalCandidates: 0, partial: true, failed: true }
    }
    const seen = new Set<string>()
    // In-memory refs are cheap and newest-first; persisted ids are append
    // ordered (oldest first), so reversing them approximates newest-first
    // without opening a body.
    const refs = index.refs
      .filter(
        (ref) =>
          ref &&
          typeof ref.id === "string" &&
          ref.id.length > 0 &&
          ref.mainSessionID === mainSessionID &&
          typeof ref.coordinatorSessionID === "string" &&
          ref.coordinatorSessionID.length > 0,
      )
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
    for (const ref of refs) {
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      candidates.push({ id: ref.id, ref })
    }
    for (let indexPosition = index.ids.length - 1; indexPosition >= 0; indexPosition -= 1) {
      const id = index.ids[indexPosition]
      if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue
      seen.add(id)
      candidates.push({ id })
    }
    return { candidates, totalCandidates: candidates.length, partial: false, failed: false }
  }

  // Legacy/test stores without the cheap listing: read the refs, then still
  // bound body reads by the cap and the deadline.
  let listed: MissionRef[] | undefined
  try {
    listed = await withinDeadline(deps.missions.listByMain(mainSessionID), remaining())
  } catch {
    listed = undefined
  }
  if (listed === undefined) {
    return { candidates: [], totalCandidates: 0, partial: true, failed: true }
  }
  const seen = new Set<string>()
  const ordered = [...listed].sort(
    (left, right) =>
      (finiteNumber(right?.updatedAt) ?? 0) - (finiteNumber(left?.updatedAt) ?? 0) ||
      String(left?.id ?? "").localeCompare(String(right?.id ?? "")),
  )
  for (const ref of ordered) {
    if (!ref || typeof ref.id !== "string" || ref.id.length === 0) continue
    if (ref.mainSessionID !== mainSessionID) continue
    if (typeof ref.coordinatorSessionID !== "string" || ref.coordinatorSessionID.length === 0) {
      continue
    }
    if (seen.has(ref.id)) continue
    seen.add(ref.id)
    candidates.push({ id: ref.id, ref })
  }
  return { candidates, totalCandidates: candidates.length, partial: false, failed: false }
}

interface MissionRunsRead {
  runs: Run[]
  runsTruncated: boolean
  partial: boolean
  /** Run budget consumed by this read, for the shared multi-mission budget. */
  consumed: number
}

/** Read only the ledger runs rooted at one mission's coordinator. */
async function readMissionRuns(
  deps: TimelineDeps,
  coordinatorSessionID: string,
  take: number,
  remaining: () => number,
): Promise<MissionRunsRead> {
  if (take <= 0) return { runs: [], runsTruncated: true, partial: true, consumed: 0 }
  const snapshot = await withinDeadline(
    deps.ledger.listForStatus(coordinatorSessionID, take),
    remaining(),
  )
  if (snapshot === undefined) {
    return { runs: [], runsTruncated: true, partial: true, consumed: 0 }
  }
  // Defence in depth: only runs rooted at this mission's coordinator may enter
  // its timeline, even if a faulty ledger returns a foreign one.
  const owned = snapshot.runs.filter(
    (entry) => entry.rootSessionID === coordinatorSessionID,
  )
  const runsTruncated =
    snapshot.truncated ||
    snapshot.unreadable > 0 ||
    owned.length !== snapshot.runs.length
  return {
    runs: owned,
    runsTruncated,
    partial: runsTruncated,
    consumed: Math.min(take, snapshot.runs.length + snapshot.unreadable),
  }
}

/** Optional live worktree state, capped and only for a live valid worktree mission. */
async function readWorktreeStateFor(
  deps: TimelineDeps,
  mission: MissionRecord,
  remaining: () => number,
): Promise<{ commitsAhead?: number; uncommitted?: boolean | number } | undefined> {
  if (
    deps.readWorktreeState === undefined ||
    mission.isolation !== "worktree" ||
    !isValidWorktreeRecord(mission.worktree) ||
    mission.final !== undefined ||
    remaining() <= 0
  ) {
    return undefined
  }
  const cap = Math.min(remaining(), TIMELINE_WORKTREE_STATE_TIMEOUT_MS)
  if (cap <= 0) return undefined
  return await withinDeadline(deps.readWorktreeState(mission, cap), cap)
}

/** One actually stored session model, capped and never the requested model. */
async function readModelWithin(
  deps: TimelineDeps,
  sessionID: string,
  remaining: () => number,
): Promise<{ model?: string; truncated: boolean }> {
  if (deps.readModel === undefined || remaining() <= 0) return { truncated: false }
  const read = await withinDeadline(
    deps.readModel(sessionID),
    Math.min(remaining(), 250),
  )
  if (read === undefined) return { truncated: false }
  const flags: TextFlags = { truncated: false }
  const model = modelValue(read, flags)
  return {
    ...(model !== undefined ? { model } : {}),
    truncated: flags.truncated,
  }
}

/** One coordinator usage read raced against its cap and the shared deadline. */
function readCoordinatorFor(
  deps: TimelineDeps,
  coordinatorSessionID: string,
  remaining: () => number,
): Promise<CoordinatorRead> {
  if (deps.readCoordinatorUsage === undefined) return Promise.resolve({ kind: "absent" })
  const remainingMs = remaining()
  if (remainingMs <= 0) return Promise.resolve({ kind: "deadline" })
  const timeoutMs = Math.min(TIMELINE_COORDINATOR_READ_TIMEOUT_MS, remainingMs)
  return raceCoordinatorUsage(
    Promise.resolve().then(() =>
      deps.readCoordinatorUsage!(coordinatorSessionID, timeoutMs),
    ),
    timeoutMs,
  )
}

/**
 * Project persisted summary facts onto a list row. Only additive, bounded
 * fields cross here; absent keys stay absent so unknown is never zero.
 */
function factsToSummary(facts: MissionSummaryFacts | undefined): Partial<MissionSummary> {
  if (facts === undefined) return {}
  return {
    ...(facts.workerCount !== undefined ? { workerCount: facts.workerCount } : {}),
    ...(facts.runCount !== undefined ? { runCount: facts.runCount } : {}),
    ...(facts.reviewed === true ? { reviewed: true as const } : {}),
    ...(facts.verdicts !== undefined ? { verdicts: { ...facts.verdicts } } : {}),
    ...(facts.usage !== undefined
      ? {
          usage: {
            input: facts.usage.input,
            output: facts.usage.output,
            reasoning: facts.usage.reasoning,
            cacheRead: facts.usage.cacheRead,
            cacheWrite: facts.usage.cacheWrite,
          },
        }
      : {}),
    ...(facts.total !== undefined
      ? {
          total: {
            ...(facts.total.cost !== undefined ? { cost: facts.total.cost } : {}),
            includesCoordinator: facts.total.includesCoordinator,
            estimated: facts.total.estimated,
            listPrice: facts.total.listPrice,
            ...(facts.total.savedCatalog === true ? { savedCatalog: true as const } : {}),
            partial: facts.total.partial,
          },
        }
      : {}),
  }
}

function finalFromRef(ref: MissionRef): MissionSummary["final"] | undefined {
  const final = ref.final
  if (!final) return undefined
  if (final.outcome !== "verified" && final.outcome !== "unverified" && final.outcome !== "failed") {
    return undefined
  }
  const at = finiteNumber(final.at)
  if (at === undefined) return undefined
  return { outcome: final.outcome, at }
}

/**
 * A summary from an enriched ref, or undefined when the ref lacks a field the
 * summary contract requires (createdAt/revision/final time) and a body read is
 * needed. A real store's refs carry all of them, so a refresh opens no bodies.
 */
function summaryFromRef(ref: MissionRef): MissionSummary | undefined {
  const createdAt = finiteNumber(ref.createdAt)
  const updatedAt = finiteNumber(ref.updatedAt)
  if (createdAt === undefined || updatedAt === undefined) return undefined
  if (typeof ref.revision !== "number" || !Number.isFinite(ref.revision)) return undefined
  const final = ref.final === undefined ? undefined : finalFromRef(ref)
  if (ref.final !== undefined && final === undefined) return undefined
  const flags: TextFlags = { truncated: false }
  const openDecisions = finiteNumber(ref.openDecisionCount)
  return {
    id: ref.id,
    goal: clip(ref.goal, TIMELINE_MAX_GOAL_CHARS, flags),
    state: ref.state,
    createdAt,
    updatedAt,
    revision: missionRevision({ updatedAt, revision: ref.revision }),
    ...(ref.isolation === "shared" || ref.isolation === "worktree"
      ? { isolation: ref.isolation }
      : {}),
    ...(final !== undefined ? { final } : {}),
    ...(openDecisions !== undefined && openDecisions >= 0
      ? { openDecisions: Math.floor(openDecisions) }
      : {}),
    ...factsToSummary(ref.summaryFacts),
  }
}

/** A summary straight from a mission body: still no ledger, usage, model or git. */
function summaryFromRecord(mission: MissionRecord): MissionSummary {
  const flags: TextFlags = { truncated: false }
  const open = Array.isArray(mission.decisions)
    ? mission.decisions.filter((decision) => decision.status === "open").length
    : 0
  const final = finalView(mission)
  return {
    id: mission.id,
    goal: clip(mission.goal, TIMELINE_MAX_GOAL_CHARS, flags),
    state: mission.state,
    createdAt: finiteNumber(mission.createdAt) ?? 0,
    updatedAt: finiteNumber(mission.updatedAt) ?? 0,
    revision: missionRevision(mission),
    ...(mission.isolation === "shared" || mission.isolation === "worktree"
      ? { isolation: mission.isolation }
      : {}),
    ...(final !== undefined ? { final } : {}),
    ...(open > 0 ? { openDecisions: open } : {}),
    ...factsToSummary(mission.summaryFacts),
  }
}

/**
 * Read the bounded mission summary list for one main session.
 *
 * This is the panel refresh path. It never reads ledger runs, coordinator
 * usage, session models or git state. Bodies are opened only for index entries
 * with no enriched ref, bounded by `TIMELINE_MISSION_LIMIT` and the shared
 * deadline, and the only cost information is a total already produced by a
 * detail read (bounded in-process cache keyed by mission id + revision).
 */
export async function readMissionList(
  deps: TimelineDeps,
  mainSessionID: string,
): Promise<MissionListOutput> {
  if (typeof mainSessionID !== "string" || mainSessionID.length === 0) {
    return { missions: [] }
  }
  const deadlineAt =
    deps.deadlineAt ?? Date.now() + Math.max(1, deps.deadlineMs ?? TIMELINE_BUDGET_MS)
  const remaining = (): number => deadlineAt - Date.now()

  const listing = await collectMissionCandidates(deps, mainSessionID, remaining)
  if (listing.failed) return { missions: [], partial: true }

  const missions: MissionSummary[] = []
  let partial = listing.partial
  let bodyReads = 0

  for (const candidate of listing.candidates) {
    if (missions.length >= TIMELINE_MISSION_LIMIT) break
    if (remaining() <= 0) {
      partial = true
      break
    }

    let summary = candidate.ref !== undefined ? summaryFromRef(candidate.ref) : undefined
    if (summary === undefined) {
      // A stale, foreign or unreadable index-only id costs one body read. Cap
      // the total so a corrupted index cannot turn one refresh into a scan.
      if (bodyReads >= TIMELINE_MAX_LIST_BODY_READS) {
        partial = true
        break
      }
      bodyReads += 1
      let mission: MissionRecord | undefined
      try {
        mission = await withinDeadline(deps.missions.get(candidate.id), remaining())
      } catch {
        mission = undefined
      }
      if (!mission) {
        partial = true
        continue
      }
      // Same ownership re-checks as the full timeline: a stale index or a
      // foreign record never crosses into this session's list.
      if (mission.mainSessionID !== mainSessionID || mission.id !== candidate.id) {
        partial = true
        continue
      }
      if (
        candidate.ref !== undefined &&
        mission.coordinatorSessionID !== candidate.ref.coordinatorSessionID
      ) {
        partial = true
        continue
      }
      if (
        typeof mission.coordinatorSessionID !== "string" ||
        mission.coordinatorSessionID.length === 0
      ) {
        partial = true
        continue
      }
      summary = summaryFromRecord(mission)
    }

    const total = cachedMissionTotal(mainSessionID, summary.id, summary.revision)
    const facts = cachedMissionFacts(mainSessionID, summary.id, summary.revision)
    const extras = {
      ...(total !== undefined ? { total } : {}),
      ...(facts?.workerCount !== undefined ? { workerCount: facts.workerCount } : {}),
      ...(facts?.reviewed === true ? { reviewed: true as const } : {}),
    }
    missions.push(
      Object.keys(extras).length > 0 ? { ...summary, ...extras } : summary,
    )
  }

  missions.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  )
  if (listing.totalCandidates > missions.length) partial = true

  return {
    missions,
    ...(listing.totalCandidates > missions.length ? { missionsTruncated: true } : {}),
    ...(partial ? { partial: true } : {}),
  }
}

/**
 * Read one mission's full bounded timeline.
 *
 * Ownership is re-checked against the full record: the record must be owned by
 * `mainSessionID`, its id must match the requested id, and its coordinator
 * session must be present. An unknown or foreign mission returns `{}` so the
 * RPC leaks nothing beyond "nothing here". The expensive optional reads —
 * ledger runs, coordinator usage, protocol/model lookup and worktree git state
 * — happen only here, for exactly this mission.
 */
export async function readMissionDetail(
  deps: TimelineDeps,
  mainSessionID: string,
  missionID: string,
): Promise<MissionDetailOutput> {
  if (
    typeof mainSessionID !== "string" ||
    mainSessionID.length === 0 ||
    typeof missionID !== "string" ||
    missionID.length === 0
  ) {
    return {}
  }
  const deadlineAt =
    deps.deadlineAt ?? Date.now() + Math.max(1, deps.deadlineMs ?? TIMELINE_BUDGET_MS)
  const remaining = (): number => deadlineAt - Date.now()
  const emptyRates = new Map<string, ModelRates>()
  const ratesTask =
    deps.rates === undefined ? undefined : Promise.resolve(deps.rates)
  if (ratesTask) void ratesTask.catch(() => {})

  let mission: MissionRecord | undefined
  try {
    mission = await withinDeadline(deps.missions.get(missionID), remaining())
  } catch {
    mission = undefined
  }
  if (!mission) {
    // A missing mission is nothing; a deadline hit is honestly partial.
    return remaining() <= 0 ? { partial: true } : {}
  }
  if (mission.mainSessionID !== mainSessionID || mission.id !== missionID) {
    return {}
  }
  if (
    typeof mission.coordinatorSessionID !== "string" ||
    mission.coordinatorSessionID.length === 0
  ) {
    return {}
  }

  let partial = false
  const runsRead = await readMissionRuns(
    deps,
    mission.coordinatorSessionID,
    TIMELINE_RUN_LIMIT,
    remaining,
  )
  if (runsRead.partial) partial = true

  const worktreeState = await readWorktreeStateFor(deps, mission, remaining)
  const coordinatorModel = await readModelWithin(
    deps,
    mission.coordinatorSessionID,
    remaining,
  )
  if (coordinatorModel.truncated) partial = true

  let rates: ReadonlyMap<string, ModelRates> = emptyRates
  if (ratesTask !== undefined) {
    const resolved = await withinDeadline(ratesTask, remaining())
    if (resolved !== undefined) rates = resolved
  }

  const mainModel = await readModelWithin(deps, mainSessionID, remaining)
  if (mainModel.truncated) partial = true

  const coordinatorRead = await readCoordinatorFor(
    deps,
    mission.coordinatorSessionID,
    remaining,
  )
  const coordinatorCost =
    coordinatorRead.kind === "absent"
      ? undefined
      : coordinatorRead.kind === "deadline"
        ? unreadCoordinator("coordinator session not read (deadline)")
        : coordinatorRead.kind === "error"
          ? unreadCoordinator("coordinator session unreadable")
          : resolveCoordinatorCost(coordinatorRead.value, rates)

  const timeline = buildMissionTimeline({
    mission,
    runs: runsRead.runs,
    runsTruncated: runsRead.runsTruncated,
    rates,
    ...(coordinatorModel.model !== undefined
      ? { coordinatorModel: coordinatorModel.model }
      : {}),
    ...(mainModel.model !== undefined ? { mainModel: mainModel.model } : {}),
    ...(coordinatorCost !== undefined ? { coordinatorCost } : {}),
    ...(worktreeState !== undefined ? { worktreeState } : {}),
  })
  if (timeline.partial) partial = true
  rememberMissionTotal(mainSessionID, timeline, !runsRead.runsTruncated)
  rememberMissionFacts(mainSessionID, timeline, !runsRead.runsTruncated)
  // Persist the same facts on the record so a later process can render the
  // collapsed segment without a ledger read. This is best-effort: a storage
  // failure must never change the detail read's result.
  if (deps.missions.recordSummaryFacts !== undefined) {
    try {
      await deps.missions.recordSummaryFacts(
        mission.id,
        buildMissionSummaryFacts({
          runs: runsRead.runs,
          coordinatorSessionID: mission.coordinatorSessionID,
          rates,
          ...(coordinatorRead.kind === "value" && coordinatorRead.value !== undefined
            ? { coordinatorUsage: coordinatorRead.value }
            : {}),
          complete: !runsRead.runsTruncated,
        }),
      )
    } catch {
      // Facts are an optimisation; the detail response still stands.
    }
  }

  return {
    mission: timeline,
    ...(partial ? { partial: true } : {}),
  }
}

/**
 * Read the bounded mission timeline for one main session.
 *
 * Ownership is re-checked here: only missions whose `mainSessionID` equals the
 * input are read, so a coordinator id or a foreign/unknown session returns an
 * empty list instead of another session's work. Runs are always root-scoped to
 * that mission's coordinator session on read; legacy runs rooted at the main
 * session never enter the result.
 *
 * Work is bounded end to end: at most `TIMELINE_MISSION_LIMIT` mission bodies are
 * opened, newest-first, and collection stops at the shared deadline rather than
 * discarding what was already read. A slow tail is reported through
 * `missionsTruncated`/`partial`, never by returning an empty list.
 */
export async function readMissionsTimeline(
  deps: TimelineDeps,
  mainSessionID: string,
): Promise<MissionsOutput> {
  if (typeof mainSessionID !== "string" || mainSessionID.length === 0) {
    return { missions: [] }
  }
  const deadlineAt =
    deps.deadlineAt ?? Date.now() + Math.max(1, deps.deadlineMs ?? TIMELINE_BUDGET_MS)
  const remaining = (): number => deadlineAt - Date.now()
  const emptyRates = new Map<string, ModelRates>()
  // The catalog read may already be in flight in the handler; it shares this
  // call's deadline and is only awaited after the ledger reads it is needed for.
  const ratesTask =
    deps.rates === undefined ? undefined : Promise.resolve(deps.rates)
  if (ratesTask) void ratesTask.catch(() => {})

  const listing = await collectMissionCandidates(deps, mainSessionID, remaining)
  if (listing.failed) return { missions: [], partial: true }
  const candidates = listing.candidates
  const totalCandidates = listing.totalCandidates
  let partial = listing.partial

  let budget = TIMELINE_RUN_LIMIT
  const collected: Array<{
    mission: MissionRecord
    runs: Run[]
    runsTruncated: boolean
    coordinatorModel?: string
    worktreeState?: { commitsAhead?: number; uncommitted?: boolean | number }
  }> = []

  for (const candidate of candidates) {
    if (collected.length >= TIMELINE_MISSION_LIMIT) break
    if (remaining() <= 0) break
    let mission: MissionRecord | undefined
    try {
      mission = await withinDeadline(deps.missions.get(candidate.id), remaining())
    } catch {
      mission = undefined
    }
    if (!mission) {
      // Unreadable/stale index entry: it was listed but cannot be shown.
      partial = true
      continue
    }
    // Re-check the full record, not just the projection: a stale index or a
    // foreign record must never cross into this session's timeline.
    if (mission.mainSessionID !== mainSessionID) {
      partial = true
      continue
    }
    if (mission.id !== candidate.id) {
      partial = true
      continue
    }
    if (
      candidate.ref !== undefined &&
      mission.coordinatorSessionID !== candidate.ref.coordinatorSessionID
    ) {
      partial = true
      continue
    }
    if (
      typeof mission.coordinatorSessionID !== "string" ||
      mission.coordinatorSessionID.length === 0
    ) {
      partial = true
      continue
    }

    // Core evidence first: the optional reads below may only spend whatever
    // remains of the shared budget.
    let runs: Run[] = []
    let runsTruncated = false
    if (budget <= 0) {
      runsTruncated = true
      partial = true
    } else {
      const slotsLeft = Math.max(1, Math.min(candidates.length, TIMELINE_MISSION_LIMIT) - collected.length)
      const take = Math.min(budget, Math.max(1, Math.floor(budget / slotsLeft)))
      const runsRead = await readMissionRuns(
        deps,
        mission.coordinatorSessionID,
        take,
        remaining,
      )
      runs = runsRead.runs
      runsTruncated = runsRead.runsTruncated
      if (runsRead.partial) partial = true
      budget -= runsRead.consumed
    }

    // Read-time worktree state is optional, async and capped to a small slice of
    // the remaining budget. It is only attempted for a live, valid worktree
    // mission; failure is silent and leaves the optional fields out.
    const worktreeState = await readWorktreeStateFor(deps, mission, remaining)

    const coordinatorModelRead = await readModelWithin(
      deps,
      mission.coordinatorSessionID,
      remaining,
    )
    if (coordinatorModelRead.truncated) partial = true
    const coordinatorModel = coordinatorModelRead.model

    collected.push({
      mission,
      runs,
      runsTruncated,
      ...(coordinatorModel !== undefined ? { coordinatorModel } : {}),
      ...(worktreeState !== undefined ? { worktreeState } : {}),
    })
  }

  // Everything listed but not shown is a truncation, whether the cap, a stale
  // entry or the deadline stopped the walk.
  if (totalCandidates > collected.length) {
    partial = true
  }

  let rates: ReadonlyMap<string, ModelRates> = emptyRates
  if (ratesTask !== undefined) {
    const resolved = await withinDeadline(ratesTask, remaining())
    if (resolved !== undefined) rates = resolved
  }

  let mainModel: string | undefined
  if (collected.length > 0) {
    const mainModelRead = await readModelWithin(deps, mainSessionID, remaining)
    if (mainModelRead.truncated) partial = true
    mainModel = mainModelRead.model
  }

  // Coordinator usage is read only when a reader was injected, with small
  // concurrency, a per-coordinator cap and the same overall deadline status
  // uses. An abandoned or failed read is unknown with a short reason.
  const coordinatorReads = new Map<string, CoordinatorRead>()
  if (deps.readCoordinatorUsage !== undefined && collected.length > 0) {
    const readCoordinator = deps.readCoordinatorUsage
    let cursor = 0
    let coordinatorDeadlineHit = false
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= collected.length) return
        const mission = collected[index]!.mission
        if (coordinatorDeadlineHit) {
          coordinatorReads.set(mission.id, { kind: "deadline" })
          continue
        }
        const remainingMs = remaining()
        if (remainingMs <= 0) {
          coordinatorDeadlineHit = true
          coordinatorReads.set(mission.id, { kind: "deadline" })
          continue
        }
        const timeoutMs = Math.min(TIMELINE_COORDINATOR_READ_TIMEOUT_MS, remainingMs)
        const raced = await raceCoordinatorUsage(
          Promise.resolve().then(() =>
            readCoordinator(mission.coordinatorSessionID, timeoutMs),
          ),
          timeoutMs,
        )
        if (raced.kind === "deadline") coordinatorDeadlineHit = true
        coordinatorReads.set(mission.id, raced)
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(TIMELINE_COORDINATOR_READ_CONCURRENCY, collected.length) },
        () => worker(),
      ),
    )
  }

  const missions: MissionTimeline[] = []
  for (const entry of collected) {
    const coordinatorRead = coordinatorReads.get(entry.mission.id) ?? { kind: "absent" }
    const coordinatorCost =
      coordinatorRead.kind === "absent"
        ? undefined
        : coordinatorRead.kind === "deadline"
          ? unreadCoordinator("coordinator session not read (deadline)")
          : coordinatorRead.kind === "error"
            ? unreadCoordinator("coordinator session unreadable")
            : resolveCoordinatorCost(coordinatorRead.value, rates)
    const timeline = buildMissionTimeline({
      mission: entry.mission,
      runs: entry.runs,
      runsTruncated: entry.runsTruncated,
      rates,
      ...(entry.coordinatorModel !== undefined
        ? { coordinatorModel: entry.coordinatorModel }
        : {}),
      ...(mainModel !== undefined ? { mainModel } : {}),
      ...(coordinatorCost !== undefined ? { coordinatorCost } : {}),
      ...(entry.worktreeState !== undefined ? { worktreeState: entry.worktreeState } : {}),
    })
    if (timeline.partial) partial = true
    missions.push(timeline)
  }
  missions.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  )

  return {
    missions,
    ...(totalCandidates > missions.length ? { missionsTruncated: true } : {}),
    ...(partial ? { partial } : {}),
  }
}

export type { TokenBreakdown }
