/**
 * Local cost estimates from the host's own model catalog.
 *
 * The host reports a real session cost for metered providers, but a
 * subscription provider such as `opencode-go` reports `0` even after millions of
 * tokens. When the host figure is positive it is authoritative. When it is zero
 * (or absent) and tokens were spent, this module estimates a figure from the
 * rates the host already exposes through `model.list`. It never fetches
 * models.dev or any other network URL.
 *
 * The figure is an estimate, not a bill:
 * - `reasoning` tokens are billed at the `output` rate because the host catalog
 *   exposes no separate reasoning rate.
 * - context-tier pricing uses the model's base (untiered) cost entry, so a
 *   request above a context tier is priced at the base rate.
 */

import type { OrcaContext } from "./context.ts"

/**
 * Rates in USD per million tokens, exactly as the host catalog reports them.
 * A catalog entry may omit a rate; absent stays absent rather than becoming a
 * fabricated zero. The real host catalog reports `cache.write: 0` for
 * `opencode-go`, which is a real zero rate, not a missing one.
 */
export interface ModelRates {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

/**
 * The host-normalized token breakdown Orca stores per order. `input` excludes
 * cached input; the cached counts are separate.
 */
export interface Breakdown {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

/** The fields cost resolution needs from an order, declared structurally. */
export interface CostOrder {
  usage?: Breakdown
  cost?: number
  tokens?: number
  sessionModel?: string
}

/** Why a figure was produced: the host's own cost, or a local estimate. */
export interface ResolvedCost {
  cost: number | null
  source: "host" | "estimated" | null
}

/** One catalog read may take this long before it is abandoned. */
export const RATES_TIMEOUT_MS = 1_000

/** A parsed catalog is reused for this long, so status refreshes stay cheap. */
export const RATES_TTL_MS = 10 * 60_000

/** A failed read is remembered briefly so it cannot become a polling loop. */
export const RATES_FAILURE_TTL_MS = 30_000

interface CatalogCacheEntry {
  rates: ReadonlyMap<string, ModelRates>
  expiresAt: number
}

/** Cache per plugin context, so separate host connections never share rates. */
const catalogCache = new WeakMap<OrcaContext, CatalogCacheEntry>()

/** A time budget with one abort signal shared by the optional catalog read. */
interface Budget {
  readonly signal: AbortSignal
  remaining(): number
  close(): void
}

function createBudget(ms: number): Budget {
  const controller = new AbortController()
  const started = Date.now()
  const timer = setTimeout(() => controller.abort(), ms)
  return {
    signal: controller.signal,
    remaining: () => Math.max(0, ms - (Date.now() - started)),
    close: () => {
      clearTimeout(timer)
      controller.abort()
    },
  }
}

/**
 * Resolve with the task or `undefined` when the budget runs out first. The
 * shared signal also asks a cooperative SDK call to cancel; a call that cannot
 * cancel is abandoned by the caller, with its rejection observed.
 */
async function within<T>(
  task: Promise<T>,
  budget: Budget,
  maxMs = Number.POSITIVE_INFINITY,
): Promise<T | undefined> {
  const remaining = Math.min(budget.remaining(), maxMs)
  if (remaining <= 0 || budget.signal.aborted) return undefined

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), remaining)
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** Validate a complete breakdown; a missing or malformed field is unavailable. */
function breakdown(value: unknown): Breakdown | undefined {
  if (!isObject(value)) return undefined
  if (
    !isRate(value.input) ||
    !isRate(value.output) ||
    !isRate(value.reasoning) ||
    !isRate(value.cacheRead) ||
    !isRate(value.cacheWrite)
  ) {
    return undefined
  }
  return {
    input: value.input,
    output: value.output,
    reasoning: value.reasoning,
    cacheRead: value.cacheRead,
    cacheWrite: value.cacheWrite,
  }
}

/**
 * Estimate the USD cost of a breakdown at `rates`. Returns `undefined` when the
 * rates are unavailable, when the breakdown is incomplete, or when a rate the
 * breakdown actually needs is missing or invalid. A rate is only needed when
 * its token part is greater than zero, so an unused absent cache rate does not
 * spoil an otherwise priceable estimate.
 */
export function estimateCost(
  usage: Breakdown | undefined,
  rates: ModelRates | undefined,
): number | undefined {
  if (!rates || typeof rates !== "object") return undefined
  const tokens = breakdown(usage)
  if (!tokens) return undefined

  const needsOutput = tokens.output > 0 || tokens.reasoning > 0
  if (tokens.input > 0 && !isRate(rates.input)) return undefined
  if (needsOutput && !isRate(rates.output)) return undefined
  if (tokens.cacheRead > 0 && !isRate(rates.cacheRead)) return undefined
  if (tokens.cacheWrite > 0 && !isRate(rates.cacheWrite)) return undefined

  const input = tokens.input * (rates.input ?? 0)
  // The catalog has no separate reasoning rate; reasoning is billed as output.
  const output = (tokens.output + tokens.reasoning) * (rates.output ?? 0)
  const cacheRead = tokens.cacheRead * (rates.cacheRead ?? 0)
  const cacheWrite = tokens.cacheWrite * (rates.cacheWrite ?? 0)
  return (input + output + cacheRead + cacheWrite) / 1_000_000
}

/** The catalog's `cost` entries, with the base entry preferred over tiers. */
interface CostEntry {
  tier?: unknown
  entry: Record<string, unknown>
}

function costEntries(value: unknown): CostEntry[] {
  if (!Array.isArray(value)) return []
  const entries: CostEntry[] = []
  for (const item of value) {
    if (!isObject(item)) continue
    entries.push({ tier: item.tier, entry: item })
  }
  return entries
}

/**
 * Keep every individually valid rate; leave a missing or malformed one absent.
 * Returns `undefined` only when the entry has no usable rate at all.
 */
function ratesFromCost(entry: Record<string, unknown>): ModelRates | undefined {
  const cache = isObject(entry.cache) ? entry.cache : undefined
  const result: ModelRates = {}

  if (isRate(entry.input)) result.input = entry.input
  if (isRate(entry.output)) result.output = entry.output

  // Host output nests the cache rates. Accept the raw catalog's flat
  // `cache_read`/`cache_write` names too, but only when they are real rates:
  // a reported `cache.write: 0` is a real zero, while a missing key stays absent.
  const read = cache !== undefined ? cache.read : entry.cache_read
  const write = cache !== undefined ? cache.write : entry.cache_write
  if (isRate(read)) result.cacheRead = read
  if (isRate(write)) result.cacheWrite = write

  return Object.keys(result).length > 0 ? result : undefined
}

/** A valid context tier size, or `undefined` when the tier is malformed. */
function tierSize(tier: unknown): number | undefined {
  if (!isObject(tier)) return undefined
  if (tier.type !== "context") return undefined
  return isRate(tier.size) ? tier.size : undefined
}

/** The base cost entry, else the lowest context tier, among valid entries. */
function chooseCostEntry(entries: readonly CostEntry[]): Record<string, unknown> | undefined {
  const valid: CostEntry[] = []
  for (const item of entries) {
    if (ratesFromCost(item.entry) === undefined) continue
    if (item.tier !== undefined && tierSize(item.tier) === undefined) continue
    valid.push(item)
  }

  const base = valid.find((item) => item.tier === undefined)
  if (base) return base.entry

  let lowest: { size: number; entry: Record<string, unknown> } | undefined
  for (const item of valid) {
    const size = tierSize(item.tier)
    if (size === undefined) continue
    if (lowest === undefined || size < lowest.size) {
      lowest = { size, entry: item.entry }
    }
  }
  return lowest?.entry
}

/** Accept the host's `{ data: [...] }` envelope; also tolerate a bare array. */
function catalogData(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isObject(value) && Array.isArray(value.data)) return value.data
  return []
}

function modelID(value: Record<string, unknown>): string | undefined {
  const id = value.id
  if (typeof id === "string" && id.trim() !== "") return id.trim()
  const alt = value.modelID
  if (typeof alt === "string" && alt.trim() !== "") return alt.trim()
  return undefined
}

/**
 * Index a `model.list` result by `provider/model`. Malformed models and missing
 * or malformed cost arrays are skipped. Within a cost entry every individually
 * valid rate is kept; a missing or malformed rate stays absent and is never
 * filled with zero. An entry is skipped only when it has no usable rate at all.
 */
export function ratesFromCatalog(listOutput: unknown): Map<string, ModelRates> {
  const rates = new Map<string, ModelRates>()
  for (const item of catalogData(listOutput)) {
    if (!isObject(item)) continue
    const providerID = item.providerID
    if (typeof providerID !== "string" || providerID.trim() === "") continue
    const id = modelID(item)
    if (!id) continue
    const chosen = chooseCostEntry(costEntries(item.cost))
    if (!chosen) continue
    const modelRates = ratesFromCost(chosen)
    if (!modelRates) continue
    rates.set(`${providerID.trim()}/${id}`, modelRates)
  }
  return rates
}

/**
 * Read the host model catalog once, within `budgetMs`, and index its rates.
 *
 * A successful read is cached per context for {@link RATES_TTL_MS}; a failed,
 * unavailable or timed-out read is cached for {@link RATES_FAILURE_TTL_MS} as an
 * empty map. This never throws: pricing is optional evidence, and a status
 * response must not wait on the catalog.
 */
export async function loadRates(
  ctx: OrcaContext,
  budgetMs = RATES_TIMEOUT_MS,
): Promise<ReadonlyMap<string, ModelRates>> {
  const empty = new Map<string, ModelRates>()
  if (
    !ctx ||
    (typeof ctx !== "object" && typeof ctx !== "function")
  ) {
    return empty
  }

  const now = Date.now()
  const cached = catalogCache.get(ctx)
  if (cached && now < cached.expiresAt) return cached.rates

  let list: unknown
  try {
    list = (ctx.model as unknown as { list?: unknown } | undefined)?.list
  } catch {
    list = undefined
  }

  if (typeof list !== "function") {
    catalogCache.set(ctx, { rates: empty, expiresAt: now + RATES_FAILURE_TTL_MS })
    return empty
  }

  const budget = createBudget(budgetMs)
  try {
    const read = (
      list as (input: unknown, options?: unknown) => Promise<unknown>
    ).call(ctx.model, undefined, { signal: budget.signal })

    let output: unknown
    try {
      output = await within(read, budget)
    } catch {
      output = undefined
    }

    if (output === undefined) {
      // A timed-out read may reject later; observe it so it cannot surface as an
      // unhandled rejection.
      void read.catch(() => undefined)
      catalogCache.set(ctx, { rates: empty, expiresAt: now + RATES_FAILURE_TTL_MS })
      return empty
    }

    const rates = ratesFromCatalog(output)
    catalogCache.set(ctx, { rates, expiresAt: now + RATES_TTL_MS })
    return rates
  } catch {
    catalogCache.set(ctx, { rates: empty, expiresAt: now + RATES_FAILURE_TTL_MS })
    return empty
  } finally {
    budget.close()
  }
}

/** Strip a `#variant` suffix so the catalog key is the bare provider/model. */
function baseModel(model: string): string {
  const hash = model.indexOf("#")
  return (hash === -1 ? model : model.slice(0, hash)).trim()
}

/** Sum a validated breakdown's token parts. */
function totalTokens(usage: Breakdown): number {
  return (
    usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
  )
}

/**
 * Decide which cost figure an order should show.
 *
 * - A positive host cost is authoritative and wins.
 * - Host `0` is a real zero only when nothing indicates spend: no usage exists
 *   and `tokens` is zero, or a complete all-zero breakdown has no larger stored
 *   `tokens` total.
 * - A stored `tokens` total larger than the breakdown means the breakdown is
 *   incomplete or legacy data; it is neither a zero nor safe to estimate.
 * - Otherwise a known breakdown with a catalog rate for the session model is
 *   estimated locally and labelled as such.
 * - Everything unknown stays `null`; it is never presented as a real `0`.
 */
export function resolveCost(
  order: CostOrder,
  rates: ReadonlyMap<string, ModelRates>,
): ResolvedCost {
  const hostCost = isRate(order.cost) ? order.cost : undefined
  if (hostCost !== undefined && hostCost > 0) {
    return { cost: hostCost, source: "host" }
  }

  const usage = breakdown(order.usage)
  const tokens = isRate(order.tokens) ? order.tokens : undefined
  const usageTotal = usage !== undefined ? totalTokens(usage) : undefined
  // A stored total that never regresses can be larger than today's breakdown.
  // That breakdown is incomplete, so it can neither prove a real zero nor
  // support an estimate.
  const incomplete =
    usageTotal !== undefined &&
    tokens !== undefined &&
    tokens > 0 &&
    usageTotal < tokens

  if (hostCost === 0 && !incomplete) {
    const usageIsZero =
      usageTotal === 0 && (tokens === undefined || tokens === 0)
    const noUsageAndNoTokens = usage === undefined && tokens === 0
    if (usageIsZero || noUsageAndNoTokens) {
      return { cost: 0, source: "host" }
    }
  }

  if (incomplete) return { cost: null, source: null }

  if (usage !== undefined) {
    const sessionModel = order.sessionModel
    const model =
      typeof sessionModel === "string" && sessionModel.trim() !== ""
        ? baseModel(sessionModel)
        : undefined
    const modelRates = model !== undefined ? rates.get(model) : undefined
    if (modelRates) {
      const estimated = estimateCost(usage, modelRates)
      if (estimated !== undefined) {
        return { cost: estimated, source: "estimated" }
      }
    }
  }

  return { cost: null, source: null }
}

/** Compact USD display: `$0.42`, `$12.30`, `<$0.01`, or `$0.00` for exact zero. */
export function formatUSD(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "$0.00"
  }
  if (value < 0.01) return "<$0.01"
  return `$${value.toFixed(2)}`
}
