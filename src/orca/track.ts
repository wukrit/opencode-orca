/**
 * Correlate native subagent sessions back to ledger orders.
 *
 * OpenCode emits a `session.synthetic` event on the *parent* session when a
 * background child finishes. Its metadata carries the child session ID, so no
 * polling or tool-result correlation is needed. Execution failures arrive on
 * the child session itself, so those are resolved through `session.get` and
 * the child's `parentID`.
 */

import type { OrcaContext } from "./context.ts"
import type { Order, ReportStatus, Run, Stage } from "./types.ts"
import type { LedgerStore } from "./types.ts"
import { emitDiagnostic } from "./diagnostics.ts"
import { formatModelRef, mergeSessionUsage, persistSessionUsage, usageFromSession } from "./usage.ts"

const MAX_NOTE = 500
const MAX_PENDING_REPORTS = 100
/**
 * Bound for the per-child live evidence maps. Old children are forgotten in
 * insertion order; a duplicate delivered after that window is treated as new
 * work, which is the accepted cost of bounded memory.
 */
const MAX_LIVE_REPORTS = 100

/**
 * Child statuses that need the orchestrator or user, not ordinary returned
 * work. `needs-review` means the report is not done and `needs-agent` means the
 * child needs its master; both land in the existing `needs-input` stage.
 */
const NEEDS_INPUT_STATUSES: ReadonlySet<string> = new Set([
  "blocked",
  "needs-agent",
  "needs-decision",
  "needs-info",
  "needs-review",
])

/**
 * The status line the doctrine asks each child to emit. It leads its own line
 * anywhere in the report, not only the first characters: the prescribed format
 * puts the status block after the summary.
 */
const STATUS_LINE = /^[-\s>*_`#]*status\s*:\s*([a-z-]+)\b/gim

/**
 * The worker footer lists every status separated by pipes. A low-reasoning child
 * can echo that menu after its real block; the first token must not become the
 * verdict. Only a pipe followed by another known status is a menu, so a normal
 * `status: done | note` still counts.
 */
const STATUS_MENU_SUFFIX = /^[ \t]*\|[ \t]*([a-z-]+)\b/i

/** Status tokens the doctrine defines; anything else is not a verdict. */
const REPORT_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "blocked",
  "needs-agent",
  "needs-decision",
  "needs-info",
  "needs-review",
])

/** Stages a follow-up execution can resume. */
const RESUMABLE_STAGES: ReadonlySet<Stage> = new Set<Stage>(["needs-input", "returned", "failed"])

export interface SubagentReportPatch {
  stage: Stage
  note: string
  returnedAt?: number
}

interface PendingReport {
  text: string
  state?: string
  at: number
}

/**
 * A terminal execution event (failure or user stop) that arrived before the
 * child was bound to an order. It is replayed by `flushPendingReports` once the
 * binding lands, so the order cannot stay `running` until a restart.
 */
interface PendingTerminal {
  note?: string
  at: number
}

/**
 * The last report seen for a child during this tracker's lifetime. OpenCode can
 * deliver one child completion on two channels (`session.inbox.enqueued` and
 * `session.synthetic`); the signature plus execution generation tell a repeated
 * delivery apart from identical text produced by a later execution.
 */
interface LiveReportDelivery {
  signature: string
  generation: number
  /**
   * A terminal event (execution failure or user stop) ended this generation.
   * Late duplicates from the same execution must not resurrect it; only a new
   * `execution.started` (which advances the generation) starts fresh work.
   */
  terminal?: boolean
}

/**
 * Reports can arrive before dispatch has bound `childSessionID` to an order.
 * Keep the latest report per child until the binding lands.
 */
const pendingReports = new Map<string, PendingReport>()

/**
 * Terminal evidence for children that reported failure before their order was
 * bound. Bounded like `pendingReports`; consumed as soon as the binding lands.
 */
const pendingTerminals = new Map<string, PendingTerminal>()

/** Remove a leading `<background-result …>` wrapper and its closing tag. */
export function stripBackgroundWrapper(text: string): string {
  let result = text.trim()
  result = result.replace(/^<background-result\b[^>]*>\s*/i, "")
  result = result.replace(/\s*<\/background-result>\s*$/i, "")
  return result.trim()
}

/**
 * Read `state="…"` from a leading `<background-result …>` tag.
 *
 * The wrapper state is authoritative: OpenCode keeps `metadata.state` at
 * `"completed"` even when outstanding work makes the rendered state `"running"`.
 */
export function backgroundResultState(text: string): string | undefined {
  const tag = /^\s*<background-result\b([^>]*)>/i.exec(text ?? "")
  if (!tag) return undefined
  const attribute = /(?:^|\s)state\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag[1] ?? "")
  const value = (attribute?.[1] ?? attribute?.[2] ?? attribute?.[3] ?? "").trim()
  return value.length > 0 ? value : undefined
}

/** Last `limit` characters, keeping the end where the verdict usually is. */
function tail(text: string, limit = MAX_NOTE): string {
  return text.length <= limit ? text : text.slice(text.length - limit)
}

/**
 * The final report block wins. A child may quote an earlier `status:` line
 * (for example a parent's review verdict) before its own final block, so scan
 * every valid status line and keep the last one rather than the first.
 */
function finalStatus(text: string): string | undefined {
  let status: string | undefined
  STATUS_LINE.lastIndex = 0
  for (let match = STATUS_LINE.exec(text); match !== null; match = STATUS_LINE.exec(text)) {
    const token = (match[1] ?? "").toLowerCase()
    if (!REPORT_STATUSES.has(token)) continue
    const suffix = STATUS_MENU_SUFFIX.exec(text.slice(match.index + match[0].length))
    const following = (suffix?.[1] ?? "").toLowerCase()
    if (following !== "" && REPORT_STATUSES.has(following)) continue
    status = token
  }
  return status
}

function hasNeedsInputStatus(text: string): boolean {
  const status = finalStatus(text)
  return status !== undefined && NEEDS_INPUT_STATUSES.has(status)
}

/**
 * The footer status a stored child report carries, or undefined when the note
 * has no recognized `status:` line. `Order.note` keeps the last 500 characters
 * of the child body, so the footer is normally present; readers such as
 * `orca_fanout` use this without changing what the tracker writes.
 */
export function reportStatusFromNote(note: string | undefined): ReportStatus | undefined {
  const status = finalStatus(note ?? "")
  return status !== undefined && REPORT_STATUSES.has(status)
    ? (status as ReportStatus)
    : undefined
}

/**
 * The report status token for diagnostics. A report with no recognizable token
 * is `done` when it returned and `unknown` otherwise; no text leaves this layer.
 */
function reportStatusFor(text: string, stage: Stage): ReportStatus {
  const status = finalStatus(text)
  if (status !== undefined && REPORT_STATUSES.has(status)) return status as ReportStatus
  return stage === "returned" ? "done" : "unknown"
}

/** Correlate one applied report with its order, without any body text. */
function emitAppliedReport(
  ctx: OrcaContext,
  input: {
    runID: string
    orderID: string
    rootSessionID?: string
    childSessionID?: string
    stage: Stage
    status: ReportStatus
    durationMs?: number
    outcome: "ok" | "partial"
  },
): void {
  const correlation = {
    runID: input.runID,
    orderID: input.orderID,
    ...(input.rootSessionID !== undefined ? { rootSessionID: input.rootSessionID } : {}),
    ...(input.childSessionID !== undefined ? { childSessionID: input.childSessionID } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    outcome: input.outcome,
  }

  emitDiagnostic(ctx, {
    event: "track.report",
    ...correlation,
    data: { status: input.status },
  })
  emitDiagnostic(ctx, {
    event: "order.stage",
    ...correlation,
    data: { stage: input.stage },
  })
}

/** Record a stage transition reconciliation made, for startup correlation. */
function emitReconcileStage(
  ctx: OrcaContext,
  run: Run,
  order: Order,
  stage: Stage,
  durationMs?: number,
): void {
  emitDiagnostic(ctx, {
    event: "order.stage",
    runID: run.id,
    orderID: order.id,
    rootSessionID: run.rootSessionID,
    ...(order.childSessionID !== undefined ? { childSessionID: order.childSessionID } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    outcome: "ok",
    data: { stage },
  })
}

/**
 * Classify a child's final report. Pure: the caller decides where to write it.
 */
export function subagentReportPatch(
  text: string,
  state?: string,
  now = Date.now(),
): SubagentReportPatch {
  const body = stripBackgroundWrapper(text ?? "")
  const effective = (backgroundResultState(text ?? "") ?? state)?.toLowerCase()

  let stage: Stage
  if (effective === "running") {
    // The child went idle but still has background work; its final report comes later.
    stage = "running"
  } else if (effective === "error" || effective === "failed" || effective === "cancelled") {
    stage = "failed"
  } else if (hasNeedsInputStatus(body)) {
    stage = "needs-input"
  } else {
    stage = "returned"
  }

  return { stage, note: tail(body), ...(stage === "running" ? {} : { returnedAt: now }) }
}

/**
 * Apply a child report to the matching order in `run`.
 *
 * Returns false when no order owns `childSessionID`. The passed run is updated
 * in place; the caller persists it (`store.update`) or, preferably, uses
 * `subagentReportPatch` with `store.setStage`.
 */
export function applySubagentReport(
  run: Run,
  childSessionID: string,
  text: string,
  state?: string,
): boolean {
  const order = run.orders.find((candidate) => candidate.childSessionID === childSessionID)
  if (!order) return false

  const patch = subagentReportPatch(text, state)
  order.stage = patch.stage
  order.note = patch.note
  // A new report describes new work; the previous verdict no longer applies.
  order.verify = undefined
  if (patch.returnedAt !== undefined) order.returnedAt = patch.returnedAt
  return true
}

/** Insert `value` as the newest entry and evict the oldest past `limit`. */
function remember<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_LIVE_REPORTS): void {
  // Re-insert so insertion order is also recency order.
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value as K | undefined
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function bufferPendingReport(childSessionID: string, text: string, state?: string): void {
  // Refresh insertion order so the newest report for a child is also the newest entry.
  pendingReports.delete(childSessionID)
  pendingReports.set(childSessionID, { text, state, at: Date.now() })

  while (pendingReports.size > MAX_PENDING_REPORTS) {
    const oldest = pendingReports.keys().next().value as string | undefined
    if (oldest === undefined) break
    pendingReports.delete(oldest)
  }
}

function bufferPendingTerminal(childSessionID: string, note?: string): void {
  remember(
    pendingTerminals,
    childSessionID,
    { ...(note !== undefined ? { note } : {}), at: Date.now() },
    MAX_PENDING_REPORTS,
  )
}

/**
 * Only one thing may be applied from the buffered evidence. A buffered report
 * wins over a buffered terminal only when it is strictly newer, preserving the
 * same-millisecond rule: work that landed at the same instant counts as newer.
 */
type FlushPlan =
  | { kind: "report"; patch: SubagentReportPatch }
  | { kind: "terminal"; note?: string; at: number }

/**
 * Decide what buffered evidence may do against `order`, the durable order as it
 * is now. Pure; the caller applies the plan under the run's write queue.
 *
 * A legacy `failed` order with no `returnedAt` cannot prove that a buffered
 * report is newer, so it fails closed: the report is dropped rather than
 * resurrecting the order. A later `execution.started` moves the order off
 * `failed`, so genuinely new generations are still allowed.
 */
function planFlush(
  order: Order,
  pending: PendingReport | undefined,
  terminal: PendingTerminal | undefined,
): FlushPlan | undefined {
  const returnedAt = order.returnedAt
  // A report may already have landed between binding and this flush.
  // Same-millisecond reports count as newer, so buffered work cannot overwrite
  // a report that was applied after it.
  const reportStale =
    pending !== undefined && returnedAt !== undefined && returnedAt >= pending.at
  const terminalStale =
    terminal !== undefined && returnedAt !== undefined && returnedAt >= terminal.at

  if (pending !== undefined && !reportStale) {
    // Fail closed for a terminal that predates the completion watermark.
    const legacyFailed = order.stage === "failed" && returnedAt === undefined
    // A report buffered after the failure means the child ran again; the older
    // terminal evidence must not overwrite that newer work.
    const reportWins = terminal === undefined || pending.at > terminal.at
    if (!legacyFailed && reportWins) {
      return { kind: "report", patch: subagentReportPatch(pending.text, pending.state) }
    }
  }

  if (terminal !== undefined && !terminalStale) {
    return {
      kind: "terminal",
      ...(terminal.note !== undefined ? { note: terminal.note } : {}),
      at: terminal.at,
    }
  }

  return undefined
}

/** Apply a flush plan with the same invariants a live write maintains. */
function applyFlushPlan(order: Order, plan: FlushPlan): void {
  if (plan.kind === "report") {
    applyStageChange(order, plan.patch.stage, {
      note: plan.patch.note,
      verify: undefined,
      ...(plan.patch.returnedAt !== undefined ? { returnedAt: plan.patch.returnedAt } : {}),
    })
    return
  }

  applyStageChange(order, "failed", {
    ...(plan.note !== undefined ? { note: plan.note } : {}),
    returnedAt: plan.at,
  })
}

/** Apply a flush plan through a store that only exposes `setStage`. */
async function applyFlushPlanToStore(
  store: LedgerStore,
  runID: string,
  orderID: string,
  plan: FlushPlan,
): Promise<void> {
  if (plan.kind === "report") {
    await store.setStage(runID, orderID, plan.patch.stage, {
      note: plan.patch.note,
      verify: undefined,
      ...(plan.patch.returnedAt !== undefined ? { returnedAt: plan.patch.returnedAt } : {}),
    })
    return
  }

  await store.setStage(runID, orderID, "failed", {
    ...(plan.note !== undefined ? { note: plan.note } : {}),
    returnedAt: plan.at,
  })
}

/**
 * Apply a report that arrived before its child session was bound to an order.
 *
 * Returns true when an order was updated, false when nothing is pending or no
 * run owns the child yet. The entry is kept on a miss so a later call can retry.
 *
 * Buffered terminal evidence is applied the same way. A later report wins over
 * an older failure, and neither may overwrite a durable report that already
 * landed while the binding was in flight. The decision is re-evaluated under
 * the run's write queue, so a terminal enqueued after the reads below cannot be
 * overwritten by an older buffered report.
 */
export async function flushPendingReports(
  childSessionID: string,
  store: LedgerStore,
): Promise<boolean> {
  if (!pendingReports.has(childSessionID) && !pendingTerminals.has(childSessionID)) return false

  const found = await store.findByChild(childSessionID)
  if (!found) return false

  // The lookup above may have raced a live write. Re-read the durable order
  // before queueing anything, like `reconcileChange`, so an already-superseded
  // buffer neither writes nor bumps the revision.
  const current = await store.get(found.run.id)
  const live = current?.orders.find((candidate) => candidate.id === found.order.id)
  const plan =
    live && live.childSessionID === childSessionID
      ? planFlush(
          live,
          pendingReports.get(childSessionID),
          pendingTerminals.get(childSessionID),
        )
      : undefined
  if (!plan) {
    pendingReports.delete(childSessionID)
    pendingTerminals.delete(childSessionID)
    return false
  }

  let applied = false
  if (typeof store.update === "function") {
    // Queue on the run so the decision is re-evaluated against the order as it
    // is when the write actually runs. A terminal enqueued after the reads
    // above is therefore seen here and the older buffered report is dropped.
    await store.update(found.run.id, (run) => {
      // A new execution clears the buffers; if it did so while this write was
      // queued, the evidence no longer describes the current generation.
      const pending = pendingReports.get(childSessionID)
      const terminal = pendingTerminals.get(childSessionID)
      if (!pending && !terminal) return

      const order = run.orders.find((candidate) => candidate.id === found.order.id)
      // The child moved to a different owner while we queued; leave it alone.
      if (!order || order.childSessionID !== childSessionID) return
      const next = planFlush(order, pending, terminal)
      if (!next) return
      applyFlushPlan(order, next)
      applied = true
    })
  } else {
    // Every durable store implements `update`; a minimal test double may not.
    // Keep the evidence applicable rather than dropping it, using the plan
    // already checked against a fresh read.
    await applyFlushPlanToStore(store, found.run.id, found.order.id, plan)
    applied = true
  }

  // Consumed or superseded evidence never lingers in memory. A rejected write
  // (`store.update` throws) leaves the entries so a later flush can retry.
  pendingReports.delete(childSessionID)
  pendingTerminals.delete(childSessionID)
  return applied
}

async function applyReport(
  ctx: OrcaContext,
  store: LedgerStore,
  runID: string,
  orderID: string,
  rootSessionID: string,
  childSessionID: string,
  text: string,
  state?: string,
): Promise<void> {
  const patch = subagentReportPatch(text, state)
  const startedAt = Date.now()
  await store.setStage(runID, orderID, patch.stage, {
    note: patch.note,
    verify: undefined,
    ...(patch.returnedAt !== undefined ? { returnedAt: patch.returnedAt } : {}),
  })
  emitAppliedReport(ctx, {
    runID,
    orderID,
    rootSessionID,
    childSessionID,
    stage: patch.stage,
    status: reportStatusFor(text, patch.stage),
    durationMs: Date.now() - startedAt,
    outcome: "ok",
  })
}

function reportSignature(patch: SubagentReportPatch): string {
  return `${patch.stage}\u0000${patch.note}`
}

/**
 * True only when the child's own idle time proves it finished again after the
 * stored report. Without that evidence, identical text in the same execution is
 * a repeated delivery, so it must not overwrite or re-notify. A busy child is
 * not proof of a new finished report, so it stays suppressed rather than
 * inventing a fresh `returned`.
 */
async function ranAgainAfter(
  ctx: OrcaContext,
  childSessionID: string,
  order: Order,
): Promise<boolean> {
  if (order.returnedAt === undefined) return false
  const get = (ctx as any)?.session?.get
  if (typeof get !== "function") return false

  try {
    const session = (await get.call(ctx.session, { sessionID: childSessionID })) as any
    if (!session) return false
    const idle = timestamp(session?.time?.idle)
    return idle !== undefined && idle > order.returnedAt
  } catch {
    return false
  }
}

async function applySynthetic(
  ctx: OrcaContext,
  store: LedgerStore,
  childSessionID: string,
  text: string,
  state: string | undefined,
  generations: Map<string, number>,
  deliveries: Map<string, LiveReportDelivery>,
): Promise<void> {
  const patch = subagentReportPatch(text, state)
  const signature = reportSignature(patch)
  const generation = generations.get(childSessionID) ?? 0
  const previous = deliveries.get(childSessionID)
  const found = await store.findByChild(childSessionID)

  if (previous && previous.generation === generation) {
    // A terminal event ended this execution. A late duplicate from it must not
    // turn a failed or stopped order back into returned.
    if (previous.terminal) return

    if (previous.signature === signature) {
      // A pre-bind delivery is already buffered for this execution; keep it there
      // instead of queueing the same report twice.
      if (!found) return

      const reflects =
        found.order.stage === patch.stage && found.order.note === patch.note
      // A progress report ("running") is never new work on its own. A final report
      // only applies again when the child's timing shows a later execution.
      if (!reflects || patch.returnedAt === undefined) return
      if (!(await ranAgainAfter(ctx, childSessionID, found.order))) return
    }
  }

  if (!found) {
    bufferPendingReport(childSessionID, text, state)
    // Unmatched: the child is not bound to an order yet. Report the
    // classification without a run/order correlation or any body text.
    emitDiagnostic(ctx, {
      event: "track.report",
      childSessionID,
      outcome: "skipped",
      data: { status: reportStatusFor(text, patch.stage) },
    })
    remember(deliveries, childSessionID, { signature, generation })
    return
  }

  // Record delivery evidence only after the write lands. If setStage throws,
  // the order is still in its old stage, so the next duplicate must be allowed
  // to retry rather than be suppressed for a report that was never persisted.
  await applyReport(
    ctx,
    store,
    found.run.id,
    found.order.id,
    found.run.rootSessionID,
    childSessionID,
    text,
    state,
  )
  remember(deliveries, childSessionID, { signature, generation })
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : undefined
  }
  if (typeof value === "string") {
    const time = Date.parse(value)
    return Number.isNaN(time) ? undefined : time
  }
  return undefined
}

/** True when the session is in an execution that started after its last idle point. */
function isBusy(session: any): boolean {
  const busy = timestamp(session?.time?.busy)
  if (busy === undefined) return false
  const idle = timestamp(session?.time?.idle)
  return idle === undefined || busy > idle
}

function messageText(message: any): string {
  const content = Array.isArray(message?.content)
    ? message.content
    : Array.isArray(message?.parts)
      ? message.parts
      : undefined
  if (content) {
    return content
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text as string)
      .join("\n")
  }
  return typeof message?.text === "string" ? message.text : ""
}

/** Body of the last assistant message, or undefined when the session has none. */
function lastAssistantText(messages: readonly any[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== "assistant" && message?.role !== "assistant") continue
    return messageText(message)
  }
  return undefined
}

/**
 * True when the stored order already reflects this exact report. Reconciliation
 * runs on every startup; without this check the same last assistant message is
 * reapplied each time, bumping the revision and notifying again. A newer idle
 * timestamp means the child ran again after the stored report, so that is new
 * work even when the text happens to match.
 */
function reportAlreadyApplied(
  order: Order,
  patch: SubagentReportPatch,
  session: any,
): boolean {
  if (order.stage !== patch.stage || order.note !== patch.note) return false
  const idle = timestamp(session?.time?.idle)
  if (idle === undefined || order.returnedAt === undefined) return true
  return idle <= order.returnedAt
}

/** True when the durable order still matches the snapshot the decision used. */
function unchangedSinceSnapshot(order: Order, snapshot: Order): boolean {
  return (
    order.stage === snapshot.stage &&
    order.note === snapshot.note &&
    order.returnedAt === snapshot.returnedAt &&
    order.childSessionID === snapshot.childSessionID
  )
}

interface ReconcileChange {
  stage: Stage
  patch?: Partial<Order>
}

/**
 * Stages that end an execution and must therefore carry a completion time.
 * `returnedAt` is also the watermark `flushPendingReports` uses to order
 * buffered evidence, so a terminal without one lets an older buffered report
 * look newer and resurrect the order.
 */
function isCompletionStage(stage: Stage): boolean {
  return stage === "returned" || stage === "needs-input" || stage === "failed"
}

/**
 * Apply a stage with the same invariants `setStage` maintains, plus a
 * completion time for every terminal stage. This is the shared application
 * path for reconciliation and the buffered flush; live writes pass the
 * timestamp to `store.setStage` explicitly.
 */
function applyStageChange(order: Order, stage: Stage, patch?: Partial<Order>): void {
  if (patch) Object.assign(order, patch)
  order.stage = stage
  if (stage !== "verified") order.verify = undefined

  const now = Date.now()
  if (stage === "running" && order.startedAt === undefined) order.startedAt = now
  if (isCompletionStage(stage)) {
    if (stage === "failed") {
      // A failure describes the current terminal event; an earlier `returnedAt`
      // belongs to older work, so refresh it unless the caller passed the exact
      // event time (the buffered-terminal path does).
      if (patch?.returnedAt === undefined) order.returnedAt = now
    } else if (order.returnedAt === undefined) {
      order.returnedAt = now
    }
  }
}

/** Apply a reconciliation change, including a completion time for failures. */
function applyReconcileChange(order: Order, change: ReconcileChange): void {
  applyStageChange(order, change.stage, change.patch)
}

/**
 * Compare and apply a reconciliation change under the ledger's per-run
 * serialization. `session.get`/`session.context` can take a while; a live
 * report may land meanwhile. Re-read the order and abandon the stale snapshot
 * rather than overwriting the newer report. `decide` runs twice: once against
 * a cheap read to avoid needless writes, and again inside `update`, which
 * queues on the run and therefore serializes with live writes.
 *
 * `signal` is checked across every await, including inside the queued update.
 * A teardown or reload therefore never writes reconciliation state after it
 * has abandoned this generation.
 */
async function reconcileChange(
  store: LedgerStore,
  runID: string,
  snapshot: Order,
  decide: (order: Order) => ReconcileChange | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false

  const current = await store.get(runID)
  if (signal?.aborted) return false
  const live = current?.orders.find((candidate) => candidate.id === snapshot.id)
  if (!live || !unchangedSinceSnapshot(live, snapshot)) return false
  if (!decide(live)) return false
  if (signal?.aborted) return false

  let applied = false
  await store.update(runID, (next) => {
    // The update may have queued behind a live write while teardown happened.
    // Do not mutate the ledger on behalf of a generation that is already gone.
    if (signal?.aborted) return
    const target = next.orders.find((candidate) => candidate.id === snapshot.id)
    if (!target || !unchangedSinceSnapshot(target, snapshot)) return
    const change = decide(target)
    if (!change) return
    applyReconcileChange(target, change)
    applied = true
  })
  return applied
}

/**
 * Cheap proof that a succeeded child's stored report is still current.
 *
 * `session.context` can be expensive, and every startup examines every
 * returned order. When the child has not gone idle again since the stored
 * completion, no unrecorded report can exist, so the context read can be
 * skipped without losing newer work. A missing idle timestamp proves nothing,
 * and a later idle must still read the context and apply the newer report.
 */
function reportUnchangedWithoutContext(order: Order, session: any): boolean {
  if (order.stage !== "returned" || order.note === undefined) return false
  const idle = timestamp(session?.time?.idle)
  if (idle === undefined || order.returnedAt === undefined) return false
  return idle <= order.returnedAt
}

/**
 * True when a verify verdict recorded after the report returned is still
 * current: the child has not gone idle again since, so no newer report can
 * exist. Reapplying the last assistant message would clear `order.verify` (a
 * non-verified stage drops it) and re-announce an already reviewed order after
 * a restart, losing its verdict.
 */
function hasCurrentVerdict(order: Order, session: any): boolean {
  const verdictAt = order.verify?.at
  if (verdictAt === undefined) return false
  if (order.returnedAt === undefined) return false
  if (verdictAt < order.returnedAt) return false
  const idle = timestamp(session?.time?.idle)
  return idle === undefined || idle <= order.returnedAt
}

export interface ReconcileOptions {
  /** Aborts startup reconciliation when its plugin generation is torn down. */
  signal?: AbortSignal
}

interface ReconcileFlight {
  readonly controller: AbortController
  promise: Promise<number>
  waiters: number
}

/**
 * One startup reconciliation per shared plugin context. A reload can call
 * `trackSessions` again before the previous generation's cleanup has finished;
 * sharing the flight keeps both callers from scanning and writing the same
 * ledger twice. The flight aborts only when its last waiter aborts, so tearing
 * down an older generation does not cancel a newer one that joined it.
 */
const reconcileFlights = new WeakMap<OrcaContext, ReconcileFlight>()

function joinReconcileFlight(flight: ReconcileFlight, signal?: AbortSignal): () => void {
  flight.waiters += 1
  let released = false

  const release = (): void => {
    if (released) return
    released = true
    signal?.removeEventListener("abort", onAbort)
    flight.waiters -= 1
    if (flight.waiters <= 0) flight.controller.abort()
  }
  const onAbort = (): void => release()

  if (signal !== undefined) {
    if (signal.aborted) release()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  return release
}

/**
 * Recover state after a restart: reports emitted while the plugin was stopped
 * cannot be replayed through the event subscription, so inspect every open run.
 *
 * Returns the number of open orders with a bound child that were examined.
 */
async function reconcileOnce(
  ctx: OrcaContext,
  store: LedgerStore,
  signal: AbortSignal,
): Promise<number> {
  const startedAt = Date.now()
  emitDiagnostic(ctx, { event: "ledger.reconcile.start", outcome: "ok" })

  let reconciled = 0
  const finish = (): number => {
    emitDiagnostic(ctx, {
      event: "ledger.reconcile.ok",
      durationMs: Date.now() - startedAt,
      outcome: signal.aborted ? "skipped" : "ok",
      data: { runs: reconciled },
    })
    return reconciled
  }

  let runs: Run[]
  try {
    runs = await store.listOpen()
  } catch (error) {
    // A teardown can race a failed scan; the generation is gone, so do not
    // report its failure as an operational error.
    if (signal.aborted) return finish()
    emitDiagnostic(ctx, {
      event: "ledger.reconcile.error",
      durationMs: Date.now() - startedAt,
      outcome: "error",
      errorKind: "storage",
      errorCode: "reconcile_scan_failed",
      data: { phase: "scan" },
    })
    throw error
  }
  if (signal.aborted) return finish()

  outer: for (const run of runs) {
    for (const order of run.orders) {
      if (signal.aborted) break outer

      const childSessionID = order.childSessionID
      if (!childSessionID) {
        // A crash after the run was persisted but before the child was bound leaves a
        // queued order with no way to recover the native child. Fail closed, not silent.
        if (order.stage === "queued") {
          reconciled += 1
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            () => ({
              stage: "needs-input",
              patch: { note: "dispatch interrupted; retry" },
            }),
            signal,
          )
          if (applied) emitReconcileStage(ctx, run, order, "needs-input")
          if (signal.aborted) break outer
        }
        continue
      }
      if (order.stage !== "running" && order.stage !== "returned") continue

      reconciled += 1
      const orderStartedAt = Date.now()

      try {
        const session = (await ctx.session.get({ sessionID: childSessionID })) as any
        if (signal.aborted) break outer
        if (!session) {
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            () => ({
              stage: "failed",
              patch: { note: "child session missing" },
            }),
            signal,
          )
          if (applied) {
            emitReconcileStage(ctx, run, order, "failed", Date.now() - orderStartedAt)
          }
          if (signal.aborted) break outer
          continue
        }

        // Recover usage missed while the plugin was stopped. The write is a no-op
        // when the stored totals already match, so reconciliation stays quiet.
        await persistSessionUsage(
          store,
          run.id,
          order.id,
          childSessionID,
          session,
          signal,
        )
        if (signal.aborted) break outer

        // `outcome` describes the last completed execution; a recovered execution can be
        // busy while the stored outcome is still "interrupted". Busy wins.
        if (isBusy(session)) {
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            (live) =>
              live.stage === "running"
                ? undefined
                : { stage: "running", patch: { note: "resumed" } },
            signal,
          )
          if (applied) {
            emitReconcileStage(ctx, run, order, "running", Date.now() - orderStartedAt)
          }
          if (signal.aborted) break outer
          continue
        }

        if (session.outcome === "failed") {
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            () => ({
              stage: "failed",
              patch: { note: "child session failed" },
            }),
            signal,
          )
          if (applied) {
            emitReconcileStage(ctx, run, order, "failed", Date.now() - orderStartedAt)
          }
          if (signal.aborted) break outer
          continue
        }

        if (session.outcome === "interrupted") {
          // The stored outcome cannot tell a user stop from a shutdown. Event handling
          // fails live user stops; here, surface a resumable state instead.
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            () => ({
              stage: "needs-input",
              patch: { note: "child interrupted; resume or retry" },
            }),
            signal,
          )
          if (applied) {
            emitReconcileStage(ctx, run, order, "needs-input", Date.now() - orderStartedAt)
          }
          if (signal.aborted) break outer
          continue
        }

        if (session.outcome === "succeeded") {
          // The stored report is already current when the child has not gone idle
          // since it landed; avoid the expensive context read in that case.
          if (reportUnchangedWithoutContext(order, session)) continue

          const context = (await ctx.session.context({
            sessionID: childSessionID,
          })) as readonly any[]
          if (signal.aborted) break outer
          const text = lastAssistantText(context)
          // An empty last message is not a report; do not turn it into returned.
          if (text === undefined || text.trim().length === 0) continue

          const patch = subagentReportPatch(text)
          const applied = await reconcileChange(
            store,
            run.id,
            order,
            (live) => {
              if (reportAlreadyApplied(live, patch, session)) return undefined
              if (hasCurrentVerdict(live, session)) return undefined
              return {
                stage: patch.stage,
                patch: {
                  note: patch.note,
                  verify: undefined,
                  ...(patch.returnedAt !== undefined ? { returnedAt: patch.returnedAt } : {}),
                },
              }
            },
            signal,
          )
          if (applied) {
            emitAppliedReport(ctx, {
              runID: run.id,
              orderID: order.id,
              rootSessionID: run.rootSessionID,
              childSessionID,
              stage: patch.stage,
              status: reportStatusFor(text, patch.stage),
              durationMs: Date.now() - orderStartedAt,
              outcome: "ok",
            })
          }
          if (signal.aborted) break outer
        }
      } catch (error) {
        if (signal.aborted) break outer
        emitDiagnostic(ctx, {
          event: "track.error",
          runID: run.id,
          orderID: order.id,
          rootSessionID: run.rootSessionID,
          childSessionID,
          durationMs: Date.now() - orderStartedAt,
          outcome: "error",
          errorKind: "unknown",
          errorCode: "reconcile_order_failed",
          data: { phase: "parse" },
        })
        console.error("[orca] failed to reconcile order", run.id, order.id, error)
      }
    }
  }

  return finish()
}

/**
 * Startup reconciliation, single-flight for one shared plugin context.
 *
 * The optional signal aborts this generation's work. When another caller joins
 * an existing flight, aborting one caller does not cancel work the others are
 * still waiting on; the flight aborts once its last waiter leaves. A new call
 * after an abort starts a fresh flight so a reload still reconciles.
 */
export async function reconcileRuns(
  ctx: OrcaContext,
  store: LedgerStore,
  options: ReconcileOptions = {},
): Promise<number> {
  const signal = options.signal
  if (signal?.aborted) return 0

  const existing = reconcileFlights.get(ctx)
  if (existing !== undefined && !existing.controller.signal.aborted) {
    const release = joinReconcileFlight(existing, signal)
    try {
      return await existing.promise
    } finally {
      release()
    }
  }

  // An aborted flight may still be unwinding. This generation owns a fresh one;
  // the old `finally` sees a different flight and leaves this entry in place.
  const controller = new AbortController()
  const flight: ReconcileFlight = {
    controller,
    promise: Promise.resolve(0),
    waiters: 0,
  }
  const release = joinReconcileFlight(flight, signal)
  if (controller.signal.aborted) return 0

  flight.promise = reconcileOnce(ctx, store, controller.signal).finally(() => {
    if (reconcileFlights.get(ctx) === flight) reconcileFlights.delete(ctx)
  })
  reconcileFlights.set(ctx, flight)

  try {
    return await flight.promise
  } finally {
    release()
  }
}

/** The event types this tracker listens to, in one place for tests and docs. */
export const TRACKED_EVENT_TYPES = [
  "session.inbox.enqueued",
  "session.synthetic",
  "session.execution.started",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.usage.updated",
  "session.model.selected",
  "session.idle",
] as const

/**
 * Subscribe to native session events and keep orders in sync.
 *
 * Returns an unsubscribe function that aborts the subscription. Never polls.
 */
export async function trackSessions(
  ctx: OrcaContext,
  store: LedgerStore,
): Promise<() => void> {
  const controller = new AbortController()
  // Per-tracker live evidence: generation advances on every new execution, and
  // the last delivery lets a second channel be ignored without ignoring a later
  // execution that happens to produce the same text.
  const reportGenerations = new Map<string, number>()
  const liveDeliveries = new Map<string, LiveReportDelivery>()

  void reconcileRuns(ctx, store, { signal: controller.signal }).catch((error) => {
    console.error("[orca] startup reconciliation failed", error)
  })

  const handle = async (event: any): Promise<void> => {
    const type = event?.type as string | undefined
    const data = event?.data ?? {}

    if (type === "session.inbox.enqueued") {
      const item = data?.item
      if (item?.type !== "synthetic") return
      const metadata = item?.payload?.metadata ?? {}
      if (metadata?.source !== "subagent") return
      const childSessionID = metadata?.childID as string | undefined
      if (!childSessionID) return
      await applySynthetic(
        ctx,
        store,
        childSessionID,
        typeof item?.payload?.text === "string" ? item.payload.text : "",
        typeof metadata?.state === "string" ? metadata.state : undefined,
        reportGenerations,
        liveDeliveries,
      )
      return
    }

    if (type === "session.synthetic") {
      const metadata = data?.metadata ?? {}
      if (metadata?.source !== "subagent") return

      const childSessionID = metadata?.childID as string | undefined
      if (!childSessionID) return

      await applySynthetic(
        ctx,
        store,
        childSessionID,
        typeof data?.text === "string" ? data.text : "",
        typeof metadata?.state === "string" ? metadata.state : undefined,
        reportGenerations,
        liveDeliveries,
      )
      return
    }

    if (type === "session.usage.updated") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return
      // The host reports an absolute per-session total and cost, so a duplicate
      // event is idempotent and must replace stored values rather than add to
      // them. Unknown tokens and an absent cost stay unknown.
      const incoming = usageFromSession({
        tokens: data?.tokens,
        cost: data?.cost,
      })
      if (incoming.tokens === undefined && incoming.cost === undefined) return

      const found = await store.findByChild(childSessionID)
      if (!found) return
      // Cheap early return: probe the same merge on a copy so a duplicate or
      // stale event does not take the run's write queue.
      if (!mergeSessionUsage({ ...found.order }, incoming)) return

      await store.update(found.run.id, (run) => {
        const order = run.orders.find(
          (candidate) =>
            candidate.id === found.order.id &&
            candidate.childSessionID === childSessionID,
        )
        if (!order) return
        mergeSessionUsage(order, incoming)
      })
      return
    }

    if (type === "session.model.selected") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return
      const model = formatModelRef(data?.model)
      if (model === undefined) return

      const found = await store.findByChild(childSessionID)
      if (!found || found.order.sessionModel === model) return

      await store.update(found.run.id, (run) => {
        const order = run.orders.find(
          (candidate) =>
            candidate.id === found.order.id &&
            candidate.childSessionID === childSessionID,
        )
        if (!order) return
        order.sessionModel = model
      })
      return
    }

    if (type === "session.execution.started") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return

      // A new execution makes even identical text new work.
      remember(
        reportGenerations,
        childSessionID,
        (reportGenerations.get(childSessionID) ?? 0) + 1,
      )
      liveDeliveries.delete(childSessionID)
      // Buffered evidence from the previous execution must not reach this one.
      pendingReports.delete(childSessionID)
      pendingTerminals.delete(childSessionID)

      const found = await store.findByChild(childSessionID)
      if (!found) return
      if (!RESUMABLE_STAGES.has(found.order.stage)) return

      await store.setStage(found.run.id, found.order.id, "running", {
        note: "resumed",
        returnedAt: undefined,
        verify: undefined,
      })
      emitDiagnostic(ctx, {
        event: "order.stage",
        runID: found.run.id,
        orderID: found.order.id,
        rootSessionID: found.run.rootSessionID,
        childSessionID,
        outcome: "ok",
        data: { stage: "running" },
      })
      return
    }

    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return

      // A server shutdown is not a child failure; the next startup reconciles it.
      if (type === "session.execution.interrupted" && data?.reason === "shutdown") return

      const found = await store.findByChild(childSessionID)

      const reason =
        type === "session.execution.failed"
          ? typeof data?.error?.message === "string"
            ? data.error.message
            : undefined
          : typeof data?.reason === "string"
            ? data.reason
            : undefined
      const note = reason !== undefined ? tail(stripBackgroundWrapper(reason)) : undefined

      if (found) {
        await store.setStage(found.run.id, found.order.id, "failed", {
          ...(note !== undefined ? { note } : {}),
          // A terminal must always carry its completion time, even when the
          // failure has no message. Without it the `returnedAt` watermark sees
          // no terminal and an older buffered report can resurrect the order.
          returnedAt: Date.now(),
        })
        emitDiagnostic(ctx, {
          event: "order.stage",
          runID: found.run.id,
          orderID: found.order.id,
          rootSessionID: found.run.rootSessionID,
          childSessionID,
          outcome: "ok",
          data: { stage: "failed" },
        })
      } else {
        // The child reported terminal failure before the ledger bound its id.
        // Keep the evidence so the binding flush can apply it, rather than
        // leaving the order running until a restart.
        bufferPendingTerminal(childSessionID, note)
        // Close the race where the binding landed between the miss above and
        // this buffer: retry immediately. A later binding is still handled by
        // the dispatch flush, which now sees the buffered evidence.
        try {
          await flushPendingReports(childSessionID, store)
        } catch (error) {
          console.warn("[orca] failed to flush buffered terminal evidence", error)
        }
      }

      // Terminal evidence outlives the failure: a duplicate completion from the
      // same execution must not resurrect returned. A new execution advances the
      // generation in `execution.started` and clears this record.
      const previous = liveDeliveries.get(childSessionID)
      remember(liveDeliveries, childSessionID, {
        signature: previous?.signature ?? "",
        generation: reportGenerations.get(childSessionID) ?? previous?.generation ?? 0,
        terminal: true,
      })
      return
    }

    // session.idle is a refresh signal at most; never create a revision for it.
  }

  const consume = async (): Promise<void> => {
    try {
      const events = ctx.event.subscribe({
        types: [...TRACKED_EVENT_TYPES] as any,
        signal: controller.signal,
      } as any)

      for await (const event of events as AsyncIterable<any>) {
        if (controller.signal.aborted) break
        try {
          await handle(event)
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "track.error",
            outcome: "error",
            errorKind: "unknown",
            errorCode: "event_apply_failed",
            data: { phase: "flush" },
          })
          console.error("[orca] failed to apply session event", error)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        emitDiagnostic(ctx, {
          event: "track.error",
          outcome: "error",
          errorKind: "unavailable",
          errorCode: "subscription_ended",
          data: { phase: "resolve" },
        })
        console.error("[orca] session event subscription ended", error)
      }
    }
  }

  void consume()

  return () => controller.abort()
}
