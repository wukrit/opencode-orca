import type { OrcaContext } from "../context.ts"
import { emitDiagnostic } from "../diagnostics.ts"
import type { LedgerStore, Order, Run } from "../types.ts"
import {
  sendAnswer,
  sendDecision,
  sendFinal,
  sendNotice,
  deliver,
  fanoutAnnouncedKey,
  fanoutCollectedKey,
  nudgeMessage,
  returnedReportsMessage,
} from "./delivery.ts"
import type { ReturnedOrderSummary } from "./delivery.ts"
import type { MissionStore } from "./store-mutations.ts"
import type { MissionRecord } from "./types.ts"
import { COORDINATOR_AGENT_ID } from "./types.ts"
import { isRecord, withAbort } from "./util.ts"

/**
 * The ledger surface mission recovery needs: a bounded read of the
 * coordinator's runs, plus the best-effort marker write that records an
 * announced fan-out report. `markNotified` is optional so callers (and tests)
 * that only expose `list` still work.
 */
export type MissionLedger = Pick<LedgerStore, "list"> &
  Partial<Pick<LedgerStore, "markNotified">>

export function isSessionGone(error: unknown): boolean {
  if (error === undefined || error === null) return false
  if (typeof error !== "object") return false
  const record = error as Record<string, unknown>
  // Match a specific not-found shape, never arbitrary message text: a generic
  // "404" or "not found" in a provider error must not fail a live mission.
  const name = String(record.name ?? record._tag ?? "").toLowerCase()
  if (
    name === "sessionnotfound" ||
    name === "sessionnotfounderror" ||
    name === "session_not_found" ||
    name === "session-not-found" ||
    name === "notfound" ||
    name === "notfounderror"
  ) {
    return true
  }
  const code = record.code ?? record.status ?? record.statusCode
  if (code === 404 || code === "404") return true
  if (typeof code === "string" && code.toLowerCase() === "not_found") return true
  return false
}

export function isCoordinatorAgentNotFound(error: unknown): boolean {
  if (!isRecord(error)) return false
  const tag = String(error._tag ?? error.name ?? "").toLowerCase()
  const agentNotFound =
    tag === "agentnotfounderror" ||
    tag === "session.agentnotfounderror" ||
    tag.endsWith(".agentnotfounderror")
  if (!agentNotFound) return false
  if (typeof error.agentID === "string") return error.agentID === COORDINATOR_AGENT_ID
  // Older serialized forms carry only the message. Match the coordinator id
  // inside it rather than treating any agent-not-found as our own.
  return typeof error.message === "string" && error.message.includes(COORDINATOR_AGENT_ID)
}

/**
 * True only when this process still registers the coordinator. A second
 * OpenCode process sharing the database but not this plugin can fail the live
 * coordinator session with `AgentNotFoundError`; that says nothing about the
 * mission. A failed or malformed agent listing is not evidence of foreignness.
 */
export async function isForeignCoordinatorAgentNotFound(
  ctx: OrcaContext,
  error: unknown,
): Promise<boolean> {
  if (!isCoordinatorAgentNotFound(error)) return false
  try {
    const result = await ctx.agent.list()
    const agents = (result as { data?: unknown } | undefined)?.data
    if (!Array.isArray(agents)) return false
    return agents.some(
      (agent) => isRecord(agent) && agent.id === COORDINATOR_AGENT_ID,
    )
  } catch {
    return false
  }
}

export function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** A session with a known idle/busy watermark and no newer busy start is idle. */
export function isCoordinatorIdle(info: any): boolean {
  const time = info?.time
  if (!isRecord(time)) return false
  const idle = timestamp(time.idle)
  const busy = timestamp(time.busy)
  if (idle === undefined) return false
  if (busy === undefined) return true
  return idle >= busy
}

export async function failMission(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  reason: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return
  const failed = await store.markCoordinatorFailed(missionIDValue, reason)
  if (failed?.notify) await sendNotice(ctx, store, missionIDValue, "failed", signal)
}

/** Stages that mean work is still owed to the mission. */
export const OPEN_ORDER_STAGES: ReadonlySet<string> = new Set(["queued", "running", "verifying"])

/** Bounds for the startup scan of returned reports. */
export const MAX_RETURNED_RUNS_SCANNED = 50
export const MAX_RETURNED_ORDERS_SCANNED = 200
export const MAX_RETURNED_ORDERS_LISTED = 8

export interface ReturnedOrderScan {
  orders: ReturnedOrderSummary[]
  /** True when at least one matching order was not scanned or not listed. */
  truncated: boolean
}

/**
 * A returned order is unhandled until something proves it was dealt with after
 * it returned: a persisted verify, or (for a fan-out, which is never verified)
 * either a collect marker or an announcement the coordinator has already
 * received, both matching the current return time. Pure and bounded.
 */
export function isReturnedUnhandled(run: Run, order: Order): boolean {
  if (order.stage !== "returned") return false
  if (run.fanout === true) {
    const notified = run.notified
    if (notified?.[fanoutCollectedKey(order.id, order.returnedAt)] === true) return false
    if (notified?.[fanoutAnnouncedKey(order.id, order.returnedAt)] === true) return false
    return true
  }
  const verifiedAt = order.verify?.at
  const returnedAt = order.returnedAt ?? 0
  return verifiedAt === undefined || verifiedAt < returnedAt
}

/**
 * Bounded, read-only projection of returned-but-unhandled orders for one
 * coordinator. A capped scan still reports that the list is truncated; it
 * never pretends the ledger was fully read.
 */
export function scanReturnedOrders(
  runs: readonly Run[],
  rootSessionID: string,
): ReturnedOrderScan {
  const orders: ReturnedOrderSummary[] = []
  let truncated = runs.length > MAX_RETURNED_RUNS_SCANNED
  let scanned = 0
  outer: for (const run of runs.slice(0, MAX_RETURNED_RUNS_SCANNED)) {
    if (run.rootSessionID !== rootSessionID) continue
    if (run.orders.length === 0) continue
    for (const order of run.orders) {
      if (scanned >= MAX_RETURNED_ORDERS_SCANNED) {
        truncated = true
        break outer
      }
      scanned += 1
      if (!isReturnedUnhandled(run, order)) continue
      if (orders.length >= MAX_RETURNED_ORDERS_LISTED) {
        truncated = true
        break outer
      }
      orders.push({
        runID: typeof run.id === "string" && run.id.length > 0 ? run.id : "unknown",
        orderID:
          typeof order.id === "string" && order.id.length > 0 ? order.id : "unknown",
        agent:
          typeof order.agent === "string" && order.agent.length > 0
            ? order.agent
            : "unknown",
        ...(typeof order.childSessionID === "string" && order.childSessionID.length > 0
          ? { childSessionID: order.childSessionID }
          : {}),
        ...(typeof order.returnedAt === "number" ? { returnedAt: order.returnedAt } : {}),
        ...(run.fanout === true ? { fanout: true as const } : {}),
      })
    }
  }
  return { orders, truncated }
}

/**
 * Bounded and abortable read of the coordinator's own live background work at
 * startup, before any idle hook can fire.
 *
 * The host exposes direct child sessions through `session.list({ parentID })`.
 * A coordinator launches `subagent` workers and other sessions itself, so a
 * direct child whose `time.busy` is newer than its `time.idle` is work the idle
 * hook would have reported as own background. Ledger orders are checked
 * separately through the ledger, so this only covers work the ledger never
 * records.
 *
 * Return values: `true` when a listed child is executing, `false` when every
 * listed child is known idle, `undefined` when the host cannot answer (no
 * `list`, a failed or malformed read, a child without a time watermark, or a
 * result that advertises more pages than this one). Callers keep their previous
 * behaviour on `undefined`, so an unsupported host never changes a nudge. One
 * bounded call, no polling, no timers; `stop()` aborts it.
 *
 * Entries whose `parentID` is present and names someone else are ignored even
 * if the host's filter let them through: only the coordinator's own children
 * count as its background.
 *
 * Only child sessions are visible here: the host does not expose a session's
 * own shell or codemode jobs outside the idle hook, so those still count as
 * unknown at startup.
 */
export const MAX_OWN_BACKGROUND_CHILDREN = 50

function isSessionExecuting(info: unknown): boolean | undefined {
  if (!isRecord(info)) return undefined
  if (!isRecord(info.time)) return undefined
  const busy = timestamp(info.time.busy)
  const idle = timestamp(info.time.idle)
  if (busy === undefined) return false
  if (idle === undefined) return true
  return busy > idle
}

/** True when the host says a further page exists in either direction. */
function hasMorePages(result: unknown): boolean {
  if (!isRecord(result) || !isRecord(result.cursor)) return false
  return result.cursor.next !== undefined || result.cursor.previous !== undefined
}

export async function hasOwnBackgroundWork(
  ctx: OrcaContext,
  coordinatorSessionID: string,
  signal?: AbortSignal,
): Promise<boolean | undefined> {
  const list = (ctx.session as unknown as { list?: unknown }).list
  if (typeof list !== "function") return undefined
  let result: unknown
  try {
    result = await withAbort(
      (list as (input: unknown, options?: unknown) => Promise<unknown>).call(
        ctx.session,
        { parentID: coordinatorSessionID, limit: MAX_OWN_BACKGROUND_CHILDREN },
        { signal },
      ),
      signal,
    )
  } catch {
    return undefined
  }
  // A paginated answer may hide a running child on the next page.
  if (hasMorePages(result)) return undefined
  const data = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.data)
      ? result.data
      : undefined
  if (!data) return undefined
  let unknown = false
  for (const entry of data) {
    if (!isRecord(entry)) continue
    if (entry.id === coordinatorSessionID) continue
    if (typeof entry.parentID === "string" && entry.parentID !== coordinatorSessionID) {
      continue
    }
    const executing = isSessionExecuting(entry)
    if (executing === true) return true
    if (executing === undefined) unknown = true
  }
  if (unknown) return undefined
  // A full page may hide a running child the host did not return.
  if (data.length >= MAX_OWN_BACKGROUND_CHILDREN) return undefined
  return false
}

/**
 * Bounded, abortable read of returned reports for the idle hook. Unlike startup
 * liveness, an unreadable ledger here must not block the nudge: `undefined`
 * tells the caller to fall back to the generic nudge text.
 */
export async function returnedOrdersFor(
  ledger: MissionLedger | undefined,
  rootSessionID: string,
  signal?: AbortSignal,
): Promise<ReturnedOrderScan | undefined> {
  if (!ledger) return undefined
  try {
    const runs = signal
      ? await withAbort(ledger.list(rootSessionID), signal)
      : await ledger.list(rootSessionID)
    if (signal?.aborted) return undefined
    return scanReturnedOrders(runs, rootSessionID)
  } catch {
    return undefined
  }
}

/**
 * Remember that the coordinator was just told about these fan-out reports, so
 * a later restart never names the same (order, return time) again. Best-effort
 * and bounded to the listed orders; a storage failure only means the report
 * may be announced once more later. Non-fan-out orders are not announced:
 * their verify state is the proof.
 */
async function announceReturnedOrders(
  ledger: MissionLedger | undefined,
  orders: readonly ReturnedOrderSummary[],
): Promise<void> {
  const mark = ledger?.markNotified
  if (typeof mark !== "function") return
  for (const order of orders) {
    if (order.fanout !== true) continue
    try {
      await mark.call(ledger, order.runID, fanoutAnnouncedKey(order.orderID, order.returnedAt))
    } catch {
      // Announcement bookkeeping must not fail a delivered nudge.
    }
  }
}

/**
 * Send one nudge that names returned reports, then record it as sent and mark
 * the named fan-out reports as announced. The announcement is written only
 * after the prompt resolved, so a failed send never suppresses a report.
 * Callers release the claim when this throws.
 */
export async function nudgeCoordinator(
  ctx: OrcaContext,
  store: MissionStore,
  mission: MissionRecord,
  returned: ReturnedOrderScan,
  ledger: MissionLedger | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const text =
    returned.orders.length > 0
      ? returnedReportsMessage(mission, returned.orders, returned.truncated)
      : nudgeMessage(mission)
  await deliver(ctx, mission.coordinatorSessionID, text, signal)
  await store.markNudgeSent(mission.id)
  await announceReturnedOrders(ledger, returned.orders)
}

/**
 * Startup liveness, one pass and abortable. A busy coordinator is fine; a gone
 * one fails the mission; a coordinator with its own live background work (a
 * `subagent` it launched directly, which the ledger never records) is fine too.
 * A genuinely idle coordinator gets at most one nudge naming returned reports,
 * unless the ledger shows work still in flight under it. An unreadable ledger
 * falls back to the generic nudge (a queued prompt never preempts a busy
 * coordinator, and an already-idle one may never idle again) and leaves a
 * diagnostic. A coordinator that was already nudged before `startupBefore` (a
 * nudge from an earlier process) and is idle again with nothing to show for it
 * is stalled once instead of being nudged forever.
 */
export async function checkMissionLiveness(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  ledger: MissionLedger | undefined,
  signal?: AbortSignal,
  startupBefore: number = store.storeCreatedAt,
): Promise<void> {
  if (signal?.aborted) return
  const mission = await store.get(missionIDValue)
  if (!mission) return
  if (
    mission.final !== undefined ||
    mission.state === "done" ||
    mission.state === "failed" ||
    mission.state === "stalled"
  ) {
    return
  }
  let info: any
  try {
    info = await (signal
      ? withAbort(ctx.session.get({ sessionID: mission.coordinatorSessionID }), signal)
      : ctx.session.get({ sessionID: mission.coordinatorSessionID }))
  } catch (error) {
    if (signal?.aborted) return
    if (isSessionGone(error)) {
      await failMission(
        ctx,
        store,
        missionIDValue,
        "The coordinator session no longer exists.",
        signal,
      )
    }
    return
  }
  if (!info) {
    await failMission(
      ctx,
      store,
      missionIDValue,
      "The coordinator session no longer exists.",
      signal,
    )
    return
  }
  if (!isCoordinatorIdle(info)) return
  // A coordinator that has never executed (no busy/idle watermark) has nothing
  // to nudge; its first prompt may still be starting.
  if (!isRecord(info.time)) return
  // Work the coordinator launched itself is progress, exactly as the idle hook
  // treats its own background: record it, which clears a delivered nudge so the
  // next quiet idle nudges again instead of this idle being counted as quiet.
  // (`recordProgress` also revives a stalled mission in its other callers; this
  // mission is non-terminal by the check above.) An unreadable host keeps the
  // old behaviour and falls through to the ledger checks.
  let own: boolean | undefined
  try {
    own = await hasOwnBackgroundWork(ctx, mission.coordinatorSessionID, signal)
  } catch {
    own = undefined
  }
  if (signal?.aborted) return
  if (own === true) {
    await store.recordProgress(missionIDValue)
    return
  }
  let returned: ReturnedOrderScan = { orders: [], truncated: false }
  if (ledger) {
    try {
      const runs = (signal
        ? await withAbort(ledger.list(mission.coordinatorSessionID), signal)
        : await ledger.list(mission.coordinatorSessionID))
      const open = runs.some(
        (run) =>
          run.rootSessionID === mission.coordinatorSessionID &&
          run.orders.some((order) => OPEN_ORDER_STAGES.has(order.stage)),
      )
      if (open) return
      returned = scanReturnedOrders(runs, mission.coordinatorSessionID)
    } catch {
      if (signal?.aborted) return
      // Startup cannot know whether work is in flight, but an already-idle
      // coordinator may never idle again, so staying silent could strand the
      // mission forever. A queued prompt never preempts a busy coordinator, so
      // fall back to the generic nudge and leave a diagnostic.
      emitDiagnostic(ctx, {
        event: "mission.reconcile.error",
        outcome: "skipped",
        errorKind: "storage",
        errorCode: "mission_ledger_unreadable",
      })
    }
  }
  const noted = await store.nudgeIfQuiet(missionIDValue)
  if (!noted) return
  if (noted.action === "nudge") {
    try {
      await nudgeCoordinator(ctx, store, mission, returned, ledger, signal)
    } catch (error) {
      await store.releaseNudge(missionIDValue)
      throw error
    }
    // A nudge delivered in this pass explains the idle; the next quiet idle
    // (or the next startup) is the one that stalls.
    return
  }
  // Already nudged, no work, no decision, still idle: the idle event after that
  // nudge was lost. Stall once so main is told instead of waiting forever. A
  // nudge this process sent does not qualify: its prompt may still be queued.
  const stalled = await store.stallIfNudgedQuiet(missionIDValue, startupBefore)
  if (stalled?.action !== "stalled") return
  try {
    await sendNotice(ctx, store, missionIDValue, "stalled", signal)
  } catch {
    // The notice stays `pending`; the next reconcile retries it.
  }
}

/**
 * Deliver anything persisted but not yet delivered, then check liveness. A
 * `pending` delivery was never attempted; a `sending` delivery left by a
 * previous process crashed between claim and success and is retried. A
 * duplicate after a crash is possible, which is why every message carries its
 * stable mission/decision id. No timers, no polling: reconciliation runs once
 * at startup.
 */
export async function reconcileMissions(
  ctx: OrcaContext,
  store: MissionStore,
  ledger: MissionLedger | undefined,
  signal: AbortSignal,
): Promise<number> {
  if (signal.aborted) return 0
  const startedAt = Date.now()
  emitDiagnostic(ctx, { event: "mission.reconcile.start", outcome: "ok" })
  let delivered = 0
  try {
    const missions = await withAbort(store.listAll(signal), signal)
    // Resolved after `listAll` adopts the process's shared state. Only a nudge
    // recorded before this instant can predate this process.
    const startupBefore = store.storeCreatedAt
    for (const mission of missions) {
      if (signal.aborted) break
      // A nudge claimed before a crash but never sent is not sent. Release only
      // a claim no live process holds, so a second startup pass (or a plugin
      // reload in the same server) never releases a prompt that is still in
      // flight and nudges again.
      if (mission.nudgeDelivery === "pending") {
        try {
          await store.releaseStaleNudge(mission.id)
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to release a nudge", error)
        }
      }
      // Every item is isolated: one deleted session, corrupt record or failed
      // host send must not stop the remaining missions from reconciling.
      try {
        await store.repairIndexes(mission, signal)
      } catch (error) {
        if (!signal.aborted) {
          console.warn("[orca] failed to repair mission indexes", error)
        }
      }

      for (const decision of mission.decisions) {
        if (signal.aborted) break
        if (decision.status !== "open" || decision.delivery === "delivered") continue
        try {
          if (await sendDecision(ctx, store, mission.id, decision.id, signal)) delivered += 1
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to deliver a decision", error)
        }
      }
      // An answer is a coordinator-bound prompt. Delivering one wakes the
      // coordinator, so the same pass must not also nudge or stall it on a
      // pre-existing idle watermark.
      let coordinatorPrompted = false
      for (const decision of mission.decisions) {
        if (signal.aborted) break
        if (decision.status !== "answered" || decision.answerDelivery === "delivered") continue
        try {
          if (await sendAnswer(ctx, store, mission.id, decision.id, signal)) {
            delivered += 1
            coordinatorPrompted = true
          }
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to deliver an answer", error)
        }
      }
      if (!signal.aborted && mission.final !== undefined && mission.final.delivery !== "delivered") {
        try {
          if (await sendFinal(ctx, store, mission.id, signal, ledger)) delivered += 1
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to deliver a final", error)
        }
      }
      if (
        !signal.aborted &&
        mission.notices.stalled !== undefined &&
        mission.notices.stalled.delivery !== "delivered"
      ) {
        try {
          if (await sendNotice(ctx, store, mission.id, "stalled", signal)) delivered += 1
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to deliver a stall notice", error)
        }
      }
      if (
        !signal.aborted &&
        mission.notices.failed !== undefined &&
        mission.notices.failed.delivery !== "delivered"
      ) {
        try {
          if (await sendNotice(ctx, store, mission.id, "failed", signal)) delivered += 1
        } catch (error) {
          if (!signal.aborted) console.warn("[orca] failed to deliver a failure notice", error)
        }
      }

      if (signal.aborted) break
      // An answer still owed (pending or claimed) will wake the coordinator on
      // this or the next pass; liveness waits for that delivery instead of
      // hotspotting a second prompt on the same idle.
      let answerOwed = false
      try {
        const current = await store.get(mission.id)
        answerOwed =
          current?.decisions.some(
            (decision) =>
              decision.status === "answered" && decision.answerDelivery !== "delivered",
          ) ?? false
      } catch (error) {
        if (!signal.aborted) {
          console.warn("[orca] failed to read a mission", error)
          // An unreadable record cannot prove an answer is not owed; do not
          // risk a second coordinator prompt on top of it.
          answerOwed = true
        }
      }
      if (coordinatorPrompted || answerOwed) continue
      try {
        await checkMissionLiveness(ctx, store, mission.id, ledger, signal, startupBefore)
      } catch (error) {
        if (!signal.aborted) {
          console.warn("[orca] failed to check mission liveness", error)
        }
      }
    }
    emitDiagnostic(ctx, {
      event: "mission.reconcile.ok",
      durationMs: Date.now() - startedAt,
      outcome: signal.aborted ? "skipped" : "ok",
      data: { missions: delivered },
    })
    return delivered
  } catch (error) {
    if (!signal.aborted) {
      emitDiagnostic(ctx, {
        event: "mission.reconcile.error",
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorKind: "storage",
        errorCode: "mission_reconcile_failed",
      })
    }
    throw error
  }
}
