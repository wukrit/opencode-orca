import type { TimelineTotals, TimelineUsage } from "./contract.ts"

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
}

/** An honest total cost: known, partly estimated, and/or partly unknown. */
export interface CostSummary {
  known: boolean
  estimated: boolean
  unknown: boolean
  value?: string
}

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
export function formatOrderCost(cost?: number, source?: "host" | "estimated"): CostText | undefined {
  const value = formatCostValue(cost)
  if (value === undefined) return undefined
  return { value, estimated: source === "estimated" }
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
