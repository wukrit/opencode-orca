import type { OrcaContext } from "../context.ts"
import { emitDiagnostic } from "../diagnostics.ts"
import type { LedgerStore } from "../types.ts"
import { sendAnswer, sendDecision, sendFinal, sendNotice, deliver, NUDGE_MESSAGE } from "./delivery.ts"
import type { MissionStore } from "./store-mutations.ts"
import { COORDINATOR_AGENT_ID } from "./types.ts"
import { isRecord, withAbort } from "./util.ts"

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

/**
 * Startup liveness, one pass and abortable. A busy coordinator is fine; a gone
 * one fails the mission; a genuinely idle one gets at most one nudge, unless
 * the ledger shows work still in flight under this coordinator.
 */
export async function checkMissionLiveness(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  ledger: Pick<LedgerStore, "list"> | undefined,
  signal?: AbortSignal,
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
    } catch {
      // An unreadable ledger fails quiet: do not nudge a coordinator that may
      // be legitimately waiting on workers.
      return
    }
  }
  const noted = await store.nudgeIfQuiet(missionIDValue)
  if (noted?.action !== "nudge") return
  try {
    await deliver(ctx, mission.coordinatorSessionID, NUDGE_MESSAGE, signal)
    await store.markNudgeSent(missionIDValue)
  } catch (error) {
    await store.releaseNudge(missionIDValue)
    throw error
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
  ledger: Pick<LedgerStore, "list"> | undefined,
  signal: AbortSignal,
): Promise<number> {
  if (signal.aborted) return 0
  const startedAt = Date.now()
  emitDiagnostic(ctx, { event: "mission.reconcile.start", outcome: "ok" })
  let delivered = 0
  try {
    const missions = await withAbort(store.listAll(signal), signal)
    for (const mission of missions) {
      if (signal.aborted) break
      // A nudge claimed before a crash but never sent is not sent. Clear it so
      // the next quiet idle nudges instead of stalling immediately.
      if (mission.nudgeDelivery === "pending") {
        try {
          await store.releaseNudge(mission.id)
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
      for (const decision of mission.decisions) {
        if (signal.aborted) break
        if (decision.status !== "answered" || decision.answerDelivery === "delivered") continue
        try {
          if (await sendAnswer(ctx, store, mission.id, decision.id, signal)) delivered += 1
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

      try {
        await checkMissionLiveness(ctx, store, mission.id, ledger, signal)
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
