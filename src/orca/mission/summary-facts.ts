/**
 * Collapsed-mission summary facts: counts, verdicts and usage/cost totals that
 * a finished mission's summary row needs without opening the ledger again.
 *
 * Everything here is derived from an already-read, complete run list (the same
 * `ledger.list(coordinator)` read the final-usage block performs) plus the rate
 * catalog and the coordinator session usage. Unknown stays unknown: a count is
 * only produced for a complete read, and a figure that cannot be resolved is
 * omitted rather than zero-filled.
 */

import { aggregateUsage, resolveCoordinatorCost } from "../final-usage.ts"
import type { CoordinatorCost, UsageTotals } from "../final-usage.ts"
import type { ModelRates } from "../pricing.ts"
import { isReportOnlyOrder, isReviewedOrder } from "../report-only.ts"
import type { Order, Run, VerificationVerdict } from "../types.ts"
import type { SessionUsage } from "../usage.ts"
import type {
  MissionCoordinatorCostFacts,
  MissionRecord,
  MissionSummaryFacts,
  MissionTotalFacts,
  MissionVerdictCounts,
} from "./types.ts"
import { MAX_SUMMARY_FACT_RUN_IDS } from "./types.ts"

const VERDICTS: ReadonlySet<string> = new Set([
  "verified",
  "unverified",
  "failed",
  "reviewed",
])

/** A run made only of reviewed, report-only orders: the shared `reviewed` case. */
function isReviewedReportRun(run: Run): boolean {
  return (
    run.orders.length > 0 &&
    run.orders.every(isReportOnlyOrder) &&
    run.orders.every(isReviewedOrder)
  )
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
 */
export function runVerdict(run: Run): VerificationVerdict | undefined {
  const stored =
    typeof run.verdict === "string" && VERDICTS.has(run.verdict)
      ? (run.verdict as VerificationVerdict)
      : undefined
  if (run.fanout === true) {
    if (stored === "reviewed") return "reviewed"
    return isReviewedReportRun(run) ? "reviewed" : undefined
  }
  if (stored !== undefined) return stored
  if (isReviewedReportRun(run)) return "reviewed"

  const verifies = run.orders
    .map((order) => order.verify)
    .filter((verify): verify is NonNullable<Order["verify"]> => verify !== undefined)
  if (verifies.length === 0) return undefined
  if (verifies.some((verify) => verify.verdict === "failed")) return "failed"
  // Mirror verify.ts `combinedVerdict`: a reviewed report-only order complements
  // verified write proof instead of spoiling the legacy run.
  const unattributedCount = verifies.reduce(
    (count, verify) => count + (verify.unattributed ?? []).length,
    0,
  )
  const hasFileScopedVerification = run.orders.some(
    (order) => order.files.length > 0 && order.verify?.verdict === "verified",
  )
  const allOrdersSettled = run.orders.every(
    (order) =>
      order.verify?.verdict === "verified" ||
      (isReportOnlyOrder(order) && order.verify?.verdict === "reviewed"),
  )
  const verified =
    hasFileScopedVerification &&
    verifies.some((verify) => verify.verdict === "verified") &&
    allOrdersSettled &&
    unattributedCount === 0
  return verified ? "verified" : "unverified"
}

function emptyVerdicts(): MissionVerdictCounts {
  return { verified: 0, reviewed: 0, unverified: 0, failed: 0 }
}

function finiteCreatedAt(run: Run): number {
  return typeof run.createdAt === "number" && Number.isFinite(run.createdAt) ? run.createdAt : 0
}

export interface MissionSummaryFactsInput {
  /** Runs returned by one `ledger.list(mission.coordinatorSessionID)` read. */
  runs: readonly Run[]
  coordinatorSessionID: string
  rates: ReadonlyMap<string, ModelRates>
  /** The coordinator's session usage, when it was read; absent means unknown. */
  coordinatorUsage?: SessionUsage
  /**
   * True only when the run list was complete (not truncated, unreadable or
   * foreign-filtered). A count is never derived from an incomplete read.
   */
  complete: boolean
}

export interface MissionSummaryFactsFromUsageInput {
  runs: readonly Run[]
  coordinatorSessionID: string
  /** The aggregate the final usage line was built from. */
  usage: UsageTotals
  /** The coordinator cost the final line used, when it resolved. */
  coordinator?: CoordinatorCost
  complete: boolean
}

/**
 * Build the persisted collapsed-segment facts from one complete run read. The
 * worker aggregate is the same one the final usage line renders, so the stored
 * totals cannot disagree with the final message.
 */
export function buildMissionSummaryFacts(
  input: MissionSummaryFactsInput,
): MissionSummaryFacts {
  const runs = input.runs.filter(
    (run) => run.rootSessionID === input.coordinatorSessionID,
  )
  const usage = aggregateUsage(
    runs.flatMap((run) => run.orders),
    input.rates,
  )
  return buildMissionSummaryFactsFromUsage({
    runs,
    coordinatorSessionID: input.coordinatorSessionID,
    usage,
    ...(input.coordinatorUsage !== undefined
      ? { coordinator: resolveCoordinatorCost(input.coordinatorUsage, input.rates) }
      : {}),
    complete: input.complete,
  })
}

/**
 * Facts from an already-computed usage aggregate (the final delivery path).
 * Avoids a second aggregation or a second coordinator read.
 */
export function buildMissionSummaryFactsFromUsage(
  input: MissionSummaryFactsFromUsageInput,
): MissionSummaryFacts {
  const { usage } = input
  const runs = input.runs.filter(
    (run) => run.rootSessionID === input.coordinatorSessionID,
  )
  const verdicts = emptyVerdicts()
  for (const run of runs) {
    const verdict = runVerdict(run)
    if (verdict !== undefined) verdicts[verdict] += 1
  }
  const coordinator = coordinatorFacts(input.coordinator)
  const includesCoordinator = coordinator?.cost !== undefined
  const cost = includesCoordinator
    ? (usage.cost ?? 0) + (coordinator?.cost as number)
    : usage.costKnown > 0
      ? usage.cost
      : undefined
  const total: MissionTotalFacts = {
    ...(cost !== undefined ? { cost } : {}),
    includesCoordinator,
    estimated:
      usage.costEstimated || (includesCoordinator && coordinator?.costSource === "estimated"),
    listPrice:
      usage.costListPrice || (includesCoordinator && coordinator?.costBasis === "list-price"),
    ...(usage.costSavedCatalog || coordinator?.savedCatalog === true
      ? { savedCatalog: true }
      : {}),
    partial: !includesCoordinator || usage.costUnknown > 0 || !input.complete,
  }

  const countedRunIDs = runs
    .map((run) => run.id)
    .filter((id) => typeof id === "string" && id.length > 0)
    .slice(-MAX_SUMMARY_FACT_RUN_IDS)
  const countedThroughAt = runs.reduce(
    (latest, run) => Math.max(latest, finiteCreatedAt(run)),
    0,
  )

  return {
    at: Date.now(),
    ...(input.complete ? { workerCount: runs.reduce((count, run) => count + run.orders.length, 0), runCount: runs.length } : {}),
    ...(input.complete ? { verdicts } : {}),
    ...(verdicts.reviewed > 0 ? { reviewed: true } : {}),
    ...(input.complete
      ? {
          usage: {
            workers: usage.workers,
            knownBreakdowns: usage.knownBreakdowns,
            unknownBreakdowns: usage.unknownBreakdowns,
            input: usage.input,
            output: usage.output,
            reasoning: usage.reasoning,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            ...(usage.costKnown > 0 ? { cost: usage.cost } : {}),
            costKnown: usage.costKnown,
            costUnknown: usage.costUnknown,
            costEstimated: usage.costEstimated,
            costListPrice: usage.costListPrice,
            costSavedCatalog: usage.costSavedCatalog,
          },
        }
      : {}),
    ...(coordinator !== undefined ? { coordinator } : {}),
    ...(!total.partial ? { total } : {}),
    ...(input.complete ? { countedRunIDs, countedThroughAt } : {}),
  }
}

function coordinatorFacts(
  resolved: CoordinatorCost | undefined,
): MissionCoordinatorCostFacts | undefined {
  if (resolved === undefined) return undefined
  const facts: MissionCoordinatorCostFacts = {
    ...(resolved.cost !== null ? { cost: resolved.cost } : {}),
    ...(resolved.costSource !== null ? { costSource: resolved.costSource } : {}),
    ...(resolved.costBasis === "list-price" ? { costBasis: "list-price" as const } : {}),
    ...(resolved.costSavedCatalog === true ? { savedCatalog: true } : {}),
  }
  return Object.keys(facts).length > 0 ? facts : undefined
}

/** Most finished missions one startup pass backfills. */
export const SUMMARY_FACTS_BACKFILL_LIMIT = 3

export interface SummaryFactsBackfillDeps {
  listAll(signal?: AbortSignal): Promise<readonly MissionRecord[]>
  /** Read one mission's detail; the reader persists the computed facts itself. */
  readDetail(mission: MissionRecord): Promise<unknown>
}

/**
 * One bounded, abortable startup pass: finished missions without persisted
 * facts, newest first, at most {@link SUMMARY_FACTS_BACKFILL_LIMIT}. No polling
 * or timers; it stops on abort and a single failure is quiet. Returns how many
 * detail reads completed.
 */
export async function backfillMissionSummaryFacts(
  deps: SummaryFactsBackfillDeps,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) return 0
  const all = await deps.listAll(signal)
  if (signal?.aborted) return 0
  const candidates = all
    .filter(
      (mission) =>
        mission.final !== undefined &&
        (mission.state === "done" || mission.state === "failed") &&
        mission.summaryFacts === undefined,
    )
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, SUMMARY_FACTS_BACKFILL_LIMIT)
  let completed = 0
  for (const mission of candidates) {
    if (signal?.aborted) break
    try {
      await deps.readDetail(mission)
      completed += 1
    } catch {
      // The next detail read retries; one unreadable mission is not fatal.
    }
  }
  return completed
}
