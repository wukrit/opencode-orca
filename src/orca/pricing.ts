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
  /**
   * The catalog key these rates were borrowed from, set only when the model has
   * no price under its own provider and a list price for the same model exists
   * under another provider (for example a subscription provider whose models
   * report `cost: []`). Absent for a model's own catalog price.
   */
  listPriceFrom?: string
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
  /** `list-price` when the estimate used rates borrowed from another provider. */
  basis?: "list-price"
  /** The catalog key the borrowed rates came from, when `basis` is list-price. */
  ratesFrom?: string
  /** Why the figure is unknown; set only when `cost` is null. */
  reason?: string
}

/**
 * The human label that belongs after a dollar figure (or before the reason).
 * One formatter keeps the final line, status and any other surface in step.
 */
export function costLabel(resolved: Pick<ResolvedCost, "source" | "basis">): string {
  if (resolved.source !== "estimated") return ""
  return resolved.basis === "list-price" ? "estimated (list price)" : "estimated"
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

/** The vendor tokens stripped from a catalog id before it is compared. */
const VENDOR_WORDS: ReadonlySet<string> = new Set([
  "amazon",
  "anthropic",
  "bedrock",
  "claude",
  "cohere",
  "deepseek",
  "google",
  "meta",
  "microsoft",
  "mistral",
  "moonshot",
  "openai",
  "qwen",
  "xai",
])

/** Parenthesised catalog region tags that do not distinguish a model. */
const REGION_TAG_RE = /\(\s*(?:global|us|eu|uk|jp|au|ca|in|br|sg|kr|cn|apac|emea|americas|europe|asia)\s*\)/gi

/** A short leading region segment, only when a vendor segment follows it. */
const REGION_PREFIX_RE = new RegExp(
  `^(?:global|[a-z]{2,3})\\.(?=(?:${[...VENDOR_WORDS].join("|")})\\.)`,
)

/** A dotted vendor prefix (`anthropic.`, `openai.`, ...). */
const VENDOR_DOT_PREFIX_RE = new RegExp(`^(?:${[...VENDOR_WORDS].join("|")})\\.`)

/** A slash vendor prefix (`anthropic/`, `openai/`, ...). */
const VENDOR_SLASH_PREFIX_RE = new RegExp(`^(?:${[...VENDOR_WORDS].join("|")})/`)

/** A trailing `-vN` or `-vN:M` version suffix. */
const VERSION_SUFFIX_RE = /-v\d+(?::\d+)?$/

/**
 * Normalise a model id for cross-provider matching: lowercase, strip a leading
 * region segment, strip a vendor prefix, and strip a trailing version suffix.
 * Applied to both the unpriced model and every priced candidate, so the same
 * model listed as `global.anthropic.claude-haiku-4-5-20251001-v1:0` and
 * `claude-haiku-4-5-20251001` compares equal.
 */
export function normalizeModelID(value: string): string {
  let id = value.trim().toLowerCase()
  id = id.replace(REGION_PREFIX_RE, "")
  id = id.replace(VENDOR_DOT_PREFIX_RE, "")
  id = id.replace(VENDOR_SLASH_PREFIX_RE, "")
  id = id.replace(VERSION_SUFFIX_RE, "")
  return id
}

/**
 * Normalise a display name: lowercase, drop parenthesised region tags, and
 * collapse whitespace. "Claude Fable 5.2 (Global)" becomes "claude fable 5.2".
 */
export function normalizeModelName(value: string): string {
  return value
    .toLowerCase()
    .replace(REGION_TAG_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Every key under which a normalised name may match. A leading vendor word is
 * optional, so "fable 5.2" also matches "claude fable 5.2" but a name's own
 * distinguishing words are never dropped.
 */
function nameKeys(normalized: string): string[] {
  const keys = [normalized]
  const space = normalized.indexOf(" ")
  if (space > 0) {
    const first = normalized.slice(0, space)
    if (VENDOR_WORDS.has(first)) keys.push(normalized.slice(space + 1))
  }
  return keys
}

/** The rate used to order fallback candidates; a missing input rate sorts last. */
function baseInput(rates: ModelRates): number {
  return isRate(rates.input) ? rates.input : Number.POSITIVE_INFINITY
}

interface CatalogModel {
  key: string
  id: string
  name?: string
  rates?: ModelRates
}

/** One own-priced model available as a list-price source. */
interface PricedModel {
  key: string
  idKey: string
  nameKeys: string[]
  rates: ModelRates
}

/**
 * Index a `model.list` result by `provider/model`. Malformed models and missing
 * or malformed cost arrays are skipped. Within a cost entry every individually
 * valid rate is kept; a missing or malformed rate stays absent and is never
 * filled with zero. An entry is skipped only when it has no usable rate at all.
 *
 * A subscription provider (`claude-agent`, `openai`) reports `cost: []` for
 * every model. When a model has no usable price under its own provider, this
 * also looks for the same model's list price under another provider in the same
 * catalog and stores it under the unpriced model's own key with
 * `listPriceFrom` set to the source key. Matching is by normalised id, then by
 * normalised display name with an optional vendor word; never by family or a
 * prefix. The lowest base input rate wins, with ties broken by catalog key.
 */
export function ratesFromCatalog(listOutput: unknown): Map<string, ModelRates> {
  const models = new Map<string, CatalogModel>()

  for (const item of catalogData(listOutput)) {
    if (!isObject(item)) continue
    const providerID = item.providerID
    if (typeof providerID !== "string" || providerID.trim() === "") continue
    const id = modelID(item)
    if (!id) continue
    const key = `${providerID.trim()}/${id}`
    const name =
      typeof item.name === "string" && item.name.trim() !== ""
        ? item.name.trim()
        : undefined
    const chosen = chooseCostEntry(costEntries(item.cost))
    const modelRates = chosen ? ratesFromCost(chosen) : undefined
    // Later catalog entries win, matching the previous single-pass behaviour.
    models.set(key, {
      key,
      id,
      ...(name !== undefined ? { name } : {}),
      ...(modelRates !== undefined ? { rates: modelRates } : {}),
    })
  }

  const rates = new Map<string, ModelRates>()
  const priced: PricedModel[] = []
  for (const model of models.values()) {
    if (!model.rates) continue
    rates.set(model.key, model.rates)
    priced.push({
      key: model.key,
      idKey: normalizeModelID(model.id),
      nameKeys: model.name !== undefined ? nameKeys(normalizeModelName(model.name)) : [],
      rates: model.rates,
    })
  }

  // Sort once so the lowest list rate is the deterministic first match, and the
  // remaining order (ties, then key) never depends on catalog order.
  priced.sort(
    (left, right) =>
      baseInput(left.rates) - baseInput(right.rates) || left.key.localeCompare(right.key),
  )

  const byID = new Map<string, PricedModel>()
  const byName = new Map<string, PricedModel>()
  for (const candidate of priced) {
    if (!byID.has(candidate.idKey)) byID.set(candidate.idKey, candidate)
    for (const nameKey of candidate.nameKeys) {
      if (!byName.has(nameKey)) byName.set(nameKey, candidate)
    }
  }

  for (const model of models.values()) {
    if (rates.has(model.key)) continue
    const idMatch = byID.get(normalizeModelID(model.id))
    let candidate = idMatch
    if (!candidate && model.name !== undefined) {
      for (const nameKey of nameKeys(normalizeModelName(model.name))) {
        candidate = byName.get(nameKey)
        if (candidate) break
      }
    }
    if (!candidate) continue
    rates.set(model.key, { ...candidate.rates, listPriceFrom: candidate.key })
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
 *   estimated locally and labelled as such. Rates borrowed from another
 *   provider's list price carry `basis: "list-price"` and their source key.
 * - Everything unknown stays `null` with a short `reason`; it is never
 *   presented as a real `0`.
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

  if (incomplete) {
    return {
      cost: null,
      source: null,
      reason: "incomplete breakdown (stored total larger than breakdown)",
    }
  }

  if (usage === undefined) {
    // A legacy total-only record, or a session with no usage at all, has no
    // breakdown to price. The figure is unknown, never a fabricated zero.
    if (tokens !== undefined && tokens > 0) {
      return { cost: null, source: null, reason: "no token breakdown (total-only/legacy)" }
    }
    return { cost: null, source: null, reason: "no token breakdown" }
  }

  const sessionModel = order.sessionModel
  const model =
    typeof sessionModel === "string" && sessionModel.trim() !== ""
      ? baseModel(sessionModel)
      : undefined
  if (model === undefined) {
    return { cost: null, source: null, reason: "no model recorded for the session" }
  }

  if (rates.size === 0) {
    return { cost: null, source: null, reason: "host catalog unavailable" }
  }

  const modelRates = rates.get(model)
  if (!modelRates) {
    return {
      cost: null,
      source: null,
      reason: `no price for ${model} in the host catalog`,
    }
  }

  const estimated = estimateCost(usage, modelRates)
  if (estimated === undefined) {
    const missing = missingRateName(usage, modelRates)
    return {
      cost: null,
      source: null,
      reason: `no ${missing ?? "usable"} rate for ${model}`,
    }
  }

  return {
    cost: estimated,
    source: "estimated",
    ...(modelRates.listPriceFrom !== undefined
      ? { basis: "list-price" as const, ratesFrom: modelRates.listPriceFrom }
      : {}),
  }
}

/** The first rate a breakdown needs that the catalog entry does not provide. */
function missingRateName(usage: Breakdown, rates: ModelRates): string | undefined {
  if (usage.input > 0 && !isRate(rates.input)) return "input"
  if ((usage.output > 0 || usage.reasoning > 0) && !isRate(rates.output)) return "output"
  if (usage.cacheRead > 0 && !isRate(rates.cacheRead)) return "cache-read"
  if (usage.cacheWrite > 0 && !isRate(rates.cacheWrite)) return "cache-write"
  return undefined
}

/** Compact USD display: `$0.42`, `$12.30`, `<$0.01`, or `$0.00` for exact zero. */
export function formatUSD(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "$0.00"
  }
  if (value < 0.01) return "<$0.01"
  return `$${value.toFixed(2)}`
}
