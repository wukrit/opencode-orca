/**
 * The compact usage and cost line attached to a mission final.
 *
 * Everything here is computed by the plugin from the run ledger and the
 * coordinator session, never from the model-written summary. A final report
 * must stay deliverable even when usage is missing, so every read is bounded
 * and every failure degrades to `unknown` rather than blocking the send.
 *
 * The worker figures are summed only from complete five-part breakdowns. A
 * legacy total-only order is counted as an unknown breakdown instead of being
 * rendered as zero tokens. Cost uses the shared policy in `pricing.ts`: a
 * positive host figure wins, a host zero with real spend is estimated locally
 * and labelled `(estimated)`, a subscription model priced from another
 * provider's catalog list price is labelled `estimated (list price)`, and a
 * figure that truly cannot be priced prints a short reason instead of zero.
 */

import type { OrcaContext } from "./context.ts"
import { costLabel, formatUSD, loadRates, resolveCost } from "./pricing.ts"
import type { ModelRates, ResolvedCost } from "./pricing.ts"
import type { LedgerStore, Order, Run, TokenBreakdown } from "./types.ts"
import { usageFromSession } from "./usage.ts"
import type { SessionUsage } from "./usage.ts"

/** One coordinator metadata read may take this long before it is abandoned. */
export const FINAL_USAGE_TIMEOUT_MS = 1_000

/** Summed worker usage and cost. Counts keep unknown distinct from zero. */
export interface UsageTotals {
  workers: number
  /** Workers with a complete breakdown that was actually summed. */
  knownBreakdowns: number
  /** Workers whose breakdown is absent or malformed; never treated as zero. */
  unknownBreakdowns: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  /** Sum of the costs that resolved; meaningful only with `costKnown > 0`. */
  cost: number
  costKnown: number
  costUnknown: number
  costEstimated: boolean
  /** At least one summed figure used a list price borrowed from another provider. */
  costListPrice: boolean
  /** At least one summed figure used a price carried over from the saved catalog. */
  costSavedCatalog: boolean
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** Validate the plugin's flat stored breakdown; malformed means unknown. */
function breakdown(value: unknown): TokenBreakdown | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Partial<TokenBreakdown>
  if (
    !isCount(raw.input) ||
    !isCount(raw.output) ||
    !isCount(raw.reasoning) ||
    !isCount(raw.cacheRead) ||
    !isCount(raw.cacheWrite)
  ) {
    return undefined
  }
  return {
    input: raw.input,
    output: raw.output,
    reasoning: raw.reasoning,
    cacheRead: raw.cacheRead,
    cacheWrite: raw.cacheWrite,
  }
}

/**
 * Aggregate every worker order into one total. Only complete breakdowns are
 * summed; each order is still resolved for cost on its own, so a legacy
 * total-only order with a real host cost still contributes that cost.
 */
export function aggregateUsage(
  orders: readonly Order[],
  rates: ReadonlyMap<string, ModelRates>,
): UsageTotals {
  const totals: UsageTotals = {
    workers: orders.length,
    knownBreakdowns: 0,
    unknownBreakdowns: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    costKnown: 0,
    costUnknown: 0,
    costEstimated: false,
    costListPrice: false,
    costSavedCatalog: false,
  }

  for (const order of orders) {
    const usage = breakdown(order.usage)
    if (usage) {
      totals.knownBreakdowns += 1
      totals.input += usage.input
      totals.output += usage.output
      totals.reasoning += usage.reasoning
      totals.cacheRead += usage.cacheRead
      totals.cacheWrite += usage.cacheWrite
    } else {
      totals.unknownBreakdowns += 1
    }

    const resolved = resolveCost(order, rates)
    if (resolved.cost === null) {
      totals.costUnknown += 1
    } else {
      totals.cost += resolved.cost
      totals.costKnown += 1
      if (resolved.source === "estimated") totals.costEstimated = true
      if (resolved.basis === "list-price") totals.costListPrice = true
      if (resolved.savedCatalog === true) totals.costSavedCatalog = true
    }
  }

  return totals
}

/** Compact token counts: `940`, `12.3k`, `1.2M`, `3.4B`. */
export function formatTokens(value: number): string {
  const count = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (count >= 1_000_000_000) return trimUnit(count / 1_000_000_000, "B")
  if (count >= 1_000_000) return trimUnit(count / 1_000_000, "M")
  if (count >= 1_000) return trimUnit(count / 1_000, "k")
  return String(count)
}

function trimUnit(value: number, unit: string): string {
  const text = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${text.replace(/\.0$/, "")}${unit}`
}

function workersLabel(count: number): string {
  return count === 1 ? "1 worker" : `${count} workers`
}

/**
 * A worker cost segment. A list-priced figure says so explicitly, exactly like
 * the coordinator line; a plain estimate keeps the existing `(estimated)` form.
 * A saved-snapshot figure is always labelled as saved.
 */
function costText(
  cost: number,
  estimated: boolean,
  listPrice: boolean,
  savedCatalog = false,
): string {
  if (!estimated) return `cost ${formatUSD(cost)}`
  if (listPrice || savedCatalog) {
    return `cost ${formatUSD(cost)} ${costLabel({
      source: "estimated",
      ...(listPrice ? { basis: "list-price" as const } : {}),
      ...(savedCatalog ? { savedCatalog: true } : {}),
    })}`
  }
  return `cost ${formatUSD(cost)} (${costLabel({ source: "estimated" })})`
}

/** Format one compact worker-usage line. Unknown is never shown as zero. */
export function formatWorkerUsage(totals: UsageTotals): string {
  if (totals.workers === 0) return "Usage: no workers"

  const flags: string[] = []
  if (totals.unknownBreakdowns > 0) {
    flags.push(`${totals.unknownBreakdowns} unknown`)
    flags.push("partial")
  }
  const head = `Usage (${workersLabel(totals.workers)}${
    flags.length > 0 ? `, ${flags.join(", ")}` : ""
  })`

  const parts: string[] = []
  if (totals.knownBreakdowns > 0) {
    parts.push(`input ${formatTokens(totals.input)}`)
    parts.push(`output ${formatTokens(totals.output + totals.reasoning)}`)
    if (totals.cacheRead > 0) parts.push(`cache read ${formatTokens(totals.cacheRead)}`)
    if (totals.cacheWrite > 0) parts.push(`cache write ${formatTokens(totals.cacheWrite)}`)
  }

  if (totals.costUnknown === 0) {
    parts.push(
      costText(totals.cost, totals.costEstimated, totals.costListPrice, totals.costSavedCatalog),
    )
  } else if (totals.costKnown === 0) {
    parts.push("cost unknown")
  } else {
    parts.push(
      `${costText(totals.cost, totals.costEstimated, totals.costListPrice, totals.costSavedCatalog)} partial`,
    )
  }

  return parts.length > 0 ? `${head}: ${parts.join(" · ")}` : head
}

/**
 * The coordinator's own cost, resolved once for every surface that shows it.
 * A missing or unreadable session leaves every field null and supplies a reason.
 */
export interface CoordinatorCost {
  model: string | null
  usage: TokenBreakdown | null
  cost: number | null
  costSource: "host" | "estimated" | null
  costBasis: "list-price" | null
  /** True when the estimate used a price carried over from the saved catalog. */
  costSavedCatalog?: boolean
  ratesFrom: string | null
  costReason: string | null
}

/**
 * Pure resolution shared by the final line and the status/panel surfaces. The
 * coordinator runs on the main session's model, so its host cost is often `0`
 * with a full breakdown (a subscription provider); this applies the same
 * host-wins, then own-price, then list-price policy as worker orders and never
 * returns `0` for an unknown figure.
 */
export function resolveCoordinatorCost(
  sessionUsage: SessionUsage | undefined,
  rates: ReadonlyMap<string, ModelRates>,
): CoordinatorCost {
  if (!sessionUsage) {
    return {
      model: null,
      usage: null,
      cost: null,
      costSource: null,
      costBasis: null,
      ratesFrom: null,
      costReason: "coordinator session unreadable",
    }
  }

  const usage = breakdown(sessionUsage.usage)
  const model =
    typeof sessionUsage.model === "string" && sessionUsage.model.trim() !== ""
      ? sessionUsage.model
      : null
  const resolved: ResolvedCost = resolveCost(
    {
      ...(usage !== undefined ? { usage } : {}),
      ...(sessionUsage.cost !== undefined ? { cost: sessionUsage.cost } : {}),
      ...(sessionUsage.tokens !== undefined ? { tokens: sessionUsage.tokens } : {}),
      ...(model !== null ? { sessionModel: model } : {}),
    },
    rates,
  )

  return {
    model,
    usage: usage ?? null,
    cost: resolved.cost,
    costSource: resolved.source,
    costBasis: resolved.basis ?? null,
    ...(resolved.savedCatalog === true ? { costSavedCatalog: true } : {}),
    ratesFrom: resolved.ratesFrom ?? null,
    costReason: resolved.cost === null ? (resolved.reason ?? "cost unavailable") : null,
  }
}

/**
 * Format the coordinator's own usage as a labelled segment. A missing or
 * unreadable session stays `Coordinator: unknown`; a readable session with an
 * unknown figure prints the short reason. Never a zero for an unknown.
 */
export function formatCoordinatorUsage(
  sessionUsage: SessionUsage | undefined,
  rates: ReadonlyMap<string, ModelRates>,
): string {
  if (!sessionUsage) return "Coordinator: unknown"

  const resolved = resolveCoordinatorCost(sessionUsage, rates)
  const parts: string[] = []
  if (resolved.usage) {
    parts.push(`input ${formatTokens(resolved.usage.input)}`)
    parts.push(`output ${formatTokens(resolved.usage.output + resolved.usage.reasoning)}`)
    if (resolved.usage.cacheRead > 0) {
      parts.push(`cache read ${formatTokens(resolved.usage.cacheRead)}`)
    }
    if (resolved.usage.cacheWrite > 0) {
      parts.push(`cache write ${formatTokens(resolved.usage.cacheWrite)}`)
    }
  }

  if (resolved.cost !== null) {
    if (resolved.costSource === "estimated") {
      const saved = resolved.costSavedCatalog === true
      const label = costLabel({
        source: "estimated",
        ...(resolved.costBasis === "list-price" ? { basis: "list-price" as const } : {}),
        ...(saved ? { savedCatalog: true } : {}),
      })
      if (resolved.costBasis === "list-price" || saved) {
        parts.push(`cost ${formatUSD(resolved.cost)} ${label}`)
      } else {
        parts.push(`cost ${formatUSD(resolved.cost)} (${label})`)
      }
    } else {
      parts.push(`cost ${formatUSD(resolved.cost)}`)
    }
  } else {
    parts.push(`cost unknown (${resolved.costReason ?? "unavailable"})`)
  }

  return parts.length > 0 ? `Coordinator: ${parts.join(" · ")}` : "Coordinator: unknown"
}

/**
 * One bounded `session.get` for the coordinator's own usage. This is the only
 * host read this module performs; a hang, rejection or malformed shape is
 * `undefined` rather than an error, so the final still delivers.
 */
export async function readCoordinatorUsage(
  ctx: OrcaContext,
  sessionID: string,
  timeoutMs = FINAL_USAGE_TIMEOUT_MS,
): Promise<SessionUsage | undefined> {
  let get: unknown
  try {
    get = (ctx.session as unknown as { get?: unknown }).get
  } catch {
    return undefined
  }
  if (typeof get !== "function") return undefined

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(undefined)
    }, timeoutMs)
  })

  try {
    const read = (
      get as (input: unknown, options?: unknown) => Promise<unknown>
    ).call(ctx.session, { sessionID }, { signal: controller.signal })
    const session = await Promise.race([read, timeout])
    if (!session) return undefined
    const usage = usageFromSession(session)
    if (
      usage.usage === undefined &&
      usage.cost === undefined &&
      usage.tokens === undefined
    ) {
      return undefined
    }
    return usage
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    controller.abort()
  }
}

/** One final's whole usage computation is abandoned past this deadline. */
export const FINAL_USAGE_BUDGET_MS = 1_500

export interface FinalUsageOptions {
  ctx: OrcaContext
  /** The run ledger; absent means worker usage cannot be known. */
  ledger?: Pick<LedgerStore, "list">
  coordinatorSessionID: string
  signal?: AbortSignal
  /** Per-read cap for the coordinator session; the whole block is still bounded. */
  timeoutMs?: number
  /** Test seam; defaults to {@link FINAL_USAGE_BUDGET_MS}. */
  budgetMs?: number
}

/**
 * Resolve with the task, or `undefined` at the deadline. The task keeps its own
 * rejection handler so an abandoned read can never surface as an unhandled
 * rejection after delivery has already moved on.
 */
function withinDeadline<T>(task: Promise<T>, ms: number): Promise<T | undefined> {
  void task.catch(() => undefined)
  const remaining = Math.max(0, ms)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), remaining)
  })
  return Promise.race([task, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/**
 * The structured result of one final-usage computation. `line` is exactly the
 * block {@link buildFinalUsage} returns; the other fields let the caller persist
 * the same figures without reading the ledger or the coordinator session again.
 */
export interface FinalUsageDetails {
  /** The two-line usage block; absent when the delivery was aborted. */
  line?: string
  /** Runs returned by the one ledger read, when it completed in time. */
  runs?: Run[]
  /** The same worker aggregate the line rendered, when runs were read. */
  workers?: UsageTotals
  /** The coordinator cost the line used, when the session read resolved. */
  coordinator?: CoordinatorCost
}

/**
 * One final's whole usage computation with its structured result. Everything
 * starts together and shares one hard deadline; the returned `line` is
 * identical to calling {@link buildFinalUsage}, and `runs`/`workers`/`coordinator`
 * describe the exact figures that line was built from.
 */
export async function buildFinalUsageDetails(
  options: FinalUsageOptions,
): Promise<FinalUsageDetails> {
  const { ctx, ledger, coordinatorSessionID, signal } = options
  if (signal?.aborted) return {}

  const deadlineAt = Date.now() + (options.budgetMs ?? FINAL_USAGE_BUDGET_MS)
  const remaining = (): number => Math.max(0, deadlineAt - Date.now())
  const perReadMs = Math.min(
    options.timeoutMs ?? FINAL_USAGE_TIMEOUT_MS,
    Math.max(1, remaining()),
  )

  const workerRead: Promise<Run[] | undefined> = ledger
    ? withinDeadline(
        Promise.resolve()
          .then(() => ledger.list(coordinatorSessionID))
          .catch(() => undefined),
        remaining(),
      )
    : Promise.resolve(undefined)

  const [rates, coordinatorUsage, runs] = await Promise.all([
    loadRates(ctx, perReadMs, { persistSnapshot: true }).catch(
      () => new Map<string, ModelRates>(),
    ),
    readCoordinatorUsage(ctx, coordinatorSessionID, perReadMs).catch(
      () => undefined,
    ),
    workerRead,
  ])

  if (signal?.aborted) return {}

  const workerOrders =
    runs === undefined
      ? undefined
      : runs
          .filter((run) => run.rootSessionID === coordinatorSessionID)
          .flatMap((run) => run.orders)
  const workers =
    workerOrders === undefined ? undefined : aggregateUsage(workerOrders, rates)
  const coordinator =
    coordinatorUsage === undefined
      ? undefined
      : resolveCoordinatorCost(coordinatorUsage, rates)
  const workerLine =
    workers === undefined ? "Usage: unknown" : formatWorkerUsage(workers)

  return {
    line: `${workerLine}\n${formatCoordinatorUsage(coordinatorUsage, rates)}`,
    ...(runs !== undefined ? { runs } : {}),
    ...(workers !== undefined ? { workers } : {}),
    ...(coordinator !== undefined ? { coordinator } : {}),
  }
}

/**
 * Build the two-line usage block for a final delivery. Worker aggregation, the
 * catalog read and the optional coordinator read all start together and share
 * one hard deadline, so a hung or slow ledger can never hold the final's claim.
 * Each read also has its own cap. A ledger timeout or rejection is reported as
 * `Usage: unknown`, never zeros or `no workers`. Returning `undefined` (for
 * example on an aborted delivery) means the caller sends the final without usage.
 */
export async function buildFinalUsage(
  options: FinalUsageOptions,
): Promise<string | undefined> {
  return (await buildFinalUsageDetails(options)).line
}
