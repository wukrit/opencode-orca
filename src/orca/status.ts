/**
 * `orca_status`: one compact, strictly read-only answer for the current root's
 * existing runs.
 *
 * This is the Code Mode batched-read surface. It opens a bounded number of
 * existing run bodies and returns only what the orchestrator needs to route:
 * goals, stages, child bindings, actual session model/token evidence, and what
 * needs attention. It never dispatches, resumes, verifies, hydrates, compacts,
 * rebuilds a derived index, or calls a model, command or child tool.
 *
 * Verification is reported as recorded evidence, never as a current verdict:
 * a read-only snapshot cannot re-read the tree, so a ledger stage of `verified`
 * is rendered as returned work with a recorded verification. Raw prompts,
 * reports, checks and check output never enter the result.
 */

import type { MissionLookup, MissionRef } from "./authority.ts"
import { resolveCaller } from "./authority.ts"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import type { Decision, Order, Run, Stage, TokenBreakdown } from "./types.ts"
import { STATUS_RUN_HARD_CAP, STATUS_RUN_LIMIT } from "./ledger.ts"
import type { StatusLedgerStore } from "./ledger.ts"
import type { ModelRates } from "./pricing.ts"
import { loadRates, resolveCost } from "./pricing.ts"
import type { CoordinatorCost } from "./final-usage.ts"
import {
  readCoordinatorUsage as readCoordinatorSessionUsage,
  resolveCoordinatorCost,
} from "./final-usage.ts"
import type { SessionUsage } from "./usage.ts"

export const STATUS_TOOL_NAME = "status"
export const STATUS_TOOL_NAMESPACE = "orca"
/** Effective registry id: namespace `orca` + tool `status`. */
export const STATUS_EFFECTIVE_NAME = `${STATUS_TOOL_NAMESPACE}_${STATUS_TOOL_NAME}`
/** Exact Code Mode path the host exposes for this tool. */
export const STATUS_CODEMODE_PATH = `tools.${STATUS_TOOL_NAMESPACE}.${STATUS_TOOL_NAME}`
export const STATUS_MAX_ORDERS_PER_RUN = 50
export const STATUS_MAX_OPEN_DECISIONS = 10
export const STATUS_MAX_GOAL_CHARS = 240
export const STATUS_MAX_QUESTION_CHARS = 240
export const STATUS_MAX_OPTION_CHARS = 160
export const STATUS_MAX_OPTIONS = 8
export const STATUS_MAX_MODEL_CHARS = 160
/** Most mission entries one main-session status read may fan out to. */
export const STATUS_MISSION_LIMIT = 20
/**
 * Hard ceiling for one active mission's run bodies. An opt-in
 * `listForStatus` read may go past the default `STATUS_RUN_LIMIT` (20) up to
 * this documented cap; an active mission is read with the full cap instead of
 * a fair share.
 */
export const STATUS_ACTIVE_RUN_HARD_CAP = STATUS_RUN_HARD_CAP
/**
 * Per-active-mission run-body cap. Equal to the documented
 * `STATUS_ACTIVE_RUN_HARD_CAP`; kept as a named alias because the bounds block
 * and existing callers report the active cap under this name.
 */
export const STATUS_ACTIVE_MISSION_RUN_CAP = STATUS_ACTIVE_RUN_HARD_CAP
/**
 * Total run bodies one main-session status read may open across all roots.
 * Equal to the active-mission hard cap: a single active mission may spend the
 * whole read, and finished or legacy roots share only what it leaves. Raising
 * the active cap above this would make the advertised bound a lie.
 */
export const STATUS_TOTAL_RUN_BUDGET = 60
/** Wall-clock bound for the whole main-session status read. */
export const STATUS_READ_DEADLINE_MS = 2_500
/** Per-coordinator usage read cap; also bounded by the overall deadline. */
export const STATUS_COORDINATOR_READ_TIMEOUT_MS = 1_000
/** Most coordinator usage reads one status read runs at once. */
export const STATUS_COORDINATOR_READ_CONCURRENCY = 4

const STATUS_DESCRIPTION = [
  "Read compact, strictly read-only state for existing Orca runs: goals, stages, child",
  "sessions, model, token-breakdown and cost evidence, and what needs attention or",
  "verification. Call `orca_status` as `tools.orca.status({})`. `needsYou =",
  "ordersNeedingYou + standaloneDecisions`; do not add `openDecisions`. Never dispatches,",
  "resumes or verifies. No raw prompts or check output.",
].join(" ")

/**
 * Intervention kinds. Routine verification is deliberately not here: a stored
 * success is historical, and returned work awaiting a check is reported through
 * `verification`, not as an intervention the user must answer.
 */
export type StatusNeed = "input" | "decision" | "review" | "agent" | "info" | "failure"

export type StatusVerification = "recorded" | "pending"

export type StatusStage =
  | "queued"
  | "running"
  | "returned"
  | "verifying"
  | "failed"
  | "needs-input"

/** The host's five-part token breakdown; every field is a real count. */
export interface StatusUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

/** Sums over orders with a known breakdown; unknown orders are never zero-filled. */
export interface StatusUsageTotals extends StatusUsage {
  /** Orders with a reported breakdown. */
  known: number
  /** Orders whose breakdown is unavailable. */
  unknown: number
}

/** Cost totals; a partial total is always accompanied by its unknown count. */
export interface StatusCost {
  /** Orders with a resolved cost (host-reported or estimated). */
  known: number
  /** Orders whose cost could not be resolved. */
  unknown: number
  /** Sum over known orders, never zero-filled. */
  total: number
  /** Known orders whose cost is a local estimate, not a host figure. */
  estimated: number
  /** Estimated orders priced from another provider's catalog list price. */
  listPrice: number
}

/** The coordinator's own session cost, kept separate from worker totals. */
export interface StatusCoordinatorCost {
  model: string | null
  usage: StatusUsage | null
  /** Resolved USD cost; `null` means unknown, never a fabricated zero. */
  cost: number | null
  costSource: "host" | "estimated" | null
  costBasis: "list-price" | null
  costReason: string | null
}

/**
 * A mission or summary cost total. `includesCoordinator` is false when the
 * coordinator figure is missing, so `cost` is never silently a workers-only
 * number presented as the whole total.
 */
export interface StatusTotalCost {
  cost: number | null
  includesCoordinator: boolean
  estimated: boolean
  listPrice: boolean
  partial: boolean
}

export interface StatusOrderView {
  id: string
  goal: string
  stage: StatusStage
  agent: string
  childSessionID: string | null
  model: string | null
  /** Total child-session tokens; `null` means unknown, `0` is a real zero. */
  tokens: number | null
  /** Five-part breakdown; `null` means unknown (for example a legacy total-only record). */
  usage: StatusUsage | null
  /** Resolved USD cost; `null` means unknown, `0` is a real zero. */
  cost: number | null
  /** Why `cost` was produced; `null` only when `cost` is null. */
  costSource: "host" | "estimated" | null
  /** `list-price` when the estimate borrowed another provider's catalog price. */
  costBasis: "list-price" | null
  /** Short reason the cost is unknown; `null` when `cost` is known. */
  costReason: string | null
  /** An intervention, including a decision request; never routine verification. */
  need: StatusNeed | null
  /**
   * `recorded`: stored evidence exists but is historical, not a current verdict.
   * `pending`: returned work still awaiting a check.
   */
  verification: StatusVerification | null
}

export interface StatusDecisionView {
  id: string
  /** `ledger` is structured state; `report` is a needs-decision order report. */
  source: "ledger" | "report"
  /** The order that reported this decision, when the source is a report. */
  orderID: string | null
  question: string
  options: string[]
  recommendation: string | null
}

export interface StatusRunView {
  id: string
  /** True when this is a pre-refactor run rooted directly at the main session. */
  legacy: boolean
  active: boolean
  updatedAt: number
  /** Unique intervention units: order attention plus standalone decisions. */
  needsYou: number
  ordersNeedingYou: number
  /** Open decisions beyond the needs-decision orders that already account for them. */
  standaloneDecisions: number
  awaitingVerification: number
  recordedVerifications: number
  ordersTotal: number
  ordersShown: number
  ordersTruncated: boolean
  openDecisions: StatusDecisionView[]
  decisionsTotal: number
  decisionsTruncated: boolean
  /** Breakdown totals over every read order in this run. */
  usage: StatusUsageTotals
  /** Cost totals over every read order in this run. */
  cost: StatusCost
  orders: StatusOrderView[]
}

export interface StatusTokens {
  /** Orders with a reported total. */
  known: number
  /** Orders whose usage is unavailable. */
  unknown: number
  /** Sum over known orders; never zero-filled for unknown usage. */
  total: number
}

export interface StatusMissionDecisionView {
  id: string
  question: string
  options: string[]
  recommendation: string | null
}

export interface StatusMissionView {
  id: string
  state: string
  goal: string
  coordinatorSessionID: string
  updatedAt: number
  /** Open human decisions persisted on the mission itself. */
  openDecisions: StatusMissionDecisionView[]
  decisionsTotal: number
  decisionsTruncated: boolean
  /** The mission's final report, when one was escalated. */
  final: { outcome: string; summary: string } | null
  /** That coordinator's own bounded runs, root-scoped on read. */
  runs: StatusRunView[]
  /**
   * Exact indexed run count when the coordinator root was read; `null` when the
   * root was never read, so its run count is unknown rather than zero.
   */
  runsIndexed: number | null
  /** True when this mission's run list is not known to be complete. */
  runsTruncated: boolean
  /**
   * Indexed runs not returned for this mission; `null` when the root was never
   * read (unknown). `0` with `runsTruncated: false` means complete.
   */
  runsOmitted: number | null
  /** Breakdown totals over the mission's worker orders. */
  usage: StatusUsageTotals
  /** Worker cost totals only; never includes the coordinator. */
  cost: StatusCost
  /** Always false: `cost` is the workers' cost, not the mission total. */
  costIncludesCoordinator: false
  /** The coordinator's own session usage and cost, read separately. */
  coordinator: StatusCoordinatorCost
  /** Worker cost plus the coordinator cost when it is known. */
  totalCost: StatusTotalCost
  partial: boolean
}

/** Why the main-session status result is not complete. */
export type StatusOmissionReason =
  | "none"
  | "budget"
  | "deadline"
  | "cap"
  | "unreadable"
  | "missions"

/**
 * Honest accounting for a main-session status read: exactly what was not read.
 * Counts are non-negative; `null` means the value is unknown because the root
 * was never read (never a fabricated zero).
 */
export interface StatusOmitted {
  /** Owned missions with no run body read at all. */
  missions: number
  /** Of `missions`, how many are active (running/needs-decision/stalled). */
  activeMissions: number
  /** Indexed runs known but not returned, summed over roots that were read. */
  runs: number
  /** Roots whose run count is unknown because they were never read. */
  runsUnknownRoots: number
  /** Legacy main-rooted runs known but not returned; `null` when never read. */
  legacyRuns: number | null
  /** Active mission ids whose own indexed runs exceeded the per-mission cap. */
  activeCapHit: string[]
  /** True when any active mission is unread or not fully represented. */
  activeIncomplete: boolean
  /** The primary reason data is missing; `none` means everything was read. */
  reason: StatusOmissionReason
}

export interface StatusSummary {
  runsShown: number
  /** Known indexed runs only; unknown roots are in `omitted.runsUnknownRoots`. */
  runsIndexed: number
  runsTruncated: boolean
  /** Missions owned by this main session and the bounded slice shown. */
  missionsShown: number
  missionsTotal: number
  missionsTruncated: boolean
  ordersShown: number
  ordersTotal: number
  ordersTruncated: boolean
  running: number
  queued: number
  /**
   * Unique intervention units. `needsYou = ordersNeedingYou + standaloneDecisions`;
   * do not add `openDecisions` on top, because a needs-decision order and its
   * ledger decision are one unit.
   */
  needsYou: number
  ordersNeedingYou: number
  standaloneDecisions: number
  awaitingVerification: number
  recordedVerifications: number
  openDecisions: number
  decisionsTruncated: boolean
  failed: number
  unreadableRuns: number
  textTruncated: boolean
  partial: boolean
  tokens: StatusTokens
  /** Breakdown totals; `unknown` counts orders without a breakdown. */
  usage: StatusUsageTotals
  /** Worker cost totals only; never includes any coordinator cost. */
  cost: StatusCost
  /** Always false: `cost` is workers only. */
  costIncludesCoordinator: false
  /** Coordinator costs over rendered missions; `unknown` counts unread ones. */
  coordinatorCost: StatusCost
  /** Worker cost plus known coordinator costs, with explicit completeness. */
  totalCost: StatusTotalCost
}

export interface StatusBounds {
  /** Default per-root run cap for ordinary (non-active) reads. */
  maxRuns: number
  maxMissions: number
  /** Hard ceiling for one active mission's run bodies. */
  maxActiveMissionRuns: number
  /** Total run bodies one main-session read may open across all roots. */
  maxTotalRuns: number
  maxStatusMs: number
  maxOrdersPerRun: number
  maxOpenDecisionsPerRun: number
  maxGoalChars: number
  maxQuestionChars: number
  maxOptionChars: number
  maxModelChars: number
}

export interface StatusOutput {
  rootSessionID: string
  /** Legacy runs rooted directly at this main session (or the coordinator's own). */
  runs: StatusRunView[]
  /** Missions owned by the main session, with each coordinator's bounded runs. */
  missions: StatusMissionView[]
  summary: StatusSummary
  /** Exactly what this read omitted, and why. */
  omitted: StatusOmitted
  bounds: StatusBounds
}

interface TextFlags {
  truncated: boolean
}

/**
 * Validate the tool input. The current root session comes only from the tool
 * context, so any caller-supplied field (especially a root id) is rejected.
 */
export function validateStatusInput(raw: unknown): void {
  if (raw === undefined || raw === null) return
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("orca_status takes no input; call tools.orca.status({}).")
  }
  const keys = Object.keys(raw as Record<string, unknown>)
  if (keys.length === 0) return
  const shown = keys
    .slice(0, 4)
    .map((key) => JSON.stringify(key.length > 48 ? `${key.slice(0, 48)}…` : key))
    .join(", ")
  throw new Error(
    `orca_status takes no input; the current root session is implicit. Unexpected: ${shown}.`,
  )
}

function clip(value: unknown, max: number, flags: TextFlags): string {
  if (typeof value !== "string") return ""
  const clean = value.trim().replace(/\s+/g, " ")
  if (clean.length <= max) return clean
  flags.truncated = true
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Clip decision options and mark text truncation when the option list is cut. */
function decisionOptions(value: unknown, flags: TextFlags): string[] {
  const options = Array.isArray(value) ? value : []
  if (options.length > STATUS_MAX_OPTIONS) flags.truncated = true
  return options
    .slice(0, STATUS_MAX_OPTIONS)
    .map((option) => clip(option, STATUS_MAX_OPTION_CHARS, flags))
}

function reportedTokens(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

/** Validate a complete breakdown; any missing or malformed field means unknown. */
export function reportedUsage(value: unknown): StatusUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const raw = value as Partial<TokenBreakdown>
  const parts = [raw.input, raw.output, raw.reasoning, raw.cacheRead, raw.cacheWrite]
  if (!parts.every((part) => reportedTokens(part) !== null)) return null
  return {
    input: raw.input as number,
    output: raw.output as number,
    reasoning: raw.reasoning as number,
    cacheRead: raw.cacheRead as number,
    cacheWrite: raw.cacheWrite as number,
  }
}

export function emptyUsageTotals(): StatusUsageTotals {
  return {
    known: 0,
    unknown: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  }
}

export function emptyCostTotals(): StatusCost {
  return { known: 0, unknown: 0, total: 0, estimated: 0, listPrice: 0 }
}

/** Add one totals object into another in place (summary merging). */
function addUsageTotals(target: StatusUsageTotals, source: StatusUsageTotals): void {
  target.known += source.known
  target.unknown += source.unknown
  target.input += source.input
  target.output += source.output
  target.reasoning += source.reasoning
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
}

function addCostTotals(target: StatusCost, source: StatusCost): void {
  target.known += source.known
  target.unknown += source.unknown
  target.total += source.total
  target.estimated += source.estimated
  target.listPrice += source.listPrice
}

/** One coordinator's cost as a bounded, clipped public view. */
function coordinatorView(cost: CoordinatorCost, flags: TextFlags): StatusCoordinatorCost {
  const model =
    cost.model === null ? "" : clip(cost.model, STATUS_MAX_MODEL_CHARS, flags)
  const reason =
    cost.costReason === null ? "" : clip(cost.costReason, STATUS_MAX_MODEL_CHARS, flags)
  return {
    model: model.length > 0 ? model : null,
    usage: cost.usage === undefined || cost.usage === null ? null : { ...cost.usage },
    cost: cost.cost,
    costSource: cost.costSource,
    costBasis: cost.costBasis,
    costReason: reason.length > 0 ? reason : cost.costReason === null ? null : "cost unavailable",
  }
}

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

/** Add one mission's coordinator cost to the summary coordinator totals. */
function addCoordinatorCost(target: StatusCost, source: CoordinatorCost): void {
  if (source.cost === null) {
    target.unknown += 1
    return
  }
  target.known += 1
  target.total += source.cost
  if (source.costSource === "estimated") {
    target.estimated += 1
    if (source.costBasis === "list-price") target.listPrice += 1
  }
}

/**
 * Worker cost plus coordinator cost when known. A workers-only figure is only
 * returned with `includesCoordinator: false` and `partial: true`.
 */
function missionTotalCost(
  worker: StatusCost,
  coordinator: StatusCoordinatorCost,
  workerRunsComplete = true,
): StatusTotalCost {
  const includesCoordinator = coordinator.cost !== null
  const cost = includesCoordinator
    ? worker.total + (coordinator.cost as number)
    : worker.known > 0
      ? worker.total
      : null
  return {
    cost,
    includesCoordinator,
    estimated: worker.estimated > 0 || (includesCoordinator && coordinator.costSource === "estimated"),
    listPrice: worker.listPrice > 0 || (includesCoordinator && coordinator.costBasis === "list-price"),
    partial: !includesCoordinator || worker.unknown > 0 || !workerRunsComplete,
  }
}

/** Summary version of {@link missionTotalCost} over every rendered mission. */
function summaryTotalCost(
  worker: StatusCost,
  coordinator: StatusCost,
  coordinatorComplete: boolean,
  workerComplete = true,
): StatusTotalCost {
  const includesCoordinator = coordinatorComplete
  const hasKnown = worker.known > 0 || coordinator.known > 0
  const nothingKnown = worker.unknown > 0 || !coordinatorComplete || !workerComplete
  const cost = hasKnown ? worker.total + coordinator.total : nothingKnown ? null : 0
  return {
    cost,
    includesCoordinator,
    estimated: worker.estimated > 0 || coordinator.estimated > 0,
    listPrice: worker.listPrice > 0 || coordinator.listPrice > 0,
    partial: !coordinatorComplete || worker.unknown > 0 || !workerComplete,
  }
}

/** A single-root (legacy or coordinator-own) total has no coordinator leg. */
function workersOnlyTotalCost(
  worker: StatusCost,
  workerComplete = true,
): StatusTotalCost {
  const cost =
    worker.known > 0 ? worker.total : worker.unknown > 0 || !workerComplete ? null : 0
  return {
    cost,
    includesCoordinator: true,
    estimated: worker.estimated > 0,
    listPrice: worker.listPrice > 0,
    partial: worker.unknown > 0 || !workerComplete,
  }
}

/** Add one order's breakdown and resolved cost to running totals. */
function addOrderTotals(
  usage: StatusUsageTotals,
  cost: StatusCost,
  order: Order,
  rates: ReadonlyMap<string, ModelRates>,
): void {
  const breakdown = reportedUsage(order.usage)
  if (breakdown === null) {
    usage.unknown += 1
  } else {
    usage.known += 1
    usage.input += breakdown.input
    usage.output += breakdown.output
    usage.reasoning += breakdown.reasoning
    usage.cacheRead += breakdown.cacheRead
    usage.cacheWrite += breakdown.cacheWrite
  }

  const resolved = resolveCost(order, rates)
  if (resolved.cost === null) {
    cost.unknown += 1
  } else {
    cost.known += 1
    cost.total += resolved.cost
    if (resolved.source === "estimated") {
      cost.estimated += 1
      if (resolved.basis === "list-price") cost.listPrice += 1
    }
  }
}

/** Aggregate breakdown and cost totals over a set of orders. */
function aggregateTotals(
  orders: readonly Order[],
  rates: ReadonlyMap<string, ModelRates>,
): { usage: StatusUsageTotals; cost: StatusCost } {
  const usage = emptyUsageTotals()
  const cost = emptyCostTotals()
  for (const order of orders) addOrderTotals(usage, cost, order, rates)
  return { usage, cost }
}

function reportedModel(value: unknown, flags: TextFlags): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null
  return clip(value, STATUS_MAX_MODEL_CHARS, flags)
}

/**
 * A read-only stage: `verified` is historical evidence, not a current verdict,
 * so it is shown as returned work. The verification field carries the fact that
 * a result was recorded without asserting it still holds.
 */
function statusStage(stage: Stage): StatusStage {
  return stage === "verified" ? "returned" : stage
}

function orderNeed(order: Order): StatusNeed | null {
  if (order.stage === "needs-input") {
    switch (order.report?.status) {
      case "needs-decision":
        return "decision"
      case "needs-review":
        return "review"
      case "needs-agent":
        return "agent"
      case "needs-info":
        return "info"
      default:
        return "input"
    }
  }
  if (order.stage === "failed") return "failure"
  // Returned/verified work is a verification concern, not an intervention.
  return null
}

function orderVerification(order: Order): StatusVerification | null {
  // Any stored verify result is historical. The stage decides whether the
  // work is recorded or still awaiting a check; a stored success is never
  // presented as current proof.
  if (order.verify !== undefined) return "recorded"
  if (
    order.stage === "returned" ||
    order.stage === "verifying" ||
    order.stage === "verified"
  ) {
    return "pending"
  }
  return null
}

function orderUrgency(order: Order): number {
  if (orderNeed(order) !== null) return 0
  if (orderVerification(order) === "pending") return 1
  if (order.stage === "running") return 2
  if (order.stage === "queued") return 3
  if (order.stage === "verifying") return 4
  return 5
}

function newestFirst(left: StatusRunView, right: StatusRunView): number {
  return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
}

/**
 * True when a run still has work owed: any order that is not fully settled
 * (queued, running, needs-* or awaiting verification) or an open decision.
 */
function runHasOpenWork(run: Run): boolean {
  if ((run.decisions ?? []).some((decision) => decision.status === "open")) return true
  return run.orders.some((order) => orderUrgency(order) < 5)
}

function newestMissionFirst(left: MissionRef, right: MissionRef): number {
  return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
}

/**
 * Visible open decisions for one run.
 *
 * Structured ledger decisions win when present. When they are absent (the
 * current production path for a child's needs-decision report), each
 * needs-decision order report contributes its own decision surface so the
 * question is still visible. Counting is explicit: `standaloneDecisions` is the
 * number beyond the needs-decision orders already counted by
 * `ordersNeedingYou`, so `needsYou` never double-counts the same unit.
 */
function decisionViews(run: Run, flags: TextFlags): {
  views: StatusDecisionView[]
  total: number
  truncated: boolean
  standalone: number
} {
  const time = (decision: Decision): number =>
    Number.isFinite(decision.at) ? decision.at : 0
  const ledgerOpen = (run.decisions ?? [])
    .filter((decision) => decision.status === "open")
    .sort((left, right) => time(right) - time(left) || left.id.localeCompare(right.id))
  const decisionOrders = run.orders.filter((order) => orderNeed(order) === "decision")

  if (ledgerOpen.length > 0) {
    const selected = ledgerOpen.slice(0, STATUS_MAX_OPEN_DECISIONS)
    return {
      views: selected.map((decision) => ({
        id: decision.id,
        source: "ledger" as const,
        orderID: null,
        question: clip(decision.question, STATUS_MAX_QUESTION_CHARS, flags),
        options: decisionOptions(decision.options, flags),
        recommendation:
          decision.recommendation === undefined
            ? null
            : clip(decision.recommendation, STATUS_MAX_OPTION_CHARS, flags),
      })),
      total: ledgerOpen.length,
      truncated: ledgerOpen.length > selected.length,
      // A needs-decision order and a ledger decision are one intervention unit
      // when the run has both; only decisions beyond the order count add.
      standalone: Math.max(0, ledgerOpen.length - decisionOrders.length),
    }
  }

  const selected = decisionOrders.slice(0, STATUS_MAX_OPEN_DECISIONS)
  return {
    views: selected.map((order) => {
      const decision = order.report?.decision
      return {
        id: `report:${order.id}`,
        source: "report" as const,
        orderID: order.id,
        question: clip(decision?.question, STATUS_MAX_QUESTION_CHARS, flags),
        options: decisionOptions(decision?.options, flags),
        recommendation:
          decision?.recommendation === undefined
            ? null
            : clip(decision.recommendation, STATUS_MAX_OPTION_CHARS, flags),
      }
    }),
    total: decisionOrders.length,
    truncated: decisionOrders.length > selected.length,
    // Every report decision corresponds to a needs-decision order already in
    // `ordersNeedingYou`, so none is standalone.
    standalone: 0,
  }
}

function orderView(
  order: Order,
  flags: TextFlags,
  rates: ReadonlyMap<string, ModelRates>,
): StatusOrderView {
  const resolved = resolveCost(order, rates)
  return {
    id: order.id,
    goal: clip(order.goal, STATUS_MAX_GOAL_CHARS, flags),
    stage: statusStage(order.stage),
    agent: typeof order.agent === "string" ? order.agent : "",
    childSessionID:
      typeof order.childSessionID === "string" && order.childSessionID.length > 0
        ? order.childSessionID
        : null,
    model: reportedModel(order.sessionModel, flags),
    tokens: reportedTokens(order.tokens),
    usage: reportedUsage(order.usage),
    cost: resolved.cost,
    costSource: resolved.source,
    costBasis: resolved.basis === "list-price" ? "list-price" : null,
    costReason:
      resolved.cost === null
        ? clip(resolved.reason ?? "cost unavailable", STATUS_MAX_MODEL_CHARS, flags)
        : null,
    need: orderNeed(order),
    verification: orderVerification(order),
  }
}

/** Keep urgent work visible when one run has more orders than the bound. */
function selectOrders(run: Run): Order[] {
  const ranked = run.orders.map((order, index) => ({ order, index, urgency: orderUrgency(order) }))
  ranked.sort((left, right) => left.urgency - right.urgency || left.index - right.index)
  return ranked
    .slice(0, STATUS_MAX_ORDERS_PER_RUN)
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.order)
}

function runView(
  run: Run,
  activeID: string | undefined,
  flags: TextFlags,
  legacy: boolean,
  rates: ReadonlyMap<string, ModelRates>,
): StatusRunView {
  const decisions = decisionViews(run, flags)
  const shown = selectOrders(run)
  const ordersNeedingYou = run.orders.filter((order) => orderNeed(order) !== null).length
  const verification = run.orders.map(orderVerification)
  const totals = aggregateTotals(run.orders, rates)
  return {
    id: run.id,
    legacy,
    active: run.id === activeID,
    updatedAt: run.updatedAt,
    needsYou: ordersNeedingYou + decisions.standalone,
    ordersNeedingYou,
    standaloneDecisions: decisions.standalone,
    awaitingVerification: verification.filter((value) => value === "pending").length,
    recordedVerifications: verification.filter((value) => value === "recorded").length,
    ordersTotal: run.orders.length,
    ordersShown: shown.length,
    ordersTruncated: run.orders.length > shown.length,
    openDecisions: decisions.views,
    decisionsTotal: decisions.total,
    decisionsTruncated: decisions.truncated,
    usage: totals.usage,
    cost: totals.cost,
    orders: shown.map((order) => orderView(order, flags, rates)),
  }
}

/**
 * Build the public result from an already-read, root-scoped snapshot. Pure, so
 * tests can exercise bounds and unknown-vs-zero usage without a host.
 */
export function buildStatusOutput(
  rootSessionID: string,
  snapshot: {
    runs: readonly Run[]
    indexedRuns: number
    truncated: boolean
    unreadable: number
    activeID?: string
  },
  legacy = false,
  rates: ReadonlyMap<string, ModelRates> = new Map(),
): StatusOutput {
  const flags: TextFlags = { truncated: false }
  // Re-check ownership here even though the ledger checks it: a faulty store
  // must never get a foreign root's run rendered under this root. A rejected
  // body is counted as unreadable and makes the snapshot partial.
  const accepted = snapshot.runs.filter((run) => run.rootSessionID === rootSessionID)
  const rejected = snapshot.runs.length - accepted.length
  const unreadable = snapshot.unreadable + rejected
  const truncated = snapshot.truncated || rejected > 0
  const byRunID = new Map(accepted.map((run) => [run.id, run] as const))

  const runs = accepted
    .map((run) => runView(run, snapshot.activeID, flags, legacy, rates))
    .sort((left, right) => {
      // Presentation order inside one root: runs that still owe work lead
      // fully settled runs, newest first within each group.
      const leftOpen = runHasOpenWork(byRunID.get(left.id)!)
      const rightOpen = runHasOpenWork(byRunID.get(right.id)!)
      if (leftOpen !== rightOpen) return leftOpen ? -1 : 1
      return newestFirst(left, right)
    })

  let running = 0
  let queued = 0
  let failed = 0
  let ordersNeedingYou = 0
  let standaloneDecisions = 0
  let awaitingVerification = 0
  let recordedVerifications = 0
  let openDecisions = 0
  let ordersTotal = 0
  let ordersShown = 0
  let decisionsTruncated = false
  let tokensKnown = 0
  let tokensUnknown = 0
  let tokensTotal = 0
  const usage = emptyUsageTotals()
  const cost = emptyCostTotals()

  for (const run of accepted) {
    ordersTotal += run.orders.length
    for (const order of run.orders) {
      if (order.stage === "running") running += 1
      if (order.stage === "queued") queued += 1
      if (order.stage === "failed") failed += 1
      if (orderNeed(order) !== null) ordersNeedingYou += 1
      const verification = orderVerification(order)
      if (verification === "pending") awaitingVerification += 1
      if (verification === "recorded") recordedVerifications += 1
      const tokens = reportedTokens(order.tokens)
      if (tokens === null) {
        tokensUnknown += 1
      } else {
        tokensKnown += 1
        tokensTotal += tokens
      }
      addOrderTotals(usage, cost, order, rates)
    }
    const decisions = decisionViews(run, flags)
    openDecisions += decisions.total
    standaloneDecisions += decisions.standalone
    if (decisions.truncated) decisionsTruncated = true
  }
  for (const run of runs) {
    ordersShown += run.ordersShown
    if (run.decisionsTruncated) decisionsTruncated = true
  }

  const needsYou = ordersNeedingYou + standaloneDecisions
  const ordersTruncated = ordersTotal > ordersShown
  // Never undercount: at least the index gap and at least every unreadable
  // body. A returned unindexed active run must not hide a missing indexed one.
  const runsOmitted = Math.max(0, snapshot.indexedRuns - runs.length, unreadable)
  const runsTruncated = truncated || unreadable > 0 || runsOmitted > 0
  const partial =
    runsTruncated ||
    ordersTruncated ||
    decisionsTruncated ||
    flags.truncated
  const singleRootTotal = workersOnlyTotalCost(cost, !runsTruncated)
  // The coordinator-role single-root view does not read the coordinator's own
  // session usage, so its total is explicitly not a coordinator-inclusive one.
  const totalCost = legacy
    ? singleRootTotal
    : { ...singleRootTotal, includesCoordinator: false, partial: true }

  return {
    rootSessionID,
    runs,
    missions: [],
    omitted: {
      missions: 0,
      activeMissions: 0,
      // This single-root view reports the omitted bodies under its own root.
      runs: runsOmitted,
      runsUnknownRoots: 0,
      legacyRuns: legacy ? runsOmitted : null,
      activeCapHit: [],
      activeIncomplete: false,
      reason:
        runsOmitted === 0 && unreadable === 0 && !snapshot.truncated
          ? "none"
          : snapshot.truncated
            ? "cap"
            : "unreadable",
    },
    summary: {
      runsShown: runs.length,
      runsIndexed: snapshot.indexedRuns,
      runsTruncated,
      missionsShown: 0,
      missionsTotal: 0,
      missionsTruncated: false,
      ordersShown,
      ordersTotal,
      ordersTruncated,
      running,
      queued,
      needsYou,
      ordersNeedingYou,
      standaloneDecisions,
      awaitingVerification,
      recordedVerifications,
      openDecisions,
      decisionsTruncated,
      failed,
      unreadableRuns: unreadable,
      textTruncated: flags.truncated,
      partial,
      tokens: {
        known: tokensKnown,
        unknown: tokensUnknown,
        total: tokensTotal,
      },
      usage,
      cost,
      costIncludesCoordinator: false,
      coordinatorCost: emptyCostTotals(),
      totalCost,
    },
    bounds: {
      maxRuns: STATUS_RUN_LIMIT,
      maxMissions: STATUS_MISSION_LIMIT,
      maxActiveMissionRuns: STATUS_ACTIVE_MISSION_RUN_CAP,
      maxTotalRuns: STATUS_TOTAL_RUN_BUDGET,
      maxStatusMs: STATUS_READ_DEADLINE_MS,
      maxOrdersPerRun: STATUS_MAX_ORDERS_PER_RUN,
      maxOpenDecisionsPerRun: STATUS_MAX_OPEN_DECISIONS,
      maxGoalChars: STATUS_MAX_GOAL_CHARS,
      maxQuestionChars: STATUS_MAX_QUESTION_CHARS,
      maxOptionChars: STATUS_MAX_OPTION_CHARS,
      maxModelChars: STATUS_MAX_MODEL_CHARS,
    },
  }
}

/** A bounded partial result for a single root the deadline never reached. */
function buildDeadlineStatusOutput(
  rootSessionID: string,
  rates: ReadonlyMap<string, ModelRates>,
): StatusOutput {
  const output = buildStatusOutput(
    rootSessionID,
    { runs: [], indexedRuns: 0, truncated: true, unreadable: 0 },
    false,
    rates,
  )
  output.omitted.reason = "deadline"
  output.omitted.runsUnknownRoots = 1
  return output
}

/**
 * Bounded view of the decisions persisted on a mission record. These are
 * human-facing attention units independent of the per-run ledger decisions.
 */
function missionDecisionViews(
  mission: MissionRef,
  flags: TextFlags,
): { views: StatusMissionDecisionView[]; total: number; truncated: boolean } {
  const open = Array.isArray(mission.openDecisions) ? mission.openDecisions : []
  const selected = open.slice(0, STATUS_MAX_OPEN_DECISIONS)
  const stored =
    typeof mission.openDecisionCount === "number" &&
    Number.isFinite(mission.openDecisionCount) &&
    mission.openDecisionCount >= 0
      ? Math.floor(mission.openDecisionCount)
      : 0
  // A stale stored count must never undercount the decisions actually present.
  const reported = Math.max(stored, open.length)
  return {
    views: selected.map((decision) => ({
      id: typeof decision.id === "string" ? decision.id : "",
      question: clip(decision.question, STATUS_MAX_QUESTION_CHARS, flags),
      options: decisionOptions(decision.options, flags),
      recommendation:
        decision.recommendation === undefined
          ? null
          : clip(decision.recommendation, STATUS_MAX_OPTION_CHARS, flags),
    })),
    total: reported,
    truncated: reported > selected.length,
  }
}

function missionFinalView(
  mission: MissionRef,
  flags: TextFlags,
): { outcome: string; summary: string } | null {
  if (!mission.final) return null
  return {
    outcome: clip(mission.final.outcome, 40, flags),
    summary: clip(mission.final.summary, STATUS_MAX_GOAL_CHARS, flags),
  }
}

/** Mission states that make a mission active (never dropped for finished work). */
const ACTIVE_MISSION_STATES: ReadonlySet<string> = new Set([
  "running",
  "needs-decision",
  "stalled",
])

function isActiveMissionState(state: string): boolean {
  return ACTIVE_MISSION_STATES.has(state.trim().toLowerCase())
}

/** Active read order: needs-decision, then running, then stalled. */
function activeMissionPriority(state: string): number {
  switch (state.trim().toLowerCase()) {
    case "needs-decision":
      return 0
    case "running":
      return 1
    case "stalled":
      return 2
    default:
      return 3
  }
}

function activeMissionFirst(left: MissionRef, right: MissionRef): number {
  return (
    activeMissionPriority(left.state) - activeMissionPriority(right.state) ||
    newestMissionFirst(left, right)
  )
}

function emptyStatusSnapshot(truncated: boolean): {
  runs: Run[]
  indexedRuns: number
  truncated: boolean
  unreadable: number
} {
  return { runs: [], indexedRuns: 0, truncated, unreadable: 0 }
}

/**
 * Registration-time bound for one status tool call. Not a tool input: the
 * public tool still takes no arguments. Clamped to the exported deadline.
 */
export interface StatusRegistrationOptions {
  deadlineMs?: number
}

/** Injected coordinator usage reader; the default reports it as unreadable. */
export type StatusCoordinatorUsageReader = (
  coordinatorSessionID: string,
  timeoutMs: number,
) => Promise<SessionUsage | undefined>

/** Injectable read bounds, so tests can exercise the budget and deadline. */
export interface StatusReadOptions {
  missionLimit?: number
  totalRunBudget?: number
  activeRunCap?: number
  deadlineMs?: number
  now?: () => number
  rates?: ReadonlyMap<string, ModelRates>
  /** Defaults to an unreadable coordinator, so pure callers need no host. */
  readCoordinatorUsage?: StatusCoordinatorUsageReader
}

type StatusReadRace =
  | { kind: "value"; value: Awaited<ReturnType<StatusLedgerStore["listForStatus"]>> }
  | { kind: "deadline" }
  | { kind: "error"; error: unknown }

/**
 * Race one bounded ledger read against the remaining wall-clock budget. A read
 * that loses is abandoned, and its eventual rejection is observed so it can
 * never surface as an unhandled rejection.
 */
function raceStatusRead(
  read: Promise<Awaited<ReturnType<StatusLedgerStore["listForStatus"]>>>,
  remainingMs: number,
): Promise<StatusReadRace> {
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
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "error", error })
      },
    )
  })
}

type CoordinatorReadRace =
  | { kind: "value"; value: SessionUsage | undefined }
  | { kind: "deadline" }
  | { kind: "error"; error: unknown }

/** Race one coordinator usage read against its cap and the overall deadline. */
function raceCoordinatorUsage(
  read: Promise<SessionUsage | undefined>,
  remainingMs: number,
): Promise<CoordinatorReadRace> {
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
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "error", error })
      },
    )
  })
}

type DeadlineRace<T> =
  | { kind: "value"; value: T }
  | { kind: "deadline" }
  | { kind: "error"; error: unknown }

/**
 * Race any awaited status step against the remaining wall clock. An abandoned
 * promise keeps an observing rejection handler, so a late failure never
 * becomes an unhandled rejection.
 */
function raceDeadline<T>(task: Promise<T>, remainingMs: number): Promise<DeadlineRace<T>> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void task.catch(() => undefined)
      resolve({ kind: "deadline" })
    }, Math.max(0, remainingMs))

    task.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "value", value })
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: "error", error })
      },
    )
  })
}

/**
 * A main-session read selects EVERY active mission first, reads each with the
 * full per-mission hard cap (`STATUS_ACTIVE_RUN_HARD_CAP`, currently 60), and
 * only then spends what is left on finished missions (newest first, fair share
 * each) and finally on legacy main-rooted runs.
 *
 * The whole read is bounded by a total run-body budget and a wall-clock
 * deadline. Every root not reached is counted in `omitted` with an honest
 * reason; a mission whose root was never read reports unknown (null) run
 * counts rather than a fabricated zero.
 */
export async function buildMainStatusOutput(
  store: StatusLedgerStore,
  mainSessionID: string,
  missions: readonly MissionRef[],
  options: StatusReadOptions = {},
): Promise<StatusOutput> {
  const requestedLimit = options.missionLimit ?? STATUS_MISSION_LIMIT
  const missionLimit = Math.max(
    1,
    Math.min(
      STATUS_MISSION_LIMIT,
      Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : STATUS_MISSION_LIMIT,
    ),
  )
  const requestedActiveCap = options.activeRunCap ?? STATUS_ACTIVE_MISSION_RUN_CAP
  const activeCap = Math.max(
    1,
    Math.min(
      STATUS_ACTIVE_MISSION_RUN_CAP,
      Number.isFinite(requestedActiveCap) ? Math.floor(requestedActiveCap) : STATUS_ACTIVE_MISSION_RUN_CAP,
    ),
  )
  const requestedBudget = options.totalRunBudget ?? STATUS_TOTAL_RUN_BUDGET
  // Never let an internal option exceed the bound the result advertises.
  const totalBudget = Math.min(
    STATUS_TOTAL_RUN_BUDGET,
    Math.max(
      activeCap,
      Number.isFinite(requestedBudget) ? Math.floor(requestedBudget) : STATUS_TOTAL_RUN_BUDGET,
    ),
  )
  const requestedDeadline = options.deadlineMs ?? STATUS_READ_DEADLINE_MS
  const deadlineMs =
    Number.isFinite(requestedDeadline) && requestedDeadline >= 0
      ? Math.min(STATUS_READ_DEADLINE_MS, requestedDeadline)
      : STATUS_READ_DEADLINE_MS
  const now = options.now ?? Date.now
  const deadlineAt = now() + deadlineMs
  const rates = options.rates ?? new Map()

  // Re-check ownership on this read path: a lookup result must never fan a
  // foreign main session's mission into this result.
  const owned = missions.filter((mission) => mission.mainSessionID === mainSessionID)
  const activeOwned = owned.filter((mission) => isActiveMissionState(mission.state))
  const finishedOwned = owned.filter((mission) => !isActiveMissionState(mission.state))
  activeOwned.sort(activeMissionFirst)
  finishedOwned.sort(newestMissionFirst)

  // Active missions are selected before any finished mission. The mission
  // entry limit still applies, so an excess of active missions is omitted and
  // counted rather than silently displacing nothing.
  const renderedActive = activeOwned.slice(0, missionLimit)
  const renderedFinished = finishedOwned.slice(0, Math.max(0, missionLimit - renderedActive.length))
  const selected = [...renderedActive, ...renderedFinished]

  // A duplicate coordinator root is rendered once; later missions on the same
  // root are shown with no runs and are never read or summed twice. Empty or
  // main-session bindings are never read as coordinator roots.
  const skippedMissions = new Map<string, string>()
  const readableMissions: MissionRef[] = []
  const seenCoordinators = new Set<string>()
  for (const mission of selected) {
    const coordinatorID = mission.coordinatorSessionID
    if (
      typeof coordinatorID !== "string" ||
      coordinatorID.length === 0 ||
      coordinatorID === mainSessionID
    ) {
      skippedMissions.set(mission.id, "coordinator session not read (invalid binding)")
      continue
    }
    if (seenCoordinators.has(coordinatorID)) {
      skippedMissions.set(mission.id, "coordinator session not read (duplicate root)")
      continue
    }
    seenCoordinators.add(coordinatorID)
    readableMissions.push(mission)
  }
  const readableActive = readableMissions.filter((mission) => isActiveMissionState(mission.state))
  const readableFinished = readableMissions.filter(
    (mission) => !isActiveMissionState(mission.state),
  )

  const snapshots = new Map<
    string,
    Awaited<ReturnType<StatusLedgerStore["listForStatus"]>>
  >()
  let remaining = totalBudget
  let deadlineHit = false
  let budgetExhausted = false
  let budgetLimited = false
  let capLimited = false
  const activeCapHit: string[] = []

  const readRoot = async (
    rootSessionID: string,
    take: number,
    readOptions?: { maxLimit?: number },
  ): Promise<Awaited<ReturnType<StatusLedgerStore["listForStatus"]>> | undefined> => {
    const remainingMs = deadlineAt - now()
    if (remainingMs <= 0) {
      deadlineHit = true
      return undefined
    }
    const raced = await raceStatusRead(
      store.listForStatus(rootSessionID, take, readOptions),
      remainingMs,
    )
    if (raced.kind === "deadline") {
      deadlineHit = true
      return undefined
    }
    if (raced.kind === "error") throw raced.error
    // Bodies actually opened: selected runs plus selected-but-unreadable ones.
    remaining -= Math.min(take, raced.value.runs.length + raced.value.unreadable)
    return raced.value
  }

  // Phase 1: every readable active mission, full per-mission cap, never a fair
  // share. The opt-in `maxLimit` lets the ledger open past its default clamp
  // while the total run budget still bounds the whole read.
  for (const mission of readableActive) {
    if (deadlineHit) break
    if (remaining <= 0) {
      budgetExhausted = true
      break
    }
    const take = Math.min(activeCap, remaining)
    const snapshot = await readRoot(mission.coordinatorSessionID, take, { maxLimit: activeCap })
    if (!snapshot) break
    snapshots.set(mission.id, snapshot)
    // The cap hit is about the mission's own indexed run count, not about how
    // much budget happened to remain for this read.
    if (snapshot.indexedRuns > activeCap) {
      activeCapHit.push(mission.id)
      capLimited = true
    } else if (snapshot.truncated && take < activeCap) {
      budgetLimited = true
    }
  }

  // Phase 2: only the post-active remainder, newest finished mission first,
  // with a modest fair share (at least one body while budget remains). The
  // legacy root is not reserved a slot: it is read only after these.
  let finishedSlots = readableFinished.length
  for (const mission of readableFinished) {
    const slotsLeft = finishedSlots
    finishedSlots -= 1
    if (deadlineHit) break
    if (remaining <= 0) {
      budgetExhausted = true
      break
    }
    const allocation = Math.max(1, Math.floor(remaining / slotsLeft))
    const take = Math.min(remaining, Math.min(STATUS_RUN_LIMIT, allocation))
    const snapshot = await readRoot(mission.coordinatorSessionID, take)
    if (!snapshot) break
    snapshots.set(mission.id, snapshot)
    if (snapshot.truncated) {
      if (take >= STATUS_RUN_LIMIT) capLimited = true
      else budgetLimited = true
    }
  }

  // Phase 3: legacy main-rooted runs, only after active and finished missions.
  let legacySnapshot: Awaited<ReturnType<StatusLedgerStore["listForStatus"]>> | undefined
  if (!deadlineHit) {
    if (remaining <= 0) {
      budgetExhausted = true
    } else {
      const take = Math.min(remaining, STATUS_RUN_LIMIT)
      legacySnapshot = await readRoot(mainSessionID, take)
      if (legacySnapshot?.truncated) {
        if (take >= STATUS_RUN_LIMIT) capLimited = true
        else budgetLimited = true
      }
    }
  }

  // Coordinator usage is read only for missions that will be rendered, active
  // first (the selection order), with small concurrency and the same deadline.
  const readCoordinator = options.readCoordinatorUsage ?? (async () => undefined)
  const coordinatorBySession = new Map<string, CoordinatorCost>()
  if (readableMissions.length > 0) {
    let cursor = 0
    let coordinatorDeadlineHit = false
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= readableMissions.length) return
        const mission = readableMissions[index]!
        const coordinatorID = mission.coordinatorSessionID
        if (coordinatorDeadlineHit) {
          coordinatorBySession.set(
            coordinatorID,
            unreadCoordinator("coordinator session not read (deadline)"),
          )
          continue
        }
        const remainingMs = deadlineAt - now()
        if (remainingMs <= 0) {
          coordinatorDeadlineHit = true
          coordinatorBySession.set(
            coordinatorID,
            unreadCoordinator("coordinator session not read (deadline)"),
          )
          continue
        }
        const timeoutMs = Math.min(STATUS_COORDINATOR_READ_TIMEOUT_MS, remainingMs)
        const raced = await raceCoordinatorUsage(
          Promise.resolve().then(() => readCoordinator(coordinatorID, timeoutMs)),
          timeoutMs,
        )
        if (raced.kind === "deadline") {
          coordinatorDeadlineHit = true
          coordinatorBySession.set(
            coordinatorID,
            unreadCoordinator("coordinator session not read (deadline)"),
          )
        } else if (raced.kind === "error") {
          coordinatorBySession.set(
            coordinatorID,
            unreadCoordinator("coordinator session unreadable"),
          )
        } else {
          coordinatorBySession.set(coordinatorID, resolveCoordinatorCost(raced.value, rates))
        }
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(STATUS_COORDINATOR_READ_CONCURRENCY, readableMissions.length) },
        () => worker(),
      ),
    )
  }

  const base = buildStatusOutput(
    mainSessionID,
    legacySnapshot ?? emptyStatusSnapshot(true),
    true,
    rates,
  )

  const views: StatusMissionView[] = []
  let runsShown = base.summary.runsShown
  let runsIndexed = base.summary.runsIndexed
  let runsTruncated = base.summary.runsTruncated
  let ordersShown = base.summary.ordersShown
  let ordersTotal = base.summary.ordersTotal
  let ordersTruncated = base.summary.ordersTruncated
  let running = base.summary.running
  let queued = base.summary.queued
  let ordersNeedingYou = base.summary.ordersNeedingYou
  let standaloneDecisions = base.summary.standaloneDecisions
  let awaitingVerification = base.summary.awaitingVerification
  let recordedVerifications = base.summary.recordedVerifications
  let openDecisions = base.summary.openDecisions
  let decisionsTruncated = base.summary.decisionsTruncated
  let failed = base.summary.failed
  let unreadableRuns = base.summary.unreadableRuns
  let textTruncated = base.summary.textTruncated
  let partial = base.summary.partial
  let tokensKnown = base.summary.tokens.known
  let tokensUnknown = base.summary.tokens.unknown
  let tokensTotal = base.summary.tokens.total
  const usage = { ...emptyUsageTotals(), ...base.summary.usage }
  const cost = { ...emptyCostTotals(), ...base.summary.cost }
  const coordinatorTotals = emptyCostTotals()

  let activeIncomplete = false
  let runsOmittedKnown = 0

  for (const mission of selected) {
    const flags: TextFlags = { truncated: false }
    const decisions = missionDecisionViews(mission, flags)
    const final = missionFinalView(mission, flags)
    const goal = clip(mission.goal, STATUS_MAX_GOAL_CHARS, flags)
    const active = isActiveMissionState(mission.state)
    const snapshot = snapshots.get(mission.id)
    const skipReason = skippedMissions.get(mission.id)
    const rawCoordinator =
      coordinatorBySession.get(mission.coordinatorSessionID) ??
      unreadCoordinator(skipReason ?? "coordinator session unreadable")
    const coordinator = coordinatorView(rawCoordinator, flags)
    // A duplicate root is shown but its cost is not summed a second time.
    if (skipReason === undefined) addCoordinatorCost(coordinatorTotals, rawCoordinator)

    // Mission decisions are separate human attention units, not represented by
    // a run order. Count each once even when the runs were never read.
    if (decisions.total > 0) {
      standaloneDecisions += decisions.total
      openDecisions += decisions.total
      decisionsTruncated = decisionsTruncated || decisions.truncated
    }

    if (!snapshot) {
      // Never read: keep id/state/goal/coordinator/final visible, but report
      // unknown run counts instead of inventing zero.
      if (active) activeIncomplete = true
      views.push({
        id: mission.id,
        state: mission.state,
        goal,
        coordinatorSessionID: mission.coordinatorSessionID,
        updatedAt: mission.updatedAt,
        openDecisions: decisions.views,
        decisionsTotal: decisions.total,
        decisionsTruncated: decisions.truncated,
        final,
        runs: [],
        runsIndexed: null,
        runsTruncated: true,
        runsOmitted: null,
        usage: emptyUsageTotals(),
        cost: emptyCostTotals(),
        costIncludesCoordinator: false,
        coordinator,
        totalCost: missionTotalCost(emptyCostTotals(), coordinator, false),
        partial: true,
      })
      textTruncated = textTruncated || flags.truncated
      runsTruncated = true
      partial = true
      continue
    }

    const output = buildStatusOutput(mission.coordinatorSessionID, snapshot, false, rates)
    const runsOmitted = Math.max(
      0,
      output.summary.runsIndexed - output.summary.runsShown,
      output.summary.unreadableRuns,
    )
    const missionRunsTruncated = output.summary.runsTruncated || runsOmitted > 0
    const missionPartial =
      output.summary.partial ||
      flags.truncated ||
      missionRunsTruncated ||
      decisions.truncated
    if (
      active &&
      (runsOmitted > 0 ||
        missionRunsTruncated ||
        output.summary.unreadableRuns > 0 ||
        output.summary.ordersTruncated ||
        output.summary.decisionsTruncated ||
        decisions.truncated)
    ) {
      activeIncomplete = true
      if (decisions.truncated) capLimited = true
    }
    runsOmittedKnown += runsOmitted

    views.push({
      id: mission.id,
      state: mission.state,
      goal,
      coordinatorSessionID: mission.coordinatorSessionID,
      updatedAt: mission.updatedAt,
      openDecisions: decisions.views,
      decisionsTotal: decisions.total,
      decisionsTruncated: decisions.truncated,
      final,
      runs: output.runs,
      runsIndexed: output.summary.runsIndexed,
      runsTruncated: missionRunsTruncated,
      runsOmitted,
      usage: output.summary.usage,
      cost: output.summary.cost,
      costIncludesCoordinator: false,
      coordinator,
      totalCost: missionTotalCost(
        output.summary.cost,
        coordinator,
        !missionRunsTruncated,
      ),
      partial: missionPartial,
    })

    runsShown += output.summary.runsShown
    runsIndexed += output.summary.runsIndexed
    runsTruncated = runsTruncated || missionRunsTruncated
    ordersShown += output.summary.ordersShown
    ordersTotal += output.summary.ordersTotal
    ordersTruncated = ordersTruncated || output.summary.ordersTruncated
    running += output.summary.running
    queued += output.summary.queued
    ordersNeedingYou += output.summary.ordersNeedingYou
    standaloneDecisions += output.summary.standaloneDecisions
    awaitingVerification += output.summary.awaitingVerification
    recordedVerifications += output.summary.recordedVerifications
    openDecisions += output.summary.openDecisions
    decisionsTruncated = decisionsTruncated || output.summary.decisionsTruncated
    failed += output.summary.failed
    unreadableRuns += output.summary.unreadableRuns
    textTruncated = textTruncated || output.summary.textTruncated || flags.truncated
    partial = partial || missionPartial
    tokensKnown += output.summary.tokens.known
    tokensUnknown += output.summary.tokens.unknown
    tokensTotal += output.summary.tokens.total
    addUsageTotals(usage, output.summary.usage)
    addCostTotals(cost, output.summary.cost)
  }

  const legacyOmitted = Math.max(
    0,
    base.summary.runsIndexed - base.summary.runsShown,
    base.summary.unreadableRuns,
  )
  const unreadMissions = owned.filter((mission) => !snapshots.has(mission.id))
  if (unreadMissions.some((mission) => isActiveMissionState(mission.state))) {
    activeIncomplete = true
  }
  const missionByID = new Map(owned.map((mission) => [mission.id, mission] as const))
  const readRunRoots = new Set<string>()
  for (const missionID of snapshots.keys()) {
    const mission = missionByID.get(missionID)
    if (mission) readRunRoots.add(mission.coordinatorSessionID)
  }
  const ownedRoots = new Set<string>()
  let unreadRootCount = 0
  let coordinatorsCovered = true
  for (const mission of owned) {
    const coordinatorID = mission.coordinatorSessionID
    const invalid =
      typeof coordinatorID !== "string" ||
      coordinatorID.length === 0 ||
      coordinatorID === mainSessionID
    if (invalid) {
      coordinatorsCovered = false
      const key = `invalid:${coordinatorID ?? ""}`
      if (!ownedRoots.has(key)) {
        ownedRoots.add(key)
        unreadRootCount += 1
      }
      continue
    }
    if (!ownedRoots.has(coordinatorID)) {
      ownedRoots.add(coordinatorID)
      if (!readRunRoots.has(coordinatorID)) unreadRootCount += 1
    }
    const coordinator = coordinatorBySession.get(coordinatorID)
    if (!coordinator || coordinator.cost === null) coordinatorsCovered = false
  }
  const missionsTruncated = owned.length > selected.length
  const omittedRuns = runsOmittedKnown + (legacySnapshot ? legacyOmitted : 0)
  const omitted: StatusOmitted = {
    missions: unreadMissions.length,
    activeMissions: unreadMissions.filter((mission) => isActiveMissionState(mission.state)).length,
    runs: omittedRuns,
    // Unique coordinator roots never read, plus the legacy root if unread.
    runsUnknownRoots: unreadRootCount + (legacySnapshot ? 0 : 1),
    legacyRuns: legacySnapshot ? legacyOmitted : null,
    activeCapHit: activeCapHit.slice(0, STATUS_MISSION_LIMIT),
    activeIncomplete,
    reason:
      deadlineHit
        ? "deadline"
        : budgetExhausted || budgetLimited
          ? "budget"
          : capLimited
            ? "cap"
            : unreadableRuns > 0 || omittedRuns > 0
              ? "unreadable"
              : unreadMissions.length > 0
                ? "missions"
                : "none",
  }

  const needsYou = ordersNeedingYou + standaloneDecisions
  partial =
    partial ||
    textTruncated ||
    decisionsTruncated ||
    missionsTruncated ||
    runsTruncated ||
    ordersTruncated ||
    activeIncomplete ||
    omitted.missions > 0 ||
    omitted.runs > 0 ||
    omitted.runsUnknownRoots > 0 ||
    omitted.reason !== "none"

  return {
    ...base,
    missions: views,
    omitted,
    summary: {
      ...base.summary,
      runsShown,
      runsIndexed,
      runsTruncated,
      missionsShown: views.length,
      missionsTotal: owned.length,
      missionsTruncated,
      ordersShown,
      ordersTotal,
      ordersTruncated,
      running,
      queued,
      needsYou,
      ordersNeedingYou,
      standaloneDecisions,
      awaitingVerification,
      recordedVerifications,
      openDecisions,
      decisionsTruncated,
      failed,
      unreadableRuns,
      textTruncated,
      partial,
      tokens: {
        known: tokensKnown,
        unknown: tokensUnknown,
        total: tokensTotal,
      },
      usage,
      cost,
      costIncludesCoordinator: false,
      coordinatorCost: coordinatorTotals,
      totalCost: summaryTotalCost(
        cost,
        coordinatorTotals,
        coordinatorsCovered,
        !(
          runsTruncated ||
          missionsTruncated ||
          omitted.missions > 0 ||
          omitted.runs > 0 ||
          omitted.runsUnknownRoots > 0
        ),
      ),
    },
  }
}

const nullableString = { type: ["string", "null"] } as const
const nullableNumber = { type: ["number", "null"] } as const
const nullableUsage = {
  type: ["object", "null"],
  properties: {
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["input", "output", "reasoning", "cacheRead", "cacheWrite"],
  additionalProperties: false,
} as const
const usageTotalsSchema = {
  type: "object",
  properties: {
    known: { type: "number" },
    unknown: { type: "number" },
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["known", "unknown", "input", "output", "reasoning", "cacheRead", "cacheWrite"],
  additionalProperties: false,
} as const
const costTotalsSchema = {
  type: "object",
  properties: {
    known: { type: "number" },
    unknown: { type: "number" },
    total: { type: "number" },
    estimated: { type: "number" },
    listPrice: { type: "number" },
  },
  required: ["known", "unknown", "total", "estimated", "listPrice"],
  additionalProperties: false,
} as const

const statusInputSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const statusOrderSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    goal: { type: "string" },
    stage: {
      type: "string",
      enum: ["queued", "running", "returned", "verifying", "failed", "needs-input"],
    },
    agent: { type: "string" },
    childSessionID: nullableString,
    model: nullableString,
    tokens: nullableNumber,
    usage: nullableUsage,
    cost: nullableNumber,
    costSource: {
      type: ["string", "null"],
      enum: ["host", "estimated", null],
    },
    costBasis: {
      type: ["string", "null"],
      enum: ["list-price", null],
    },
    costReason: nullableString,
    need: {
      type: ["string", "null"],
      enum: ["input", "decision", "review", "agent", "info", "failure", null],
    },
    verification: {
      type: ["string", "null"],
      enum: ["recorded", "pending", null],
    },
  },
  required: [
    "id",
    "goal",
    "stage",
    "agent",
    "childSessionID",
    "model",
    "tokens",
    "usage",
    "cost",
    "costSource",
    "costBasis",
    "costReason",
    "need",
    "verification",
  ],
  additionalProperties: false,
} as const

const statusDecisionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    source: { type: "string", enum: ["ledger", "report"] },
    orderID: nullableString,
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    recommendation: nullableString,
  },
  required: ["id", "source", "orderID", "question", "options", "recommendation"],
  additionalProperties: false,
} as const

const statusRunSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    legacy: { type: "boolean" },
    active: { type: "boolean" },
    updatedAt: { type: "number" },
    needsYou: { type: "number" },
    ordersNeedingYou: { type: "number" },
    standaloneDecisions: { type: "number" },
    awaitingVerification: { type: "number" },
    recordedVerifications: { type: "number" },
    ordersTotal: { type: "number" },
    ordersShown: { type: "number" },
    ordersTruncated: { type: "boolean" },
    openDecisions: { type: "array", items: statusDecisionSchema },
    decisionsTotal: { type: "number" },
    decisionsTruncated: { type: "boolean" },
    usage: usageTotalsSchema,
    cost: costTotalsSchema,
    orders: { type: "array", items: statusOrderSchema },
  },
  required: [
    "id",
    "legacy",
    "active",
    "updatedAt",
    "needsYou",
    "ordersNeedingYou",
    "standaloneDecisions",
    "awaitingVerification",
    "recordedVerifications",
    "ordersTotal",
    "ordersShown",
    "ordersTruncated",
    "openDecisions",
    "decisionsTotal",
    "decisionsTruncated",
    "usage",
    "cost",
    "orders",
  ],
  additionalProperties: false,
} as const

const statusMissionDecisionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    recommendation: nullableString,
  },
  required: ["id", "question", "options", "recommendation"],
  additionalProperties: false,
} as const

const statusMissionFinalSchema = {
  type: ["object", "null"],
  properties: {
    outcome: { type: "string" },
    summary: { type: "string" },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
} as const

const statusCoordinatorCostSchema = {
  type: "object",
  properties: {
    model: nullableString,
    usage: nullableUsage,
    cost: nullableNumber,
    costSource: {
      type: ["string", "null"],
      enum: ["host", "estimated", null],
    },
    costBasis: {
      type: ["string", "null"],
      enum: ["list-price", null],
    },
    costReason: nullableString,
  },
  required: ["model", "usage", "cost", "costSource", "costBasis", "costReason"],
  additionalProperties: false,
} as const

const statusTotalCostSchema = {
  type: "object",
  properties: {
    cost: nullableNumber,
    includesCoordinator: { type: "boolean" },
    estimated: { type: "boolean" },
    listPrice: { type: "boolean" },
    partial: { type: "boolean" },
  },
  required: ["cost", "includesCoordinator", "estimated", "listPrice", "partial"],
  additionalProperties: false,
} as const

const statusMissionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    state: { type: "string" },
    goal: { type: "string" },
    coordinatorSessionID: { type: "string" },
    updatedAt: { type: "number" },
    openDecisions: { type: "array", items: statusMissionDecisionSchema },
    decisionsTotal: { type: "number" },
    decisionsTruncated: { type: "boolean" },
    final: statusMissionFinalSchema,
    runs: { type: "array", items: statusRunSchema },
    runsIndexed: nullableNumber,
    runsTruncated: { type: "boolean" },
    runsOmitted: nullableNumber,
    usage: usageTotalsSchema,
    cost: costTotalsSchema,
    costIncludesCoordinator: { type: "boolean" },
    coordinator: statusCoordinatorCostSchema,
    totalCost: statusTotalCostSchema,
    partial: { type: "boolean" },
  },
  required: [
    "id",
    "state",
    "goal",
    "coordinatorSessionID",
    "updatedAt",
    "openDecisions",
    "decisionsTotal",
    "decisionsTruncated",
    "final",
    "runs",
    "runsIndexed",
    "runsTruncated",
    "runsOmitted",
    "usage",
    "cost",
    "costIncludesCoordinator",
    "coordinator",
    "totalCost",
    "partial",
  ],
  additionalProperties: false,
} as const

const statusOmittedSchema = {
  type: "object",
  properties: {
    missions: { type: "number" },
    activeMissions: { type: "number" },
    runs: { type: "number" },
    runsUnknownRoots: { type: "number" },
    legacyRuns: nullableNumber,
    activeCapHit: { type: "array", items: { type: "string" } },
    activeIncomplete: { type: "boolean" },
    reason: {
      type: "string",
      enum: ["none", "budget", "deadline", "cap", "unreadable", "missions"],
    },
  },
  required: [
    "missions",
    "activeMissions",
    "runs",
    "runsUnknownRoots",
    "legacyRuns",
    "activeCapHit",
    "activeIncomplete",
    "reason",
  ],
  additionalProperties: false,
} as const

const statusOutputSchema = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
    runs: { type: "array", items: statusRunSchema },
    missions: { type: "array", items: statusMissionSchema },
    omitted: statusOmittedSchema,
    summary: {
      type: "object",
      properties: {
        runsShown: { type: "number" },
        runsIndexed: {
          type: "number",
          description:
            "Known indexed runs only. Roots never read are counted in omitted.runsUnknownRoots, so this is not a complete record count.",
        },
        runsTruncated: { type: "boolean" },
        missionsShown: { type: "number" },
        missionsTotal: { type: "number" },
        missionsTruncated: { type: "boolean" },
        ordersShown: { type: "number" },
        ordersTotal: { type: "number" },
        ordersTruncated: { type: "boolean" },
        running: { type: "number" },
        queued: { type: "number" },
        needsYou: { type: "number" },
        ordersNeedingYou: { type: "number" },
        standaloneDecisions: { type: "number" },
        awaitingVerification: { type: "number" },
        recordedVerifications: { type: "number" },
        openDecisions: { type: "number" },
        decisionsTruncated: { type: "boolean" },
        failed: { type: "number" },
        unreadableRuns: { type: "number" },
        textTruncated: { type: "boolean" },
        partial: { type: "boolean" },
        tokens: {
          type: "object",
          properties: {
            known: { type: "number" },
            unknown: { type: "number" },
            total: { type: "number" },
          },
          required: ["known", "unknown", "total"],
          additionalProperties: false,
        },
        usage: usageTotalsSchema,
        cost: costTotalsSchema,
        costIncludesCoordinator: { type: "boolean" },
        coordinatorCost: costTotalsSchema,
        totalCost: statusTotalCostSchema,
      },
      required: [
        "runsShown",
        "runsIndexed",
        "runsTruncated",
        "missionsShown",
        "missionsTotal",
        "missionsTruncated",
        "ordersShown",
        "ordersTotal",
        "ordersTruncated",
        "running",
        "queued",
        "needsYou",
        "ordersNeedingYou",
        "standaloneDecisions",
        "awaitingVerification",
        "recordedVerifications",
        "openDecisions",
        "decisionsTruncated",
        "failed",
        "unreadableRuns",
        "textTruncated",
        "partial",
        "tokens",
        "usage",
        "cost",
        "costIncludesCoordinator",
        "coordinatorCost",
        "totalCost",
      ],
      additionalProperties: false,
    },
    bounds: {
      type: "object",
      properties: {
        maxRuns: { type: "number" },
        maxMissions: { type: "number" },
        maxActiveMissionRuns: { type: "number" },
        maxTotalRuns: { type: "number" },
        maxStatusMs: { type: "number" },
        maxOrdersPerRun: { type: "number" },
        maxOpenDecisionsPerRun: { type: "number" },
        maxGoalChars: { type: "number" },
        maxQuestionChars: { type: "number" },
        maxOptionChars: { type: "number" },
        maxModelChars: { type: "number" },
      },
      required: [
        "maxRuns",
        "maxMissions",
        "maxActiveMissionRuns",
        "maxTotalRuns",
        "maxStatusMs",
        "maxOrdersPerRun",
        "maxOpenDecisionsPerRun",
        "maxGoalChars",
        "maxQuestionChars",
        "maxOptionChars",
        "maxModelChars",
      ],
      additionalProperties: false,
    },
  },
  required: ["rootSessionID", "runs", "missions", "summary", "omitted", "bounds"],
  additionalProperties: false,
} as const

/**
 * Register the single read-only Code Mode tool. Namespace `orca` + name
 * `status` produces the effective registry id `orca_status`, discovered in Code
 * Mode as `tools.orca.status`.
 */
export async function registerStatus(
  ctx: OrcaContext,
  store: StatusLedgerStore,
  registrations: OrcaRegistration[] = [],
  missions?: MissionLookup,
  options: StatusRegistrationOptions = {},
): Promise<void> {
  const requestedDeadline = options.deadlineMs ?? STATUS_READ_DEADLINE_MS
  const statusDeadlineMs = Math.min(
    STATUS_READ_DEADLINE_MS,
    Math.max(
      0,
      Number.isFinite(requestedDeadline)
        ? Math.floor(requestedDeadline)
        : STATUS_READ_DEADLINE_MS,
    ),
  )
  const registration = await ctx.tool.transform((editor) => {
    editor.namespace({
      name: STATUS_TOOL_NAMESPACE,
      description: "Orca run status: existing runs, attention, child usage",
    })
    editor.add({
      name: STATUS_TOOL_NAME,
      description: STATUS_DESCRIPTION,
      input: statusInputSchema as any,
      output: statusOutputSchema as any,
      options: {
        namespace: STATUS_TOOL_NAMESPACE,
        codemode: true,
      },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const deadlineAt = startedAt + statusDeadlineMs
        const remainingMs = (): number => Math.max(0, deadlineAt - Date.now())
        validateStatusInput(raw)

        // Every awaited step of the tool call is raced against the SAME
        // deadline. Authority and the parentID check fail closed; rates fall
        // back to empty; the coordinator read returns a bounded partial.
        const authorityRace = await raceDeadline(
          Promise.resolve().then(() =>
            resolveCaller(
              missions,
              context.agent === undefined ? undefined : String(context.agent),
              context.sessionID,
            ),
          ),
          remainingMs(),
        )
        if (authorityRace.kind === "deadline") {
          throw new Error("orca_status timed out resolving caller authority.")
        }
        if (authorityRace.kind === "error") throw authorityRace.error
        const authority = authorityRace.value

        const ratesRace = await raceDeadline(loadRates(ctx), remainingMs())
        const rates =
          ratesRace.kind === "value" ? ratesRace.value : new Map<string, ModelRates>()

        if (authority.role === "coordinator") {
          const remaining = remainingMs()
          if (remaining <= 0) {
            return { output: buildDeadlineStatusOutput(context.sessionID, rates) }
          }
          const raced = await raceStatusRead(
            store.listForStatus(context.sessionID, STATUS_RUN_LIMIT),
            remaining,
          )
          if (raced.kind === "deadline") {
            return { output: buildDeadlineStatusOutput(context.sessionID, rates) }
          }
          if (raced.kind === "error") throw raced.error
          return { output: buildStatusOutput(context.sessionID, raced.value, false, rates) }
        }

        if (authority.role === "main") {
          // Keep the legacy child-session rejection for the main agent: only a
          // real main session owns legacy runs. The coordinator path above
          // deliberately does not consult `parentID`.
          const sessionRace = await raceDeadline(
            Promise.resolve().then(() =>
              ctx.session.get({ sessionID: context.sessionID }),
            ),
            remainingMs(),
          )
          if (sessionRace.kind === "deadline") {
            throw new Error("orca_status timed out checking the caller session.")
          }
          if (sessionRace.kind === "error") throw sessionRace.error
          if (sessionRace.value?.parentID) {
            throw new Error("orca_status is only available to the Orca agent.")
          }
          return {
            output: await buildMainStatusOutput(store, context.sessionID, authority.missions, {
              rates,
              deadlineMs: remainingMs(),
              readCoordinatorUsage: (sessionID, timeoutMs) =>
                readCoordinatorSessionUsage(ctx, sessionID, timeoutMs),
            }),
          }
        }

        throw new Error("orca_status is only available to the Orca agent.")
      },
    })
  })
  registrations.push(registration)
}
