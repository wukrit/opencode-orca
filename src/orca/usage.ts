/**
 * Child-session model and token usage.
 *
 * The host already normalizes token accounting: a session's `tokens` is an
 * absolute total whose `input` excludes cached input, and `cache.read` /
 * `cache.write` are reported separately. The public total is therefore the sum
 * of all five fields, exactly like the host's own `TokenUsage.total`, never
 * input plus output alone and never a sum that adds a cached count twice.
 *
 * Everything here treats absent or malformed host data as unavailable. A real
 * all-zero usage object is valid (a child that has not spent tokens yet), but a
 * missing field, a legacy session shape, or a deleted session must never become
 * a fabricated `0` or a requested model presented as the actual model.
 */

import type { OrcaContext } from "./context.ts"
import type { LedgerStore, Order, Run, TokenBreakdown } from "./types.ts"

/** The actual model and usage a child session reports, when available. */
export interface SessionUsage {
  /** Actual model id in `provider/model#variant` form. */
  model?: string
  /** Total tokens: input + output + reasoning + cache read + cache write. */
  tokens?: number
  /** The host's five-part breakdown. Absent while unknown. */
  usage?: TokenBreakdown
  /** Host-reported cumulative USD cost. A real `0` is known; absent is unknown. */
  cost?: number
}

/** Most child sessions one state request may hydrate. */
export const MAX_USAGE_HYDRATION = 64

/** Most direct `session.get` fallbacks after a list attempt. */
const MAX_USAGE_GETS = 32

/** Concurrent host reads while hydrating, so one slow child cannot stall the rest. */
const MAX_USAGE_CONCURRENCY = 4

/** One optional metadata read must never hold up dispatch or a state response. */
export const USAGE_READ_TIMEOUT_MS = 1_000

/** A fresh dispatch only needs a quick seed; missing data can hydrate later. */
export const USAGE_DISPATCH_TIMEOUT_MS = 250

/** Overall budget for the optional state hydration pass. */
export const USAGE_HYDRATION_BUDGET_MS = 1_500

/** Abandoned writes may still land, but the caller never waits past this. */
const USAGE_WRITE_TIMEOUT_MS = 500

/** A failed hydration is not retried on every panel refresh. */
const USAGE_RETRY_MS = 60_000

/** Bound for the negative cache, matching the other live tracker maps. */
const MAX_USAGE_ATTEMPTS = 256

/** A time budget with one abort signal shared by every optional host read. */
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
 * shared signal also asks a cooperative SDK call to cancel; a store write that
 * cannot cancel is still abandoned by the caller, with its rejection observed.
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

/** Attach an observing rejection handler to a write the caller abandoned. */
function abandoned(task: Promise<unknown>): void {
  void task.catch(() => undefined)
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** Validate a host cost. A finite number >= 0 is known; anything else is unknown. */
export function sessionCost(value: unknown): number | undefined {
  return count(value) ? value : undefined
}

/**
 * Validate the host's five-part usage object. Every field must be present and a
 * finite number >= 0; a malformed object is unknown, not zero. A complete
 * all-zero object is valid.
 */
export function tokenBreakdown(value: unknown): TokenBreakdown | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as {
    input?: unknown
    output?: unknown
    reasoning?: unknown
    cache?: unknown
  }
  const cache = raw.cache
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) return undefined
  const cached = cache as { read?: unknown; write?: unknown }
  if (
    !count(raw.input) ||
    !count(raw.output) ||
    !count(raw.reasoning) ||
    !count(cached.read) ||
    !count(cached.write)
  ) {
    return undefined
  }
  return {
    input: raw.input,
    output: raw.output,
    reasoning: raw.reasoning,
    cacheRead: cached.read,
    cacheWrite: cached.write,
  }
}

function breakdownTotal(usage: TokenBreakdown): number {
  return (
    usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
  )
}

/**
 * The host's token total, including cached reads and writes. `undefined` means
 * the host did not report a complete usage object; it is not zero.
 */
export function tokenTotal(value: unknown): number | undefined {
  const usage = tokenBreakdown(value)
  if (!usage) return undefined
  return breakdownTotal(usage)
}

/** Format a host `ModelRef` as the same `provider/model#variant` order input uses. */
export function formatModelRef(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as { id?: unknown; providerID?: unknown; variant?: unknown }
  if (typeof raw.id !== "string" || raw.id.trim() === "") return undefined
  if (typeof raw.providerID !== "string" || raw.providerID.trim() === "") return undefined
  if (
    raw.variant !== undefined &&
    (typeof raw.variant !== "string" || raw.variant.trim() === "")
  ) {
    return undefined
  }

  const id = raw.id.trim()
  const providerID = raw.providerID.trim()
  const variant = typeof raw.variant === "string" ? raw.variant.trim() : undefined
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`
}

/**
 * Read model, usage, and cost from a host `SessionInfo`. Missing or malformed
 * fields are omitted; a complete zero-token object remains `{ tokens: 0 }` and a
 * real zero cost remains `{ cost: 0 }`.
 */
export function usageFromSession(session: unknown): SessionUsage {
  if (!session || typeof session !== "object" || Array.isArray(session)) return {}
  const raw = session as { model?: unknown; tokens?: unknown; cost?: unknown }
  const model = formatModelRef(raw.model)
  const usage = tokenBreakdown(raw.tokens)
  const tokens = usage !== undefined ? breakdownTotal(usage) : undefined
  const cost = sessionCost(raw.cost)
  return {
    ...(model !== undefined ? { model } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(cost !== undefined ? { cost } : {}),
  }
}

/**
 * Merge one host report into an order. This is the single rule set shared by
 * bind seeds, live usage events, hydration, and persistence:
 *
 * - a model only fills a gap; a newer selected-model event always wins;
 * - every breakdown part is cumulative and only moves forward;
 * - the total never regresses and, with a breakdown, is at least the merged sum;
 * - cost only moves forward; a real 0 is stored, an absent cost is left alone;
 * - missing or malformed fields stay unknown rather than becoming zero.
 *
 * Returns true when anything changed.
 */
export function mergeSessionUsage(order: Order, incoming: SessionUsage): boolean {
  let changed = false

  // A snapshot can fill a model the order does not know yet, but it must not
  // replace one a newer `session.model.selected` event already recorded.
  if (incoming.model !== undefined && order.sessionModel === undefined) {
    order.sessionModel = incoming.model
    changed = true
  }

  const incomingUsage = incoming.usage
  if (incomingUsage !== undefined) {
    const stored = order.usage
    const merged: TokenBreakdown = {
      input: stored ? Math.max(stored.input, incomingUsage.input) : incomingUsage.input,
      output: stored ? Math.max(stored.output, incomingUsage.output) : incomingUsage.output,
      reasoning: stored
        ? Math.max(stored.reasoning, incomingUsage.reasoning)
        : incomingUsage.reasoning,
      cacheRead: stored
        ? Math.max(stored.cacheRead, incomingUsage.cacheRead)
        : incomingUsage.cacheRead,
      cacheWrite: stored
        ? Math.max(stored.cacheWrite, incomingUsage.cacheWrite)
        : incomingUsage.cacheWrite,
    }
    if (
      stored === undefined ||
      merged.input !== stored.input ||
      merged.output !== stored.output ||
      merged.reasoning !== stored.reasoning ||
      merged.cacheRead !== stored.cacheRead ||
      merged.cacheWrite !== stored.cacheWrite
    ) {
      order.usage = merged
      changed = true
    }

    // A stale legacy total can be higher than the first breakdown the host
    // reports, so the total is the max of the two rather than the sum alone.
    const total = breakdownTotal(merged)
    if (order.tokens === undefined || total > order.tokens) {
      order.tokens = total
      changed = true
    }
  } else if (
    incoming.tokens !== undefined &&
    (order.tokens === undefined || incoming.tokens > order.tokens)
  ) {
    order.tokens = incoming.tokens
    changed = true
  }

  if (
    incoming.cost !== undefined &&
    (order.cost === undefined || incoming.cost > order.cost)
  ) {
    order.cost = incoming.cost
    changed = true
  }

  return changed
}

/** True when applying a session's stats changed the order. */
export function applySessionUsage(order: Order, session: unknown): boolean {
  return mergeSessionUsage(order, usageFromSession(session))
}

/**
 * Persist a live child's stats under the run's write queue. The target order is
 * re-read and must still own this child, so a rebind or a late event for an old
 * session cannot write usage onto the wrong order. Never throws: usage is
 * optional evidence, not proof of work.
 */
export async function persistSessionUsage(
  store: LedgerStore,
  runID: string,
  orderID: string,
  childSessionID: string,
  session: unknown,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const usage = usageFromSession(session)
  if (
    usage.model === undefined &&
    usage.tokens === undefined &&
    usage.cost === undefined
  ) {
    return false
  }

  let applied = false
  try {
    await store.update(runID, (run) => {
      if (signal?.aborted) return
      const order = run.orders.find(
        (candidate) =>
          candidate.id === orderID && candidate.childSessionID === childSessionID,
      )
      if (!order) return
      applied = mergeSessionUsage(order, usage)
    })
  } catch (error) {
    console.warn("[orca] failed to persist child session usage", error)
    return false
  }
  return applied
}

/**
 * Seed a freshly bound child's model and usage without letting an optional
 * metadata call hold the dispatch open. The replay of pre-bind reports happens
 * before this runs; this never blocks it, and a hung read is cancelled or
 * abandoned at the deadline.
 */
export async function seedSessionUsage(
  ctx: OrcaContext,
  store: LedgerStore,
  runID: string,
  orderID: string,
  childSessionID: string,
  timeoutMs = USAGE_READ_TIMEOUT_MS,
): Promise<boolean> {
  const get = (ctx.session as unknown as { get?: unknown }).get
  if (typeof get !== "function") return false

  const budget = createBudget(timeoutMs)
  try {
    const session = await within(
      (get as (input: unknown, options?: unknown) => Promise<unknown>).call(
        ctx.session,
        { sessionID: childSessionID },
        { signal: budget.signal },
      ),
      budget,
    )
    if (!session) return false

    const write = persistSessionUsage(
      store,
      runID,
      orderID,
      childSessionID,
      session,
    )
    const applied = await within(write, budget)
    if (applied === undefined) abandoned(write)
    return applied === true
  } catch {
    return false
  } finally {
    budget.close()
  }
}

/** A child binding still missing model, usage, or cost that a state read may hydrate. */
interface UsageCandidate {
  childSessionID: string
  run: Run
  order: Order
}
const hydrationAttempts = new WeakMap<OrcaContext, Map<string, number>>()

function attemptsFor(ctx: OrcaContext): Map<string, number> {
  const existing = hydrationAttempts.get(ctx)
  if (existing) return existing
  const created = new Map<string, number>()
  hydrationAttempts.set(ctx, created)
  return created
}

function recentlyAttempted(ctx: OrcaContext, childSessionID: string, now: number): boolean {
  const at = attemptsFor(ctx).get(childSessionID)
  return at !== undefined && now - at < USAGE_RETRY_MS
}

/** Insert as newest and evict the oldest past the bound. */
function rememberAttempt(ctx: OrcaContext, childSessionID: string, at: number): void {
  const attempts = attemptsFor(ctx)
  attempts.delete(childSessionID)
  attempts.set(childSessionID, at)
  while (attempts.size > MAX_USAGE_ATTEMPTS) {
    const oldest = attempts.keys().next().value as string | undefined
    if (oldest === undefined) break
    attempts.delete(oldest)
  }
}

/** Run `task` for each item with at most `limit` calls in flight. */
async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async (): Promise<void> => {
      for (;;) {
        const index = next
        next += 1
        if (index >= items.length) return
        await task(items[index] as T)
      }
    },
  )
  await Promise.all(workers)
}

/** Accept a bare session array or the host's `{ data: [...] }` envelope. */
function sessionListData(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data
  }
  return undefined
}

/** Index a host session list by id; malformed entries are ignored. */
function indexSessions(value: unknown, into: Map<string, unknown>): void {
  const data = sessionListData(value)
  if (!data) return
  for (const session of data) {
    if (!session || typeof session !== "object" || Array.isArray(session)) continue
    const id = (session as { id?: unknown }).id
    if (typeof id === "string" && id.length > 0) into.set(id, session)
  }
}

/**
 * Fill model, token breakdown, total, and cost on panel runs that predate the
 * feature or missed a live `session.usage.updated` event.
 *
 * The preferred path is one bounded `session.list({ parentID })` call for the
 * root's children. Children a list cannot see (an independent or moved session)
 * get a bounded direct `session.get` fallback. Failed lookups are cached for a
 * short time so a refresh cannot become a polling loop. Only the bindings the
 * panel already holds are examined, so this is not a history transcript scan.
 *
 * The passed runs are the view's copies: their orders are updated in place so
 * the current response shows what was found, then each affected run is persisted
 * through its normal write queue.
 */
export async function hydrateMissingUsage(
  ctx: OrcaContext,
  store: LedgerStore,
  rootSessionID: string,
  runs: readonly Run[],
  budgetMs = USAGE_HYDRATION_BUDGET_MS,
): Promise<void> {
  const now = Date.now()
  const candidates = new Map<string, UsageCandidate>()

  for (const run of runs) {
    for (const order of run.orders) {
      const childSessionID = order.childSessionID
      if (!childSessionID) continue
      if (
        order.sessionModel !== undefined &&
        order.tokens !== undefined &&
        order.usage !== undefined &&
        order.cost !== undefined
      ) {
        continue
      }
      if (recentlyAttempted(ctx, childSessionID, now)) continue
      if (candidates.size >= MAX_USAGE_HYDRATION) break
      if (!candidates.has(childSessionID)) {
        candidates.set(childSessionID, { childSessionID, run, order })
      }
    }
    if (candidates.size >= MAX_USAGE_HYDRATION) break
  }

  if (candidates.size === 0) return

  const budget = createBudget(budgetMs)
  try {
    const sessions = new Map<string, unknown>()
    const attempted = new Set<string>()

    // One list call covers every direct child of this root. An unavailable list
    // is not an error: the direct-get fallback below is still authoritative.
    const list = (ctx.session as unknown as { list?: unknown }).list
    if (typeof list === "function") {
      try {
        const result = await within(
          (list as (input: unknown, options?: unknown) => Promise<unknown>).call(
            ctx.session,
            { parentID: rootSessionID, limit: MAX_USAGE_HYDRATION * 2 },
            { signal: budget.signal },
          ),
          budget,
          USAGE_READ_TIMEOUT_MS,
        )
        if (result !== undefined) indexSessions(result, sessions)
      } catch {
        // Fall through to direct reads.
      }
    }

    const unresolved = [...candidates.keys()].filter(
      (childSessionID) => !sessions.has(childSessionID),
    )
    const get = (ctx.session as unknown as { get?: unknown }).get
    if (unresolved.length > 0 && typeof get === "function") {
      const toRead = unresolved.slice(0, MAX_USAGE_GETS)
      await forEachBounded(toRead, MAX_USAGE_CONCURRENCY, async (childSessionID) => {
        if (budget.signal.aborted || budget.remaining() <= 0) return
        attempted.add(childSessionID)
        try {
          const session = await within(
            (get as (input: unknown, options?: unknown) => Promise<unknown>).call(
              ctx.session,
              { sessionID: childSessionID },
              { signal: budget.signal },
            ),
            budget,
            USAGE_READ_TIMEOUT_MS,
          )
          if (session) sessions.set(childSessionID, session)
        } catch {
          // A missing or deleted child stays unavailable, never zero.
        }
      })
    }

    // Cache only IDs the host actually answered or this pass really queried.
    // An ID left past the direct-read quota is not cached, so a later state
    // read reaches the tail instead of retrying the same capped prefix forever.
    for (const childSessionID of sessions.keys()) {
      rememberAttempt(ctx, childSessionID, now)
    }
    for (const childSessionID of attempted) {
      rememberAttempt(ctx, childSessionID, now)
    }

    // Coalesce every patch per run so hydration costs one revision, not one per
    // order. The local view copy is updated first; the durable write re-checks the
    // child binding so a rebind between the read and the write wins.
    const patches = new Map<string, Map<string, SessionUsage>>()
    const byRunID = new Map<string, Run>()
    for (const candidate of candidates.values()) {
      const session = sessions.get(candidate.childSessionID)
      if (!session) continue
      const usage = usageFromSession(session)
      if (
        usage.model === undefined &&
        usage.tokens === undefined &&
        usage.cost === undefined
      ) {
        continue
      }

      // Hydration uses the same merge rules as live events: it only fills a
      // model gap, every usage part and cost only move forward, and a legacy
      // total-only record gains a breakdown without losing its higher total.
      if (!mergeSessionUsage(candidate.order, usage)) continue

      byRunID.set(candidate.run.id, candidate.run)
      let runPatches = patches.get(candidate.run.id)
      if (!runPatches) {
        runPatches = new Map<string, SessionUsage>()
        patches.set(candidate.run.id, runPatches)
      }
      runPatches.set(candidate.order.id, usage)
    }

    for (const [runID, runPatches] of patches) {
      const run = byRunID.get(runID)
      if (!run) continue
      const write = store.update(runID, (current) => {
        for (const [orderID, usage] of runPatches) {
          const target = current.orders.find((order) => order.id === orderID)
          if (!target) continue
          const candidate = [...candidates.values()].find(
            (entry) => entry.run.id === runID && entry.order.id === orderID,
          )
          if (!candidate || target.childSessionID !== candidate.childSessionID) continue
          mergeSessionUsage(target, usage)
        }
      })
      try {
        const observed = await within(write, budget, USAGE_WRITE_TIMEOUT_MS)
        if (observed === undefined) {
          // The view already carries the values above; the write may still land.
          // Never keep the state response waiting for it.
          abandoned(write)
        }
      } catch (error) {
        console.warn("[orca] failed to hydrate child session usage", error)
      }
    }
  } finally {
    budget.close()
  }
}
