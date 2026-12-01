/**
 * Correlate native subagent sessions back to ledger orders.
 *
 * OpenCode emits a `session.synthetic` event on the *parent* session when a
 * background child finishes. Its metadata carries the child session ID, so no
 * polling or tool-result correlation is needed. Execution failures arrive on
 * the child session itself, so those are resolved through `session.get` and
 * the child's `parentID`.
 */

import type { ForemanContext } from "./context.ts"
import type { Run, Stage } from "./types.ts"
import type { LedgerStore } from "./types.ts"

const MAX_NOTE = 500
const MAX_PENDING_REPORTS = 100

const NEEDS_INPUT_PREFIXES = ["status: needs-decision", "status: blocked", "status: needs-info"]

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
 * Reports can arrive before dispatch has bound `childSessionID` to an order.
 * Keep the latest report per child until the binding lands.
 */
const pendingReports = new Map<string, PendingReport>()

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

function startsWithStatus(text: string): boolean {
  const normalized = text.trim().toLowerCase()
  return NEEDS_INPUT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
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
  } else if (startsWithStatus(body)) {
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

/**
 * Apply a report that arrived before its child session was bound to an order.
 *
 * Returns true when an order was updated, false when nothing is pending or no
 * run owns the child yet. The entry is kept on a miss so a later call can retry.
 */
export async function flushPendingReports(
  childSessionID: string,
  store: LedgerStore,
): Promise<boolean> {
  const pending = pendingReports.get(childSessionID)
  if (!pending) return false

  const found = await store.findByChild(childSessionID)
  if (!found) return false

  // A newer report may already have landed between binding and this flush.
  if (found.order.returnedAt !== undefined && found.order.returnedAt > pending.at) {
    pendingReports.delete(childSessionID)
    return false
  }

  const patch = subagentReportPatch(pending.text, pending.state)
  await store.setStage(found.run.id, found.order.id, patch.stage, {
    note: patch.note,
    verify: undefined,
    ...(patch.returnedAt !== undefined ? { returnedAt: patch.returnedAt } : {}),
  })
  pendingReports.delete(childSessionID)
  return true
}

async function applyReport(
  store: LedgerStore,
  runID: string,
  orderID: string,
  text: string,
  state?: string,
): Promise<void> {
  const patch = subagentReportPatch(text, state)
  await store.setStage(runID, orderID, patch.stage, {
    note: patch.note,
    verify: undefined,
    ...(patch.returnedAt !== undefined ? { returnedAt: patch.returnedAt } : {}),
  })
}

async function applySynthetic(
  store: LedgerStore,
  childSessionID: string,
  text: string,
  state?: string,
): Promise<void> {
  const found = await store.findByChild(childSessionID)
  if (!found) {
    bufferPendingReport(childSessionID, text, state)
    return
  }
  await applyReport(store, found.run.id, found.order.id, text, state)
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
 * Recover state after a restart: reports emitted while the plugin was stopped
 * cannot be replayed through the event subscription, so inspect every open run.
 *
 * Returns the number of open orders with a bound child that were examined.
 */
export async function reconcileRuns(
  ctx: ForemanContext,
  store: LedgerStore,
): Promise<number> {
  const runs = await store.listOpen()
  let reconciled = 0

  for (const run of runs) {
    for (const order of run.orders) {
      const childSessionID = order.childSessionID
      if (!childSessionID) {
        // A crash after the run was persisted but before the child was bound leaves a
        // queued order with no way to recover the native child. Fail closed, not silent.
        if (order.stage === "queued") {
          reconciled += 1
          await store.setStage(run.id, order.id, "needs-input", {
            note: "dispatch interrupted; retry",
          })
        }
        continue
      }
      if (order.stage !== "running" && order.stage !== "returned") continue

      reconciled += 1

      try {
        const session = (await ctx.session.get({ sessionID: childSessionID })) as any
        if (!session) {
          await store.setStage(run.id, order.id, "failed", { note: "child session missing" })
          continue
        }

        // `outcome` describes the last completed execution; a recovered execution can be
        // busy while the stored outcome is still "interrupted". Busy wins.
        if (isBusy(session)) {
          if (order.stage !== "running") {
            await store.setStage(run.id, order.id, "running", { note: "resumed" })
          }
          continue
        }

        if (session.outcome === "failed") {
          await store.setStage(run.id, order.id, "failed", { note: "child session failed" })
          continue
        }

        if (session.outcome === "interrupted") {
          // The stored outcome cannot tell a user stop from a shutdown. Event handling
          // fails live user stops; here, surface a resumable state instead.
          await store.setStage(run.id, order.id, "needs-input", {
            note: "child interrupted; resume or retry",
          })
          continue
        }

        if (session.outcome === "succeeded") {
          const context = (await ctx.session.context({
            sessionID: childSessionID,
          })) as readonly any[]
          const text = lastAssistantText(context)
          if (text === undefined) continue
          await applyReport(store, run.id, order.id, text)
        }
      } catch (error) {
        console.error("[foreman] failed to reconcile order", run.id, order.id, error)
      }
    }
  }

  return reconciled
}

/** The event types this tracker listens to, in one place for tests and docs. */
export const TRACKED_EVENT_TYPES = [
  "session.inbox.enqueued",
  "session.synthetic",
  "session.execution.started",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
] as const

/**
 * Subscribe to native session events and keep orders in sync.
 *
 * Returns an unsubscribe function that aborts the subscription. Never polls.
 */
export async function trackSessions(
  ctx: ForemanContext,
  store: LedgerStore,
): Promise<() => void> {
  const controller = new AbortController()

  void reconcileRuns(ctx, store).catch((error) => {
    console.error("[foreman] startup reconciliation failed", error)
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
        store,
        childSessionID,
        typeof item?.payload?.text === "string" ? item.payload.text : "",
        typeof metadata?.state === "string" ? metadata.state : undefined,
      )
      return
    }

    if (type === "session.synthetic") {
      const metadata = data?.metadata ?? {}
      if (metadata?.source !== "subagent") return

      const childSessionID = metadata?.childID as string | undefined
      if (!childSessionID) return

      await applySynthetic(
        store,
        childSessionID,
        typeof data?.text === "string" ? data.text : "",
        typeof metadata?.state === "string" ? metadata.state : undefined,
      )
      return
    }

    if (type === "session.execution.started") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return

      const found = await store.findByChild(childSessionID)
      if (!found) return
      if (!RESUMABLE_STAGES.has(found.order.stage)) return

      await store.setStage(found.run.id, found.order.id, "running", {
        note: "resumed",
        returnedAt: undefined,
        verify: undefined,
      })
      return
    }

    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return

      // A server shutdown is not a child failure; the next startup reconciles it.
      if (type === "session.execution.interrupted" && data?.reason === "shutdown") return

      const found = await store.findByChild(childSessionID)
      if (!found) return

      const reason =
        type === "session.execution.failed"
          ? typeof data?.error?.message === "string"
            ? data.error.message
            : undefined
          : typeof data?.reason === "string"
            ? data.reason
            : undefined
      const note = reason !== undefined ? tail(stripBackgroundWrapper(reason)) : undefined

      await store.setStage(
        found.run.id,
        found.order.id,
        "failed",
        note !== undefined ? { note, returnedAt: Date.now() } : undefined,
      )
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
          console.error("[foreman] failed to apply session event", error)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error("[foreman] session event subscription ended", error)
      }
    }
  }

  void consume()

  return () => controller.abort()
}
