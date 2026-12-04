import type { TimelineCoordinator, TimelineTotal, TimelineTotals, TimelineUsage } from "./contract.ts"

/** The compact pieces of a five-part usage record. Absent pieces stay undefined. */
export interface UsageParts {
  input?: string
  output?: string
  reasoning?: string
  cacheRead?: string
  cacheWrite?: string
}

/** A formatted cost and whether it is an estimate. Currency symbols are locale data, not copy. */
export interface CostText {
  value: string
  estimated: boolean
  /** True when the estimate borrowed another provider's catalog list price. */
  listPrice?: boolean
}

/** An honest total cost: known, partly estimated, and/or partly unknown. */
export interface CostSummary {
  known: boolean
  estimated: boolean
  unknown: boolean
  value?: string
}

/** The host's translator, narrowed to what cost copy needs. */
export type CostTranslator = (
  key: string,
  params?: Record<string, string | number | boolean>,
) => string

function valid(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function trimFraction(value: string): string {
  return value.replace(/\.0$/, "")
}

/**
 * A compact number with a unit-free suffix, so the panel can add "in", "out"
 * or "cached" through i18n. Undefined is unknown and never becomes zero.
 */
export function formatTokenValue(tokens?: number): string | undefined {
  if (!valid(tokens)) return undefined
  const value = Math.round(tokens)
  if (value >= 999_500) return `${trimFraction((value / 1_000_000).toFixed(1))}M`
  if (value >= 9_950) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return `${trimFraction((value / 1_000).toFixed(1))}k`
  return String(value)
}

/** The same compact count, naming the unit. Kept for tooltips and tests. */
export function formatTokens(tokens?: number): string | undefined {
  const value = formatTokenValue(tokens)
  if (value === undefined) return undefined
  return `${value} ${tokens === 1 ? "token" : "tokens"}`
}

/**
 * Split usage into fresh input, output, reasoning and separately cached reads
 * and writes. Cached reads are never folded into fresh input.
 */
export function formatUsage(usage?: TimelineUsage): UsageParts | undefined {
  if (!usage) return undefined
  const parts: UsageParts = {}
  const input = formatTokenValue(usage.input)
  const output = formatTokenValue(usage.output)
  const reasoning = formatTokenValue(usage.reasoning)
  const cacheRead = formatTokenValue(usage.cacheRead)
  const cacheWrite = formatTokenValue(usage.cacheWrite)
  if (input !== undefined) parts.input = input
  if (output !== undefined) parts.output = output
  if (reasoning !== undefined) parts.reasoning = reasoning
  if (cacheRead !== undefined) parts.cacheRead = cacheRead
  if (cacheWrite !== undefined) parts.cacheWrite = cacheWrite
  return Object.keys(parts).length > 0 ? parts : undefined
}

/** Whole units only: the panel never implies more precision than a gap has. */
export function formatDuration(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined
  if (ms === 0) return "0s"
  if (ms < 1_000) return "<1s"
  const totalSeconds = Math.round(ms / 1_000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`
  const totalHours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (totalHours < 24) return minutes === 0 ? `${totalHours}h` : `${totalHours}h ${minutes}m`
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`
}

/** A short model name; the provider prefix adds no meaning in a narrow rail header. */
export function shortModel(model?: string): string | undefined {
  const value = model?.trim()
  if (!value) return undefined
  return value.split("/").filter(Boolean).at(-1) ?? value
}

/** USD, with cents under a dollar and a compact suffix above a thousand. */
export function formatCostValue(cost?: number): string | undefined {
  if (!valid(cost)) return undefined
  if (cost === 0) return "$0.00"
  if (cost < 0.01) return "<$0.01"
  if (cost < 1_000) return `$${cost.toFixed(2)}`
  return `$${trimFraction((cost / 1_000).toFixed(1))}k`
}

/** One worker's cost, marking a locally estimated figure as an estimate. */
export function formatOrderCost(
  cost?: number,
  source?: "host" | "estimated",
  basis?: "list-price",
): CostText | undefined {
  const value = formatCostValue(cost)
  if (value === undefined) return undefined
  return {
    value,
    estimated: source === "estimated",
    ...(basis === "list-price" ? { listPrice: true } : {}),
  }
}

/**
 * The worker-cost wording: a host figure is plain, a local estimate keeps the
 * existing approximate marker, and a borrowed list price says so explicitly.
 */
export function formatOrderCostLabel(
  cost: CostText | undefined,
  t: CostTranslator,
): string | undefined {
  if (!cost) return undefined
  const value = cost.estimated ? t("cost.approx", { value: cost.value }) : cost.value
  if (cost.listPrice) return `${value} ${t("cost.listPrice")}`
  if (cost.estimated) return `${value} ${t("cost.estimated")}`
  return value
}

/**
 * The coordinator's own cost, worded like `orca_status`: the host figure is
 * plain, an estimate keeps the approximate marker, a list-price estimate says
 * so, and unknown carries its short reason. Never a fabricated zero.
 */
export function formatCoordinatorCost(
  coordinator: TimelineCoordinator | undefined,
  t: CostTranslator,
): string {
  const value = formatCostValue(coordinator?.cost)
  if (value === undefined) {
    const reason = coordinator?.costReason?.trim()
    return reason
      ? `${t("cost.unknownValue")} (${reason})`
      : t("cost.unknownValue")
  }
  if (coordinator?.costSource !== "estimated") return value
  const approx = t("cost.approx", { value })
  return coordinator.costBasis === "list-price"
    ? `${approx} ${t("cost.listPrice")}`
    : `${approx} ${t("cost.estimatedLong")}`
}

/**
 * The mission headline total: `mission.total` (workers plus the coordinator
 * when known), always naming whether the coordinator is included so a
 * workers-only figure is never mistaken for the whole mission.
 */
export function formatMissionTotalCost(total: TimelineTotal | undefined, t: CostTranslator): string {
  const value = formatCostValue(total?.cost)
  // An unknown total has no known scope; "workers only" would imply a figure.
  if (value === undefined) return t("cost.unknown")
  let headline: string
  if (total?.listPrice) headline = `${t("cost.approx", { value })} ${t("cost.listPrice")}`
  else if (total?.estimated) headline = `${t("cost.approx", { value })} ${t("cost.estimatedLong")}`
  else headline = value
  const scope = total?.includesCoordinator ? t("cost.inclCoordinator") : t("cost.workersOnly")
  const partial = total?.partial ? ` · ${t("cost.partial")}` : ""
  return `${headline} · ${scope}${partial}`
}

/**
 * A path or branch clipped in the middle, keeping both its root and its
 * meaningful tail. The full value stays available to the caller for a tooltip
 * and an accessible label.
 */
export function truncateMiddle(value: string, max = 32): string {
  const limit = Math.max(2, Math.floor(max))
  if (value.length <= limit) return value
  if (limit <= 3) return "…"
  const keep = limit - 1
  const start = Math.max(1, Math.floor(keep / 3))
  const end = keep - start
  return `${value.slice(0, start)}…${value.slice(-end)}`
}

/**
 * Totals carry counts of known, estimated and unknown contributions. A total
 * with only unknown workers is reported as unknown, not as $0.00.
 */
export function summarizeCost(totals?: TimelineTotals): CostSummary {
  const costKnown = valid(totals?.costKnown) ? totals!.costKnown : 0
  const costUnknown = valid(totals?.costUnknown) ? totals!.costUnknown : 0
  const costEstimated = valid(totals?.costEstimated) ? totals!.costEstimated : 0
  const value = formatCostValue(totals?.cost)
  if (value === undefined) {
    return {
      known: false,
      estimated: false,
      unknown: costUnknown > 0 || (costKnown === 0 && costEstimated === 0),
    }
  }
  return {
    known: true,
    estimated: costEstimated > 0,
    unknown: costUnknown > 0,
    value,
  }
}
