/**
 * The run context that survives compaction.
 *
 * The agent mode is durable natively, so the only state that must be re-stated
 * after a compaction is the work itself. OpenCode's `instructions.entry` is the
 * native surface for that (see plan §7.5/§10.8): one bounded entry per root
 * session, kept current by the ledger's onChange callback and warmed on ordinary
 * state access so a restarted session migrates before its next change.
 *
 * Why one entry per root, not one per run: a durable `instructions.entry` has no
 * cleanup lifecycle of its own, so a per-run key grows the model-visible context
 * forever across a long session. The root entry is capped by both run count and
 * character count; the durable ledger still holds every run, and the overflow
 * line points the model at the Run panel for the full history.
 *
 * The text is deliberately mobile- and voice-readable: no timestamps, file
 * lists, costs, or child session IDs, just counts, the first open decision, and
 * honesty about unverified work. Actionable runs are sorted ahead of settled
 * ones so a bound never hides the decision the user must answer.
 *
 * Structured state (run recency, priorities, overflow bookkeeping) lives in the
 * plugin storage under `orca/context/<rootSessionID>`, not in the model-visible
 * entry. It is derived state: losing it costs one rebuild, never a ledger row.
 *
 * Legacy `orca.run.<runID>` entries from earlier builds are merged into the new
 * digest and then removed. Only that prefix is touched; every other instruction
 * entry is left alone.
 */

import type { OrcaContext } from "./context.ts"
import type { Run, Stage, StorageLike } from "./types.ts"
import { emitDiagnostic } from "./diagnostics.ts"
import { isReviewedOrder } from "./report-only.ts"

/** The line that tells the model what to do after a compaction. */
const TAIL = "Re-read the orca skill after compaction."

/** Practical ceiling for a spoken summary of one run. */
const MAX_LENGTH = 240

/** The first open decision's question, kept short enough for voice. */
const QUESTION_MAX = 80

/** The first failure signal, kept short enough for voice. */
const ISSUE_MAX = 60

/** The instruction key that carries the bounded root context. */
export const CONTEXT_ENTRY_KEY = "orca.context"

/** Instruction keys written by older Orca builds, one per run. */
export const LEGACY_CONTEXT_PREFIX = "orca.run."

/** Most runs the model-visible digest may list. */
export const MAX_MODEL_CONTEXT_RUNS = 8

/** Hard character ceiling for the model-visible digest. */
export const MAX_MODEL_CONTEXT_CHARS = 1800

/** Most runs retained in the derived state, so overflow can refill the digest. */
export const MAX_TRACKED_CONTEXT_RUNS = 64

/** Most roots whose derived state is kept in memory. */
const MAX_RETAINED_CONTEXTS = 64
/** One line's budget inside the digest. */
const MAX_CONTEXT_LINE_CHARS = 180

/** Legacy removals per batch. Every owned key is still attempted in one pass. */
const LEGACY_REMOVAL_BATCH = 64

/** Production run ids are `run_` plus lowercase hex; allow older alphanumeric ids. */
const CANONICAL_RUN_ID = /^run_[a-z0-9]{6,64}$/i

/** A recognizable Orca/Foreman per-run summary, even if the key id is unusual. */
const ORCA_SUMMARY = /^(?:Orca|Foreman) run\s+\S+\s*:/i

const CONTEXT_STATE_PREFIX = "orca/context/"
const CONTEXT_STATE_VERSION = 2
const LEGACY_CONTEXT_STATE_VERSION = 1

/**
 * Run context is injected only into mission coordinator sessions. Legacy runs
 * may still be rooted at the human's main session; those roots must not leak
 * worker-run summaries into the human chat.
 */
export interface RunContextOptions {
  /** Cheap synchronous ownership check supplied by the mission store. */
  isCoordinatorRoot?: (rootSessionID: string) => boolean
}

/** Roots already scrubbed this process; the legacy cleanup is once per root. */
const scrubbedNonCoordinatorRoots = new Set<string>()

/** Stage order and the human label used in the summary. */
const STAGE_LABELS: ReadonlyArray<[Stage, string]> = [
  ["queued", "queued"],
  ["running", "running"],
  ["returned", "unverified"],
  ["verifying", "verifying"],
  ["verified", "verified earlier"],
  ["failed", "failed"],
  ["needs-input", "needs input"],
]

/** Stages that still owe work even when no decision is open. */
const OPEN_STAGES: ReadonlySet<Stage> = new Set<Stage>([
  "queued",
  "running",
  "returned",
  "needs-input",
  "verifying",
])

function truncate(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, " ")
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/** Distinct paths that changed outside every order's declared files. */
function unattributedCount(run: Run): number {
  const paths = new Set<string>()
  for (const order of run.orders) {
    for (const path of order.verify?.unattributed ?? []) paths.add(path)
  }
  return paths.size
}

function ordersText(run: Run): string {
  const counts = new Map<Stage, number>()
  let reviewed = 0
  for (const order of run.orders) {
    counts.set(order.stage, (counts.get(order.stage) ?? 0) + 1)
    // Reviewed report-only orders keep the `returned` done stage. Report them
    // as reviewed, not as unverified work, without inventing a new stage.
    if (order.stage === "returned" && isReviewedOrder(order)) reviewed += 1
  }
  if (reviewed > 0) counts.set("returned", (counts.get("returned") ?? 0) - reviewed)

  const stages = STAGE_LABELS.filter(([stage]) => (counts.get(stage) ?? 0) > 0).map(
    ([stage, label]) => `${counts.get(stage)} ${label}`,
  )
  if (reviewed > 0) stages.push(`${reviewed} reviewed`)

  const total = plural(run.orders.length, "order")
  return stages.length > 0 ? `${total} (${stages.join(", ")})` : total
}

/**
 * The single most useful failure signal: the first check that actually failed,
 * else the first verification reason. Incomplete checks are not failures.
 */
function firstIssue(run: Run): string | undefined {
  for (const order of run.orders) {
    const checks = order.verify?.checks ?? order.report?.checks ?? []
    const failed = checks.find((check) => !check.passed && check.incomplete !== true)
    if (failed?.name) return failed.name
  }

  for (const order of run.orders) {
    const reason = order.verify?.reasons?.[0]
    if (reason) return reason
  }

  return undefined
}

function summaryBody(run: Run, questionMax: number, issueMax = ISSUE_MAX): string {
  const clauses = [`Orca run ${run.id}: ${ordersText(run)}`]

  const issue = firstIssue(run)
  if (issue) clauses.push(`issue: ${truncate(issue, issueMax)}`)

  const open = (run.decisions ?? []).filter((decision) => decision.status === "open")
  if (open.length > 0) {
    const question = open[0].question ? truncate(open[0].question, questionMax) : ""
    clauses.push(
      `${plural(open.length, "open decision")}${question ? `: ${question}` : ""}`,
    )
  }

  const unattributed = unattributedCount(run)
  if (unattributed > 0) clauses.push(`unattributed changes: ${unattributed}`)

  // A compaction summary is historical: verification can be invalidated by later edits
  // without a ledger event. Never tell the model the current tree is verified.
  if (run.orders.some((order) => order.stage === "verified")) {
    clauses.push("verdicts are from the last check; call orca_verify again")
  }

  return clauses.join("; ")
}

/**
 * One compact line describing a run. Stage counts use the user-facing words
 * ("unverified", "needs input"), never internal stage names.
 */
export function runSummaryText(run: Run): string {
  // A question already carries its own terminal punctuation; don't double it.
  const finish = (body: string): string => {
    const tail = /[.!?]$/.test(body) ? ` ${TAIL}` : `. ${TAIL}`
    // Never cut the closing instruction: shrink the body if it overflows.
    const room = MAX_LENGTH - tail.length
    const trimmed =
      body.length <= room ? body : `${body.slice(0, Math.max(0, room - 1)).trimEnd()}…`
    return `${trimmed}${tail}`
  }

  let text = finish(summaryBody(run, QUESTION_MAX))

  // A long run id, question, or issue can still overflow. Give the question
  // the remaining room first, then the issue, so the tail is never cut.
  if (text.length > MAX_LENGTH) {
    const overflow = text.length - MAX_LENGTH
    const questionMax = Math.max(12, QUESTION_MAX - overflow)
    text = finish(summaryBody(run, questionMax))
  }

  if (text.length > MAX_LENGTH) {
    const overflow = text.length - MAX_LENGTH
    const issueMax = Math.max(12, ISSUE_MAX - overflow)
    text = finish(summaryBody(run, QUESTION_MAX, issueMax))
  }

  return text
}

/** One run's retained contribution to the root digest. */
interface ContextRun {
  id: string
  revision: number
  updatedAt: number
  /** Lower sorts first: 0 open decision, 1 needs input/failed, 2 in flight, 3 settled. */
  priority: number
  /** The run facts without the run id, already trimmed for one digest line. */
  body: string
}

/** The derived digest state only; the ledger remains the source of truth. */
interface RootContext {
  rootSessionID: string
  runs: Map<string, ContextRun>
  /**
   * At least one run exists outside the bounded tracked set. This is a boolean
   * on purpose: counting unique ids would require unbounded id tracking, and a
   * total that grows every time an evicted run is updated is not honest.
   */
  overflow: boolean
  /** The one-time instruction scan has been attempted in this process. */
  loaded: boolean
  /** A warm/load request already queued for this root. */
  warming?: Promise<void>
  /** Last digest confirmed written, so a repeated event is a no-op. */
  lastText?: string
  /** Last serialized derived state confirmed written. */
  lastState?: string
  /** Legacy keys still to remove; retried on later writes. */
  pendingLegacy: string[]
}

interface StoredContext {
  version: number
  rootSessionID: string
  overflow: boolean
  runs: ContextRun[]
}

/**
 * How many run revisions are remembered for debounce and stale-drop.
 *
 * This is a memory bound, not a correctness switch: a revision is only evicted
 * after hundreds of other runs have been synced, and any run with a write in
 * flight is pinned and never evicted.
 */
const MAX_RETAINED_REVISIONS = 256

/** Latest revision seen per run, so a debounced write never regresses. */
const latestRevision = new Map<string, number>()

/** Runs with a write queued or running; these revisions must survive trimming. */
const pendingWrites = new Map<string, number>()

/** Tail of the summary write queue per root session. */
const queues = new Map<string, Promise<void>>()

/** Derived per-root context, bounded and least-recently-used. */
const contexts = new Map<string, RootContext>()

/**
 * Retention state, visible for tests. The module otherwise has no diagnostics:
 * the maps are an implementation detail of `syncRunSummary`.
 */
export interface SummaryRetentionState {
  /** Runs whose latest revision is remembered. */
  revisions: number
  /** Runs with a queued or running write. */
  pending: number
  /** Roots whose write chain has not settled yet. */
  queues: number
  /** The revision cache cap; `revisions` may only exceed it while writes are pinned. */
  limit: number
  /** Roots whose derived context is in memory. */
  contexts: number
  /** Runs retained across every in-memory root context. */
  contextRuns: number
  /** The derived-context root cap. */
  contextLimit: number
}

/** Test-only view of the module's retention footprint. */
export function summaryRetentionState(): SummaryRetentionState {
  let contextRuns = 0
  for (const context of contexts.values()) contextRuns += context.runs.size
  return {
    revisions: latestRevision.size,
    pending: pendingWrites.size,
    queues: queues.size,
    limit: MAX_RETAINED_REVISIONS,
    contexts: contexts.size,
    contextRuns,
    contextLimit: MAX_RETAINED_CONTEXTS,
  }
}

/** Test-only reset so one test's retained state cannot leak into the next. */
export function resetSummaryRetention(): void {
  latestRevision.clear()
  pendingWrites.clear()
  queues.clear()
  contexts.clear()
  scrubbedNonCoordinatorRoots.clear()
}

/** Remember a revision as most recently used. Trimming happens after it is pinned. */
function rememberRevision(runID: string, revision: number): void {
  // Re-insert so Map iteration order is least- to most-recently used.
  latestRevision.delete(runID)
  latestRevision.set(runID, revision)
}

function trimRevisions(): void {
  if (latestRevision.size <= MAX_RETAINED_REVISIONS) return
  for (const runID of latestRevision.keys()) {
    if (latestRevision.size <= MAX_RETAINED_REVISIONS) return
    // A queued write is checked against this entry when it runs. Evicting it
    // would silently drop that write, so pinned runs are never trimmed.
    if (pendingWrites.has(runID)) continue
    latestRevision.delete(runID)
  }
}

function pinWrite(runID: string): void {
  pendingWrites.set(runID, (pendingWrites.get(runID) ?? 0) + 1)
}

function releaseWrite(runID: string): void {
  const count = pendingWrites.get(runID)
  if (count === undefined) return
  if (count <= 1) pendingWrites.delete(runID)
  else pendingWrites.set(runID, count - 1)
}

function contextFor(rootSessionID: string): RootContext {
  const existing = contexts.get(rootSessionID)
  if (existing) {
    // Re-insert so Map iteration order is least- to most-recently used.
    contexts.delete(rootSessionID)
    contexts.set(rootSessionID, existing)
    return existing
  }

  const created: RootContext = {
    rootSessionID,
    runs: new Map(),
    overflow: false,
    loaded: false,
    pendingLegacy: [],
  }
  contexts.set(rootSessionID, created)
  trimContexts()
  return created
}

function trimContexts(): void {
  if (contexts.size <= MAX_RETAINED_CONTEXTS) return
  for (const [rootSessionID] of contexts) {
    if (contexts.size <= MAX_RETAINED_CONTEXTS) return
    // A queued write owns this object; evicting it would make the next change
    // reload from storage and could race the in-flight write.
    if (queues.has(rootSessionID)) continue
    contexts.delete(rootSessionID)
  }
}

function hasOpenDecision(run: Run): boolean {
  return (run.decisions ?? []).some((decision) => decision.status === "open")
}

function runPriority(run: Run): number {
  if (hasOpenDecision(run)) return 0
  if (run.orders.some((order) => order.stage === "needs-input" || order.stage === "failed")) {
    return 1
  }
  if (run.orders.some((order) => OPEN_STAGES.has(order.stage) && !isReviewedOrder(order))) {
    return 2
  }
  return 3
}

/** The run facts for one digest line, without duplicating the run id. */
function contextRunBody(run: Run): string {
  const prefix = `Orca run ${run.id}: `
  const body = summaryBody(run, QUESTION_MAX)
  const compact = body.startsWith(prefix) ? body.slice(prefix.length) : body
  return truncate(compact, MAX_CONTEXT_LINE_CHARS)
}

function priorityFromText(text: string): number {
  if (/open decision/i.test(text)) return 0
  if (/needs input|failed|issue:/i.test(text)) return 1
  if (/running|queued|unverified|verifying/i.test(text)) return 2
  return 3
}

/** Convert one old per-run instruction value into a digest entry. */
function legacyRun(runID: string, value: unknown): ContextRun | undefined {
  if (typeof value !== "string") return undefined
  let body = value.trim()
  if (body.endsWith(TAIL)) body = body.slice(0, -TAIL.length).trim()
  const prefix = `Orca run ${runID}: `
  if (body.startsWith(prefix)) body = body.slice(prefix.length)
  if (body.length === 0) return undefined
  return {
    id: runID,
    revision: 0,
    updatedAt: 0,
    priority: priorityFromText(body),
    body: truncate(body, MAX_CONTEXT_LINE_CHARS),
  }
}

/**
 * True only for a legacy entry Orca itself wrote. A key is owned when its
 * suffix is a canonical run id or its value is a recognizable per-run summary;
 * a user instruction that merely lives under the reserved prefix is left alone.
 */
function ownsLegacyEntry(key: string, value: unknown): boolean {
  if (!key.startsWith(LEGACY_CONTEXT_PREFIX)) return false
  const runID = key.slice(LEGACY_CONTEXT_PREFIX.length)
  if (CANONICAL_RUN_ID.test(runID)) return true
  return typeof value === "string" && ORCA_SUMMARY.test(value.trim())
}

/** True only for the root digest this module writes (`orca.context`). */
function ownsContextEntry(value: unknown): boolean {
  if (typeof value !== "string") return false
  const text = value.trim()
  return text.startsWith("Orca run context:") || text === TAIL
}

/**
 * A root that is not a mission coordinator gets no run context at all. Remove
 * the digest and every legacy per-run entry once per root per process, using
 * the same ownership checks as the normal migration so user instructions that
 * merely sit under a reserved prefix are preserved.
 */
async function scrubNonCoordinatorRoot(
  ctx: OrcaContext,
  rootSessionID: string,
): Promise<void> {
  if (scrubbedNonCoordinatorRoots.has(rootSessionID)) return
  scrubbedNonCoordinatorRoots.add(rootSessionID)

  const entry = ctx.session?.instructions?.entry
  const list = entry?.list
  const remove = entry?.remove
  if (typeof list !== "function" || typeof remove !== "function") return

  let entries: readonly { key: string; value: unknown }[] | undefined
  try {
    entries = await list({ sessionID: rootSessionID })
  } catch {
    return
  }
  for (const item of entries ?? []) {
    if (!item || typeof item.key !== "string") continue
    const owned =
      item.key === CONTEXT_ENTRY_KEY
        ? ownsContextEntry(item.value)
        : ownsLegacyEntry(item.key, item.value)
    if (!owned) continue
    try {
      await remove({ sessionID: rootSessionID, key: item.key })
    } catch {
      // Best effort: the next process retries the scrub.
    }
  }
}

/** Merge run ids and facts from an already-written digest, for a state reload. */
function mergeContextText(context: RootContext, text: string): void {
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("- ")) {
      // A previous digest said there were more runs; preserve that signal even
      // when only the model-visible text survives a state loss.
      if (line.startsWith("…") && /more runs?/i.test(line)) context.overflow = true
      continue
    }
    const separator = line.indexOf(": ")
    if (separator <= 2) continue
    const runID = line.slice(2, separator)
    if (!/^[a-zA-Z0-9_.-]+$/.test(runID) || context.runs.has(runID)) continue
    const body = truncate(line.slice(separator + 2), MAX_CONTEXT_LINE_CHARS)
    if (body.length === 0) continue
    context.runs.set(runID, {
      id: runID,
      revision: 0,
      updatedAt: 0,
      priority: priorityFromText(body),
      body,
    })
  }
  trimTrackedRuns(context)
}

function sortedContextRuns(context: RootContext): ContextRun[] {
  return [...context.runs.values()].sort(
    (left, right) =>
      left.priority - right.priority ||
      right.updatedAt - left.updatedAt ||
      left.id.localeCompare(right.id),
  )
}

function trimTrackedRuns(context: RootContext): void {
  if (context.runs.size <= MAX_TRACKED_CONTEXT_RUNS) return
  context.overflow = true
  for (const run of sortedContextRuns(context).slice(MAX_TRACKED_CONTEXT_RUNS)) {
    context.runs.delete(run.id)
  }
}

/** Apply one ledger change, with the same newest-revision rule as the entry. */
function applyRun(context: RootContext, run: Run): void {
  const existing = context.runs.get(run.id)
  if (existing && existing.revision > run.revision) return

  const next: ContextRun = {
    id: run.id,
    revision: run.revision,
    updatedAt: run.updatedAt,
    priority: runPriority(run),
    body: contextRunBody(run),
  }

  if (
    existing &&
    existing.revision === next.revision &&
    existing.updatedAt === next.updatedAt &&
    existing.priority === next.priority &&
    existing.body === next.body
  ) {
    return
  }

  context.runs.set(run.id, next)
  trimTrackedRuns(context)
}

function contextStateKey(rootSessionID: string): string {
  return `${CONTEXT_STATE_PREFIX}${rootSessionID}`
}

function serializeContext(context: RootContext): StoredContext {
  return {
    version: CONTEXT_STATE_VERSION,
    rootSessionID: context.rootSessionID,
    overflow: context.overflow,
    runs: sortedContextRuns(context),
  }
}

/** Parse derived state; anything unrecognised is ignored and rebuilt. */
function restoreContext(rootSessionID: string, value: unknown): RootContext | undefined {
  let raw = value
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined

  const stored = raw as StoredContext & { known?: unknown }
  if (
    (stored.version !== CONTEXT_STATE_VERSION &&
      stored.version !== LEGACY_CONTEXT_STATE_VERSION) ||
    stored.rootSessionID !== rootSessionID ||
    !Array.isArray(stored.runs)
  ) {
    return undefined
  }

  const runs = new Map<string, ContextRun>()
  for (const value of stored.runs) {
    if (!value || typeof value !== "object") continue
    const run = value as ContextRun
    if (
      typeof run.id !== "string" ||
      run.id.length === 0 ||
      typeof run.revision !== "number" ||
      !Number.isFinite(run.revision) ||
      typeof run.updatedAt !== "number" ||
      !Number.isFinite(run.updatedAt) ||
      typeof run.priority !== "number" ||
      !Number.isFinite(run.priority) ||
      typeof run.body !== "string"
    ) {
      continue
    }
    runs.set(run.id, {
      id: run.id,
      revision: run.revision,
      updatedAt: run.updatedAt,
      priority: run.priority,
      body: truncate(run.body, MAX_CONTEXT_LINE_CHARS),
    })
  }

  const overflow =
    stored.version === CONTEXT_STATE_VERSION
      ? stored.overflow === true
      : typeof stored.known === "number" &&
        Number.isFinite(stored.known) &&
        stored.known > runs.size

  const context: RootContext = {
    rootSessionID,
    runs,
    overflow,
    loaded: false,
    pendingLegacy: [],
  }
  // A legacy state file still needs one write to reach the current shape.
  context.lastState =
    stored.version === CONTEXT_STATE_VERSION
      ? JSON.stringify(serializeContext(context))
      : undefined
  return context
}

/**
 * Read the derived state and scan instruction entries once per process/root.
 *
 * The scan is the only unbounded lookup: it finds our digest and the legacy
 * per-run keys. It runs once per root after a reload, never per change. A
 * failed scan is not retried for every change; the next process reload retries.
 */
async function loadContext(ctx: OrcaContext, context: RootContext): Promise<void> {
  if (context.loaded) return

  const storage = (ctx as { storage?: StorageLike }).storage
  if (storage && typeof storage.get === "function") {
    try {
      const restored = restoreContext(
        context.rootSessionID,
        await storage.get(contextStateKey(context.rootSessionID)),
      )
      if (restored) {
        context.runs = restored.runs
        context.overflow = restored.overflow
        context.lastState = restored.lastState
      }
    } catch {
      // Derived state is optional: a failed read falls back to the instruction
      // digest and then to this change alone.
    }
  }

  const entry = ctx.session?.instructions?.entry
  const list = entry?.list
  const legacy: Array<{ key: string; value: unknown }> = []
  if (typeof list === "function") {
    try {
      // The promise SDK exposes `InstructionEntryInfo` as
      // `{ key: string; value: JsonValue }`; `key` is the slash-free client key
      // (the host stores it under its own `api/<key>` namespace).
      const entries = await list({ sessionID: context.rootSessionID })
      for (const item of entries ?? []) {
        if (!item || typeof item.key !== "string") continue
        if (item.key === CONTEXT_ENTRY_KEY) {
          if (typeof item.value === "string") {
            if (context.lastText === undefined) context.lastText = item.value
            mergeContextText(context, item.value)
          }
          continue
        }
        if (ownsLegacyEntry(item.key, item.value)) {
          legacy.push({ key: item.key, value: item.value })
        }
      }
    } catch {
      // The entry API may be unavailable in a slim host or a test double. The
      // digest below still writes; only legacy cleanup is deferred.
    }
  }

  for (const item of legacy) {
    const runID = item.key.slice(LEGACY_CONTEXT_PREFIX.length)
    if (runID.length > 0 && !context.runs.has(runID)) {
      const run = legacyRun(runID, item.value)
      if (run) context.runs.set(runID, run)
    }
    // Every owned key is queued; removal processes all of them in one pass.
    context.pendingLegacy.push(item.key)
  }

  trimTrackedRuns(context)
  context.loaded = true
}

function contextHeader(
  shown: number,
  attention: number,
  decisions: number,
  partial: boolean,
): string {
  // Never print a unique total here. The tracked set is bounded, and counting
  // ids outside it would need unbounded state. "At least" is the honest claim
  // when runs were evicted or more tracked runs exist than the digest shows.
  const attentionText =
    attention > 0
      ? `, ${partial ? "at least " : ""}${attention} need attention`
      : ""
  const decisionText =
    decisions > 0
      ? ` (${partial ? "at least " : ""}${decisions} awaiting a decision)`
      : ""
  // Always "showing", never "N total": even a complete-looking tracked set can
  // be a bounded subset after an upgrade, restart, or state rebuild.
  return `Orca run context: showing ${shown} run${shown === 1 ? "" : "s"}${attentionText}${decisionText}.`
}

/**
 * Build the bounded digest. The loop drops the least urgent line until the text
 * fits both the run cap and the character cap, so the closing instruction and
 * the overflow signal always survive.
 */
function buildContextText(context: RootContext): string {
  const runs = sortedContextRuns(context)
  const tracked = runs.length
  const attention = runs.filter((run) => run.priority <= 2).length
  const decisions = runs.filter((run) => run.priority === 0).length
  const maximum = Math.min(MAX_MODEL_CONTEXT_RUNS, tracked)

  for (let shown = maximum; shown >= 0; shown -= 1) {
    const visible = runs.slice(0, shown)
    // "More" is a boolean, not an exact total: eviction and digest truncation
    // both make a unique count unknowable without unbounded id tracking.
    const more = context.overflow || tracked > shown
    const parts = [contextHeader(shown, attention, decisions, more)]
    for (const run of visible) {
      // Bound the whole line, not just the facts: an unexpectedly long run id
      // must not defeat the digest's character cap.
      parts.push(truncate(`- ${run.id}: ${run.body}`, MAX_CONTEXT_LINE_CHARS + 2))
    }
    if (more) {
      parts.push("…more runs are not shown; see the Run panel for full history.")
    }
    parts.push(TAIL)
    const text = parts.join("\n")
    if (text.length <= MAX_MODEL_CONTEXT_CHARS) return text
  }

  // The loop always reaches zero, whose header + overflow + tail is tiny. This
  // is a defensive return, not a second policy.
  return TAIL
}

async function removeLegacyEntries(ctx: OrcaContext, context: RootContext): Promise<void> {
  if (context.pendingLegacy.length === 0) return
  const remove = ctx.session?.instructions?.entry?.remove
  if (typeof remove !== "function") {
    // No removal API in this host; do not retry forever.
    context.pendingLegacy = []
    return
  }

  const pending = context.pendingLegacy
  const remaining: string[] = []
  // Process every owned key in one migration pass, in bounded batches. A cap
  // would leave old entries model-visible until several future restarts.
  for (let start = 0; start < pending.length; start += LEGACY_REMOVAL_BATCH) {
    const batch = pending.slice(start, start + LEGACY_REMOVAL_BATCH)
    for (const key of batch) {
      try {
        await remove({ sessionID: context.rootSessionID, key })
      } catch {
        remaining.push(key)
      }
    }
  }
  context.pendingLegacy = remaining
}

/**
 * Write the derived state and the bounded digest, skipping either when its
 * content is unchanged. Legacy keys are removed only after the new digest has
 * been confirmed written.
 */
async function flushContext(
  ctx: OrcaContext,
  context: RootContext,
  runID?: string,
): Promise<void> {
  const storage = (ctx as { storage?: StorageLike }).storage
  const state = serializeContext(context)
  const stateJSON = JSON.stringify(state)
  if (context.lastState !== stateJSON) {
    try {
      if (storage && typeof storage.set === "function") {
        await storage.set(contextStateKey(context.rootSessionID), state)
      }
      context.lastState = stateJSON
    } catch (error) {
      console.warn("[orca] failed to persist the derived run context", error)
    }
  }

  const text = buildContextText(context)
  if (text !== context.lastText) {
    const writeStartedAt = Date.now()
    try {
      await ctx.session.instructions.entry.put({
        sessionID: context.rootSessionID,
        key: CONTEXT_ENTRY_KEY,
        value: text,
      })
      context.lastText = text
      // Success only: counts and timing, never the summary text or its bytes.
      emitDiagnostic(ctx, {
        event: "summary.sync",
        ...(runID !== undefined ? { runID } : {}),
        rootSessionID: context.rootSessionID,
        durationMs: Date.now() - writeStartedAt,
        outcome: "ok",
        data: { ok: true },
      })
    } catch (error) {
      emitDiagnostic(ctx, {
        event: "summary.sync",
        ...(runID !== undefined ? { runID } : {}),
        rootSessionID: context.rootSessionID,
        durationMs: Date.now() - writeStartedAt,
        outcome: "error",
        errorKind: "storage",
        errorCode: "summary_write_failed",
        data: { ok: false },
      })
      console.error("orca: failed to update the run context", error)
      // Keep legacy entries: the new digest did not land, so removing them
      // would discard the only durable copy of those runs.
      return
    }
  }

  await removeLegacyEntries(ctx, context)
}

/**
 * Mirror the current run set into the root session's single bounded context
 * entry, where it is replayed as a `<context>` block after compaction.
 *
 * Best effort by design: this runs from a ledger callback, so a failure must
 * never break the write that triggered it. Writes are debounced per run (a
 * stale revision is dropped) and serialized per root (two runs never race).
 *
 * The entry is rebuilt from a bounded in-memory accumulator plus one load from
 * the durable digest and instruction list after a restart. A change never reads
 * the ledger history: that keeps the cost constant as the root grows.
 */
async function enqueueRootWrite(
  rootSessionID: string,
  task: () => Promise<void>,
): Promise<void> {
  const previous = queues.get(rootSessionID) ?? Promise.resolve()
  const next = previous.then(task, task)
  // Keep the tail settled so one failed write cannot poison the queue.
  const tail = next.catch(() => undefined)
  queues.set(rootSessionID, tail)

  try {
    await next
  } catch (error) {
    // A ledger callback must never fail because context maintenance did.
    console.error("orca: failed to sync the run context", error)
  } finally {
    // A newer write for this root chained onto `tail` and will clean up itself.
    if (queues.get(rootSessionID) === tail) queues.delete(rootSessionID)
    // Entries pinned for a write may now be evictable.
    trimRevisions()
    trimContexts()
  }
}

export async function syncRunSummary(
  ctx: OrcaContext,
  run: Run,
  options: RunContextOptions = {},
): Promise<void> {
  if (
    options.isCoordinatorRoot !== undefined &&
    !options.isCoordinatorRoot(run.rootSessionID)
  ) {
    await scrubNonCoordinatorRoot(ctx, run.rootSessionID)
    return
  }
  const seen = latestRevision.get(run.id)
  if (seen !== undefined && run.revision < seen) return

  rememberRevision(run.id, run.revision)
  pinWrite(run.id)
  // Pin before trimming: the revision just remembered is the one about to be
  // queued, so it must never be the unpinned entry trimRevisions evicts.
  trimRevisions()

  const context = contextFor(run.rootSessionID)
  await enqueueRootWrite(run.rootSessionID, async () => {
    try {
      // A newer revision was queued while this one waited: let that one write.
      if (latestRevision.get(run.id) !== run.revision) return
      await loadContext(ctx, context)
      applyRun(context, run)
      await flushContext(ctx, context, run.id)
    } finally {
      releaseWrite(run.id)
    }
  })
}

/**
 * Eagerly load a root's durable context and migrate any legacy per-run entries
 * before the first run change. The ordinary state RPC calls this, so opening a
 * restarted session closes the gap even when no new work arrives. The normal
 * `syncRunSummary` path does the same lazily on the next change.
 *
 * Repeated calls are cheap: once a root is loaded this returns without another
 * instruction scan or queue entry, and simultaneous calls share one request.
 * A root with no digest, no legacy keys, and no tracked runs is left untouched,
 * so this never creates an empty instruction entry.
 */
export async function warmRunContext(
  ctx: OrcaContext,
  rootSessionID: string,
  options: RunContextOptions = {},
): Promise<void> {
  if (
    options.isCoordinatorRoot !== undefined &&
    !options.isCoordinatorRoot(rootSessionID)
  ) {
    await scrubNonCoordinatorRoot(ctx, rootSessionID)
    return
  }
  const context = contextFor(rootSessionID)
  // Ordinary state access can happen on every panel refresh. Join an in-flight
  // warm, or return once this root has finished loading, without another
  // instruction scan or queue entry.
  if (context.warming) return context.warming
  if (context.loaded) return

  const warming = enqueueRootWrite(rootSessionID, async () => {
    if (context.loaded) return
    await loadContext(ctx, context)
    if (
      context.runs.size === 0 &&
      context.pendingLegacy.length === 0 &&
      context.lastText === undefined
    ) {
      return
    }
    await flushContext(ctx, context)
  })
  context.warming = warming
  try {
    await warming
  } finally {
    if (context.warming === warming) context.warming = undefined
  }
}
