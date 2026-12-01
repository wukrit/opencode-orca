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

const NEEDS_INPUT_PREFIXES = ["status: needs-decision", "status: blocked", "status: needs-info"]

export interface SubagentReportPatch {
  stage: Stage
  note: string
  returnedAt?: number
}

/** Remove a leading `<background-result …>` wrapper and its closing tag. */
export function stripBackgroundWrapper(text: string): string {
  let result = text.trim()
  result = result.replace(/^<background-result\b[^>]*>\s*/i, "")
  result = result.replace(/\s*<\/background-result>\s*$/i, "")
  return result.trim()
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

  let stage: Stage
  if (state === "running") {
    // The child went idle but still has background work; its final report comes later.
    stage = "running"
  } else if (state === "error" || state === "cancelled") {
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
  if (patch.returnedAt !== undefined) order.returnedAt = patch.returnedAt
  return true
}

/** The event types this tracker listens to, in one place for tests and docs. */
export const TRACKED_EVENT_TYPES = [
  "session.synthetic",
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

  const handle = async (event: any): Promise<void> => {
    const type = event?.type as string | undefined
    const data = event?.data ?? {}

    if (type === "session.synthetic") {
      const metadata = data?.metadata ?? {}
      if (metadata?.source !== "subagent") return

      const parentSessionID = data?.sessionID as string | undefined
      const childSessionID = metadata?.childID as string | undefined
      if (!parentSessionID || !childSessionID) return

      const run = await store.active(parentSessionID)
      if (!run) return

      const order = run.orders.find((candidate) => candidate.childSessionID === childSessionID)
      if (!order) return

      const patch = subagentReportPatch(
        typeof data?.text === "string" ? data.text : "",
        typeof metadata?.state === "string" ? metadata.state : undefined,
      )
      await store.setStage(run.id, order.id, patch.stage, {
        note: patch.note,
        ...(patch.returnedAt !== undefined ? { returnedAt: patch.returnedAt } : {}),
      })
      return
    }

    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      const childSessionID = data?.sessionID as string | undefined
      if (!childSessionID) return

      const session = await ctx.session.get({ sessionID: childSessionID })
      const parentSessionID = session?.parentID
      if (!parentSessionID) return

      const run = await store.active(parentSessionID)
      if (!run) return

      const order = run.orders.find((candidate) => candidate.childSessionID === childSessionID)
      if (!order) return

      const reason =
        type === "session.execution.failed"
          ? typeof data?.error?.message === "string"
            ? data.error.message
            : undefined
          : typeof data?.reason === "string"
            ? data.reason
            : undefined
      const note =
        reason !== undefined
          ? tail(stripBackgroundWrapper(reason))
          : undefined

      await store.setStage(
        run.id,
        order.id,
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
