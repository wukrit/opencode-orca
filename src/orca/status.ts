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
import { STATUS_RUN_LIMIT } from "./ledger.ts"
import type { StatusLedgerStore } from "./ledger.ts"
import type { ModelRates } from "./pricing.ts"
import { loadRates, resolveCost } from "./pricing.ts"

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
  runsIndexed: number
  runsTruncated: boolean
  /** Breakdown totals over the mission's read orders. */
  usage: StatusUsageTotals
  /** Cost totals over the mission's read orders. */
  cost: StatusCost
  partial: boolean
}

export interface StatusSummary {
  runsShown: number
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
  /** Cost totals; `estimated` counts known orders priced from catalog rates. */
  cost: StatusCost
}

export interface StatusBounds {
  maxRuns: number
  maxMissions: number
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
  return { known: 0, unknown: 0, total: 0, estimated: 0 }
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
    if (resolved.source === "estimated") cost.estimated += 1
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
        options: (Array.isArray(decision.options) ? decision.options : [])
          .slice(0, STATUS_MAX_OPTIONS)
          .map((option) => clip(option, STATUS_MAX_OPTION_CHARS, flags)),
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
        options: (Array.isArray(decision?.options) ? decision.options : [])
          .slice(0, STATUS_MAX_OPTIONS)
          .map((option) => clip(option, STATUS_MAX_OPTION_CHARS, flags)),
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
  const byRunID = new Map(snapshot.runs.map((run) => [run.id, run] as const))
  const runs = snapshot.runs
    .map((run) => runView(run, snapshot.activeID, flags, legacy, rates))
    .sort((left, right) => {
      // The view is already filtered to this root by the ledger read; urgency
      // here is presentation only. Open decisions lead, then interventions,
      // then routine verification, then in-flight work.
      const urgency = (view: StatusRunView): number => {
        if (view.decisionsTotal > 0) return 0
        if (view.ordersNeedingYou > 0) return 1
        if (view.awaitingVerification > 0) return 2
        const run = byRunID.get(view.id)
        if (run?.orders.some((order) => order.stage === "running")) return 3
        if (run?.orders.some((order) => order.stage === "queued")) return 4
        return 5
      }
      return urgency(left) - urgency(right) || newestFirst(left, right)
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

  for (const run of snapshot.runs) {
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
  const partial =
    snapshot.truncated ||
    snapshot.unreadable > 0 ||
    ordersTruncated ||
    decisionsTruncated ||
    flags.truncated

  return {
    rootSessionID,
    runs,
    missions: [],
    summary: {
      runsShown: runs.length,
      runsIndexed: snapshot.indexedRuns,
      runsTruncated: snapshot.truncated,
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
      unreadableRuns: snapshot.unreadable,
      textTruncated: flags.truncated,
      partial,
      tokens: {
        known: tokensKnown,
        unknown: tokensUnknown,
        total: tokensTotal,
      },
      usage,
      cost,
    },
    bounds: {
      maxRuns: STATUS_RUN_LIMIT,
      maxMissions: STATUS_MISSION_LIMIT,
      maxOrdersPerRun: STATUS_MAX_ORDERS_PER_RUN,
      maxOpenDecisionsPerRun: STATUS_MAX_OPEN_DECISIONS,
      maxGoalChars: STATUS_MAX_GOAL_CHARS,
      maxQuestionChars: STATUS_MAX_QUESTION_CHARS,
      maxOptionChars: STATUS_MAX_OPTION_CHARS,
      maxModelChars: STATUS_MAX_MODEL_CHARS,
    },
  }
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
  const reported =
    typeof mission.openDecisionCount === "number" &&
    Number.isFinite(mission.openDecisionCount) &&
    mission.openDecisionCount >= 0
      ? Math.floor(mission.openDecisionCount)
      : open.length
  return {
    views: selected.map((decision) => ({
      id: typeof decision.id === "string" ? decision.id : "",
      question: clip(decision.question, STATUS_MAX_QUESTION_CHARS, flags),
      options: (Array.isArray(decision.options) ? decision.options : [])
        .slice(0, STATUS_MAX_OPTIONS)
        .map((option) => clip(option, STATUS_MAX_OPTION_CHARS, flags)),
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

/** Priority for spending the shared run budget: attention, then live work. */
function missionReadPriority(state: string): number {
  switch (state.trim().toLowerCase()) {
    case "needs-decision":
      return 0
    case "running":
      return 1
    case "stalled":
      return 3
    default:
      return 4
  }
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
 * A main-session read fans out over its missions under ONE global run budget:
 * legacy runs plus every mission share `STATUS_RUN_LIMIT` run-body reads. Roots
 * that need attention or have running work are read first, and each gets a
 * fair share, so no single mission can consume the whole budget. A mission
 * whose runs were not read still reports its state, goal and coordinator.
 */
async function buildMainStatusOutput(
  store: StatusLedgerStore,
  mainSessionID: string,
  missions: readonly MissionRef[],
  limit = STATUS_MISSION_LIMIT,
  rates: ReadonlyMap<string, ModelRates> = new Map(),
): Promise<StatusOutput> {
  const bounded = Math.max(
    1,
    Math.min(STATUS_MISSION_LIMIT, Number.isFinite(limit) ? Math.floor(limit) : STATUS_MISSION_LIMIT),
  )
  // Re-check ownership on this read path: a lookup result must never fan a
  // foreign main session's mission into this result.
  const ordered = missions
    .filter((mission) => mission.mainSessionID === mainSessionID)
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
  const selected = ordered.slice(0, bounded)

  // The legacy root gets a middle priority: after missions waiting on a human
  // or doing live work, before stalled and finished missions.
  const roots: Array<{ kind: "legacy" | "mission"; mission?: MissionRef; priority: number }> = [
    { kind: "legacy", priority: 2 },
    ...selected.map((mission) => ({
      kind: "mission" as const,
      mission,
      priority: missionReadPriority(mission.state),
    })),
  ]
  roots.sort(
    (left, right) =>
      left.priority - right.priority ||
      (right.mission?.updatedAt ?? 0) - (left.mission?.updatedAt ?? 0) ||
      (left.mission?.id ?? "").localeCompare(right.mission?.id ?? ""),
  )

  let remaining = STATUS_RUN_LIMIT
  const snapshots = new Map<string, ReturnType<typeof emptyStatusSnapshot>>()
  for (let index = 0; index < roots.length; index += 1) {
    const root = roots[index]!
    const key = root.kind === "legacy" ? "" : (root.mission?.id ?? "")
    if (remaining <= 0) {
      snapshots.set(key, emptyStatusSnapshot(true))
      continue
    }
    // Fair share of what is left, with at least one body so breadth wins over
    // letting the first root consume the budget.
    const slotsLeft = roots.length - index
    const allocation = Math.max(1, Math.floor(remaining / slotsLeft))
    const take = Math.min(remaining, allocation)
    const snapshot = await store.listForStatus(
      root.kind === "legacy" ? mainSessionID : root.mission!.coordinatorSessionID,
      take,
    )
    // Bodies actually opened: selected runs plus selected-but-unreadable ones.
    remaining -= Math.min(take, snapshot.runs.length + snapshot.unreadable)
    snapshots.set(key, snapshot)
  }

  const base = buildStatusOutput(
    mainSessionID,
    snapshots.get("") ?? emptyStatusSnapshot(false),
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

  for (const mission of selected) {
    const output = buildStatusOutput(
      mission.coordinatorSessionID,
      snapshots.get(mission.id) ?? emptyStatusSnapshot(true),
      false,
      rates,
    )
    const flags: TextFlags = { truncated: false }
    const decisions = missionDecisionViews(mission, flags)
    const final = missionFinalView(mission, flags)
    const goal = clip(mission.goal, STATUS_MAX_GOAL_CHARS, flags)
    const missionPartial = output.summary.partial || flags.truncated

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
      runsTruncated: output.summary.runsTruncated,
      usage: output.summary.usage,
      cost: output.summary.cost,
      partial: missionPartial,
    })

    runsShown += output.summary.runsShown
    runsIndexed += output.summary.runsIndexed
    runsTruncated = runsTruncated || output.summary.runsTruncated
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
    partial = partial || output.summary.partial || flags.truncated
    tokensKnown += output.summary.tokens.known
    tokensUnknown += output.summary.tokens.unknown
    tokensTotal += output.summary.tokens.total
    addUsageTotals(usage, output.summary.usage)
    addCostTotals(cost, output.summary.cost)

    // Mission decisions are separate human attention units, not represented by
    // a run order. Count each once and keep the summary invariant intact.
    if (decisions.total > 0) {
      standaloneDecisions += decisions.total
      openDecisions += decisions.total
      decisionsTruncated = decisionsTruncated || decisions.truncated
    }
  }

  const missionsTruncated = ordered.length > selected.length
  const needsYou = ordersNeedingYou + standaloneDecisions
  partial =
    partial ||
    textTruncated ||
    decisionsTruncated ||
    missionsTruncated ||
    runsTruncated ||
    ordersTruncated

  return {
    ...base,
    missions: views,
    summary: {
      ...base.summary,
      runsShown,
      runsIndexed,
      runsTruncated,
      missionsShown: views.length,
      missionsTotal: ordered.length,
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
  },
  required: ["known", "unknown", "total", "estimated"],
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
    runsIndexed: { type: "number" },
    runsTruncated: { type: "boolean" },
    usage: usageTotalsSchema,
    cost: costTotalsSchema,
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
    "usage",
    "cost",
    "partial",
  ],
  additionalProperties: false,
} as const

const statusOutputSchema = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
    runs: { type: "array", items: statusRunSchema },
    missions: { type: "array", items: statusMissionSchema },
    summary: {
      type: "object",
      properties: {
        runsShown: { type: "number" },
        runsIndexed: { type: "number" },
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
      ],
      additionalProperties: false,
    },
    bounds: {
      type: "object",
      properties: {
        maxRuns: { type: "number" },
        maxMissions: { type: "number" },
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
  required: ["rootSessionID", "runs", "missions", "summary", "bounds"],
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
): Promise<void> {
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
        validateStatusInput(raw)
        // The root is never supplied by the caller. Authority comes from the
        // mission binding: the coordinator sees its own runs, the main session
        // sees all its missions plus legacy runs.
        const authority = await resolveCaller(
          missions,
          context.agent === undefined ? undefined : String(context.agent),
          context.sessionID,
        )
        // At most one cached, deadline-bound catalog read per status call.
        const rates = await loadRates(ctx)

        if (authority.role === "coordinator") {
          const snapshot = await store.listForStatus(context.sessionID, STATUS_RUN_LIMIT)
          return { output: buildStatusOutput(context.sessionID, snapshot, false, rates) }
        }

        if (authority.role === "main") {
          // Keep the legacy child-session rejection for the main agent: only a
          // real main session owns legacy runs. The coordinator path above
          // deliberately does not consult `parentID`.
          const session = await ctx.session.get({ sessionID: context.sessionID })
          if (session?.parentID) {
            throw new Error("orca_status is only available to the Orca agent.")
          }
          return {
            output: await buildMainStatusOutput(store, context.sessionID, authority.missions, undefined, rates),
          }
        }

        throw new Error("orca_status is only available to the Orca agent.")
      },
    })
  })
  registrations.push(registration)
}
