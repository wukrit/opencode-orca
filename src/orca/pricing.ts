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
import type { StorageLike } from "./types.ts"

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
  /**
   * True when these rates were carried over from the persisted last-good
   * catalog snapshot because the live catalog no longer has them. An estimate
   * built from them says so, so a saved price is never passed off as current.
   */
  savedCatalog?: boolean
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
  /** True when the estimate used rates carried over from the saved snapshot. */
  savedCatalog?: boolean
  /** Why the figure is unknown; set only when `cost` is null. */
  reason?: string
}

/**
 * The human label that belongs after a dollar figure (or before the reason).
 * One formatter keeps the final line, status and any other surface in step.
 * A saved-snapshot estimate is always marked as such; the existing labels for
 * a live own price and a live borrowed list price are unchanged.
 */
export function costLabel(
  resolved: Pick<ResolvedCost, "source" | "basis"> & { savedCatalog?: boolean },
): string {
  if (resolved.source !== "estimated") return ""
  if (resolved.basis === "list-price") {
    return resolved.savedCatalog === true
      ? "estimated (list price, saved catalog)"
      : "estimated (list price)"
  }
  return resolved.savedCatalog === true ? "estimated (saved catalog)" : "estimated"
}

/** One catalog read may take this long before it is abandoned. */
export const RATES_TIMEOUT_MS = 1_000

/** A parsed catalog is reused for this long, so status refreshes stay cheap. */
export const RATES_TTL_MS = 10 * 60_000

/** A failed read is remembered briefly so it cannot become a polling loop. */
export const RATES_FAILURE_TTL_MS = 30_000

/**
 * A read that succeeded but yielded no usable price is also a negative result:
 * it is retried on this short interval, never pinned for the full catalog TTL,
 * so a catalog that gains prices is picked up quickly.
 */
export const RATES_NEGATIVE_TTL_MS = RATES_FAILURE_TTL_MS

/** Plugin storage key holding the last-good catalog rates this plugin saw. */
export const CATALOG_SNAPSHOT_KEY = "orca/pricing/catalog-snapshot/v1"

/** Hard bound on the snapshot so one unusual catalog cannot bloat storage. */
export const CATALOG_SNAPSHOT_MAX_MODELS = 500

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
  "aws",
  "azure",
  "bedrock",
  "bytedance",
  "claude",
  "cohere",
  "deepseek",
  "google",
  "meta",
  "microsoft",
  "mistral",
  "moonshot",
  "moonshotai",
  "openai",
  "qwen",
  "xai",
  "zhipu",
])

/** Parenthesised catalog region tags that do not distinguish a model. */
const REGION_TAG_RE = /\(\s*(?:global|us|eu|uk|jp|au|ca|in|br|sg|kr|cn|apac|emea|americas|europe|asia)\s*\)/gi

/** A short leading region segment, only when a vendor segment follows it. */
const REGION_PREFIX_RE = new RegExp(
  `^(?:global|[a-z]{2,3})\\.(?=(?:${[...VENDOR_WORDS].join("|")})\\.)`,
)

/** A dotted vendor prefix (`anthropic.`, `openai.`, ...). */
const VENDOR_DOT_PREFIX_RE = new RegExp(`^(?:${[...VENDOR_WORDS].join("|")})\\.`)

/** Any leading provider path segment (`moonshotai/`, `aws-bedrock/`, ...). */
const PROVIDER_SLASH_PREFIX_RE = /^[a-z0-9][a-z0-9._-]*\//

/** A trailing `-vN`, `-vN:M` or `-vN.M` version suffix. */
const VERSION_SUFFIX_RE = /-v\d+(?:[.:]\d+)*$/

/** An 8-digit build date such as `20251001`, not a model-version number. */
const DATE_SUFFIX_RE = /^\d{8}$/

/** A date-style version suffix split into `YYYY-MM-DD` tokens. */
function hasDateTriplet(list: readonly string[]): boolean {
  const length = list.length
  return (
    length >= 3 &&
    /^\d{4}$/.test(list[length - 3]!) &&
    /^\d{2}$/.test(list[length - 2]!) &&
    /^\d{2}$/.test(list[length - 1]!)
  )
}

/** Split a model string into lowercase alphanumeric tokens. */
function canonicalTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(REGION_TAG_RE, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
}

/** Tokens of an id, with region/provider/version decoration removed. */
function idTokens(value: string): string[] {
  let id = value.trim().toLowerCase()
  id = id.replace(REGION_PREFIX_RE, "")
  id = id.replace(VENDOR_DOT_PREFIX_RE, "")
  id = id.replace(PROVIDER_SLASH_PREFIX_RE, "")
  id = id.replace(VERSION_SUFFIX_RE, "")
  // `@default` and similar provider tags do not distinguish a model.
  id = id.replace(/@[a-z0-9._-]+$/, "")
  return canonicalTokens(id)
}

/** Collapse tokens to the stable identity used for cross-provider matching. */
function canonicalKey(tokens: readonly string[]): string {
  let list = tokens.slice()
  if (list.length > 1 && DATE_SUFFIX_RE.test(list[list.length - 1]!)) list.pop()
  if (hasDateTriplet(list)) list = list.slice(0, list.length - 3)
  let start = 0
  while (start < list.length - 1 && VENDOR_WORDS.has(list[start]!)) start += 1
  return list.slice(start).join(" ")
}

/**
 * Normalise a model id for cross-provider matching: lowercase, strip region and
 * provider prefixes and version/date decoration, then collapse punctuation and
 * vendor words into a stable token key. `global.anthropic.claude-haiku-4-5-20251001-v1:0`
 * and `Haiku 4.5` both become `haiku 4 5`, while `Fable 5` and `Fable 5.2`
 * stay distinct.
 */
export function normalizeModelID(value: string): string {
  return canonicalKey(idTokens(value))
}

/**
 * Normalise a display name to the same stable identity as {@link normalizeModelID}:
 * lowercase, drop parenthesised region tags, strip a leading vendor word, and
 * compare id-style punctuation as separators. "Claude Fable 5.2 (Global)"
 * becomes "fable 5 2".
 */
export function normalizeModelName(value: string): string {
  return canonicalKey(canonicalTokens(value))
}

/** Every stable identity a catalog model answers to: its id, then its name. */
function modelKeys(id: string, name?: string): string[] {
  const keys: string[] = []
  const add = (key: string): void => {
    if (key !== "" && !keys.includes(key)) keys.push(key)
  }
  add(canonicalKey(idTokens(id)))
  if (name !== undefined) add(canonicalKey(canonicalTokens(name)))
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
  keys: string[]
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
      keys: modelKeys(model.id, model.name),
      rates: model.rates,
    })
  }

  // Sort once so the lowest list rate is the deterministic first match, and the
  // remaining order (ties, then key) never depends on catalog order.
  priced.sort(
    (left, right) =>
      baseInput(left.rates) - baseInput(right.rates) || left.key.localeCompare(right.key),
  )

  const byKey = new Map<string, PricedModel>()
  for (const candidate of priced) {
    for (const key of candidate.keys) {
      if (!byKey.has(key)) byKey.set(key, candidate)
    }
  }

  for (const model of models.values()) {
    if (rates.has(model.key)) continue
    let candidate: PricedModel | undefined
    for (const key of modelKeys(model.id, model.name)) {
      candidate = byKey.get(key)
      if (candidate) break
    }
    if (!candidate) continue
    rates.set(model.key, { ...candidate.rates, listPriceFrom: candidate.key })
  }

  return rates
}

/** The persisted last-good catalog: indexed rates, not raw catalog entries. */
interface CatalogSnapshot {
  version: 1
  savedAt: number
  models: Array<{ key: string; rates: ModelRates }>
}

/** The plugin storage surface pricing uses, when the host provides one. */
function storageOf(ctx: OrcaContext): StorageLike | undefined {
  try {
    const storage = (ctx as { storage?: StorageLike }).storage
    if (
      storage &&
      typeof storage.get === "function" &&
      typeof storage.set === "function"
    ) {
      return storage
    }
  } catch {
    // A missing or throwing storage simply means no snapshot is available.
  }
  return undefined
}

/**
 * Accept only well-formed finite, non-negative rates. `savedCatalog` is never
 * copied from stored data; it is applied when the snapshot is read.
 */
function storedRates(value: unknown): ModelRates | undefined {
  if (!isObject(value)) return undefined
  const rates: ModelRates = {}
  if (isRate(value.input)) rates.input = value.input
  if (isRate(value.output)) rates.output = value.output
  if (isRate(value.cacheRead)) rates.cacheRead = value.cacheRead
  if (isRate(value.cacheWrite)) rates.cacheWrite = value.cacheWrite
  if (
    typeof value.listPriceFrom === "string" &&
    value.listPriceFrom.trim() !== "" &&
    value.listPriceFrom.length <= 512
  ) {
    rates.listPriceFrom = value.listPriceFrom.trim()
  }
  return Object.keys(rates).length > 0 ? rates : undefined
}

/** A bounded, JSON-safe snapshot of the rates seen so far. */
function snapshotOf(
  rates: ReadonlyMap<string, ModelRates>,
  savedAt: number,
): CatalogSnapshot {
  const models: CatalogSnapshot["models"] = []
  for (const [key, value] of rates) {
    if (models.length >= CATALOG_SNAPSHOT_MAX_MODELS) break
    if (key.trim() === "" || key.length > 512) continue
    const clean = storedRates(value)
    if (!clean) continue
    models.push({ key, rates: clean })
  }
  return { version: 1, savedAt, models }
}

/** Tolerant parse: anything missing, corrupt or oversized yields what is valid. */
function snapshotRates(value: unknown): Map<string, ModelRates> {
  const result = new Map<string, ModelRates>()
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.models)) {
    return result
  }
  const limit = Math.min(value.models.length, CATALOG_SNAPSHOT_MAX_MODELS * 2)
  for (let index = 0; index < limit; index += 1) {
    if (result.size >= CATALOG_SNAPSHOT_MAX_MODELS) break
    const item = value.models[index]
    if (!isObject(item)) continue
    if (
      typeof item.key !== "string" ||
      item.key.trim() === "" ||
      item.key.length > 512
    ) {
      continue
    }
    const rates = storedRates(item.rates)
    if (!rates) continue
    result.set(item.key, { ...rates, savedCatalog: true })
  }
  return result
}

/** Read the saved snapshot within the shared budget; never throws. */
async function readSnapshot(
  storage: StorageLike,
  budget: Budget,
): Promise<Map<string, ModelRates>> {
  let pending: Promise<unknown>
  try {
    pending = Promise.resolve(storage.get(CATALOG_SNAPSHOT_KEY))
  } catch {
    return new Map()
  }
  pending.catch(() => undefined)
  const value = await within(pending, budget)
  return value === undefined ? new Map() : snapshotRates(value)
}

/** Persist the merged catalog within the shared budget; never throws. */
async function writeSnapshot(
  storage: StorageLike,
  rates: ReadonlyMap<string, ModelRates>,
  savedAt: number,
  budget: Budget,
): Promise<void> {
  const snapshot = snapshotOf(rates, savedAt)
  if (snapshot.models.length === 0) return
  let pending: Promise<void>
  try {
    pending = Promise.resolve(storage.set(CATALOG_SNAPSHOT_KEY, snapshot))
  } catch {
    return
  }
  pending.catch(() => undefined)
  await within(pending, budget)
}

/**
 * Options for {@link loadRates}. Persisting is opt-in so read-only surfaces
 * such as `orca_status` and the timeline never write plugin storage; the final
 * usage path opts in so the last good catalog survives a host restart.
 */
export interface LoadRatesOptions {
  persistSnapshot?: boolean
}

/**
 * Read the host model catalog once, within `budgetMs`, and index its rates.
 *
 * A successful read with prices is cached per context for {@link RATES_TTL_MS}
 * and, when `options.persistSnapshot` is set, merged into the persisted
 * last-good snapshot. A read that fails, times out, or succeeds without any
 * usable price is a negative result: it is cached only for the short
 * {@link RATES_NEGATIVE_TTL_MS} and answered from the snapshot when one exists,
 * so a catalog change that restores prices is picked up quickly instead of
 * being pinned for the full TTL.
 *
 * The snapshot lives in plugin storage ({@link CATALOG_SNAPSHOT_KEY}), is
 * bounded to {@link CATALOG_SNAPSHOT_MAX_MODELS}, and is tolerated when
 * missing, malformed or oversized. Rates carried over from it are marked
 * `savedCatalog` so the estimate that uses them is labelled as saved. This
 * never throws: pricing is optional evidence, and a status response must not
 * wait on the catalog.
 */
export async function loadRates(
  ctx: OrcaContext,
  budgetMs = RATES_TIMEOUT_MS,
  options: LoadRatesOptions = {},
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

  const storage = storageOf(ctx)
  const budget = createBudget(budgetMs)
  try {
    // Only a context that can actually read a catalog consults the snapshot:
    // a tool-only or authority-only harness must not gain storage reads, and a
    // host without `model.list` has no live catalog to reconcile against.
    const snapshotRead: Promise<Map<string, ModelRates>> =
      storage && typeof list === "function"
        ? readSnapshot(storage, budget)
        : Promise.resolve(new Map<string, ModelRates>())

    let output: unknown
    if (typeof list === "function") {
      let read: Promise<unknown> | undefined
      try {
        read = (
          list as (input: unknown, options?: unknown) => Promise<unknown>
        ).call(ctx.model, undefined, { signal: budget.signal })
        output = await within(read, budget)
      } catch {
        output = undefined
      }
      if (output === undefined) {
        // A timed-out read may reject later; observe it so it cannot surface as
        // an unhandled rejection.
        void read?.catch(() => undefined)
      }
    }

    const snapshot = await snapshotRead
    const live = output === undefined ? new Map<string, ModelRates>() : ratesFromCatalog(output)

    if (live.size > 0) {
      // Snapshot entries fill models the live catalog no longer prices; live
      // prices always win for the same key, so a stale saved rate never masks
      // a current one.
      const merged = new Map(snapshot)
      for (const [key, value] of live) merged.set(key, value)
      catalogCache.set(ctx, { rates: merged, expiresAt: now + RATES_TTL_MS })
      if (storage && options.persistSnapshot === true) {
        await writeSnapshot(storage, merged, now, budget)
      }
      return merged
    }

    const fallback = snapshot.size > 0 ? snapshot : empty
    catalogCache.set(ctx, {
      rates: fallback,
      expiresAt: now + (fallback.size > 0 ? RATES_NEGATIVE_TTL_MS : RATES_FAILURE_TTL_MS),
    })
    return fallback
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
    ...(modelRates.savedCatalog === true ? { savedCatalog: true } : {}),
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
