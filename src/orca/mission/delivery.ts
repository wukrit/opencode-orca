import type { OrcaContext } from "../context.ts"
import { buildFinalUsageDetails } from "../final-usage.ts"
import type { FinalUsageDetails } from "../final-usage.ts"
import type { LedgerStore } from "../types.ts"
import type { MissionStore } from "./store-mutations.ts"
import type {
  MissionDecision,
  MissionFinal,
  MissionNotice,
  MissionRecord,
} from "./types.ts"
import { buildMissionSummaryFactsFromUsage } from "./summary-facts.ts"
import {
  MAX_EVIDENCE,
  MAX_EVIDENCE_ITEM,
  MAX_GOAL,
  MAX_MESSAGE,
  MAX_OPEN_DECISIONS_IN_REF,
  MAX_OPTION,
  MAX_QUESTION,
  MAX_SUMMARY,
} from "./types.ts"
import { abortError, clip, withAbort } from "./util.ts"
import { worktreeFinalLines, worktreeMessageLine } from "./worktree.ts"

export function decisionMessage(mission: MissionRecord, decision: MissionDecision): string {
  const recommendation =
    decision.recommendation !== undefined
      ? `\nRecommendation: ${clip(decision.recommendation, MAX_OPTION)}`
      : ""
  const options =
    decision.options.length > 0
      ? `\nOptions:\n${decision.options
          .slice(0, MAX_OPEN_DECISIONS_IN_REF)
          .map((option, index) => `${index + 1}. ${clip(option, MAX_OPTION)}`)
          .join("\n")}`
      : ""
  const worktree = worktreeMessageLine(mission)
  return clip(
    [
      `[orca] Decision needed — mission ${mission.id} / decision ${decision.id}`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      `Decision: ${clip(decision.question, MAX_QUESTION)}${options}${recommendation}`,
      ...(worktree !== undefined ? [worktree] : []),
      `Action: Ask the human once in plain language, then call orca_answer({ missionID: "${mission.id}", decisionID: "${decision.id}", answer }) with the chosen option's full text.`,
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export function finalMessage(
  mission: MissionRecord,
  final: MissionFinal,
  usageLine?: string,
  worktreeLines: readonly string[] = [],
): string {
  const evidence =
    final.evidence !== undefined && final.evidence.length > 0
      ? `\nEvidence:\n${final.evidence
          .slice(0, MAX_EVIDENCE)
          .map((line) => `- ${clip(line, MAX_EVIDENCE_ITEM)}`)
          .join("\n")}`
      : ""
  const worktree = worktreeMessageLine(mission)
  // The action line sits before the evidence so the outer clip can only ever
  // cut evidence, never the instruction the main session must read. The usage
  // line is plugin-computed and also sits before the action for the same reason.
  return clip(
    [
      `[orca] Mission ${mission.id} finished: ${final.outcome}`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      `Summary: ${clip(final.summary, MAX_SUMMARY)}`,
      ...(usageLine !== undefined && usageLine.trim() !== "" ? [usageLine] : []),
      ...(worktree !== undefined ? [worktree] : []),
      ...worktreeLines,
      "Action: Report the outcome and summary to the human.",
      ...(evidence.length > 0 ? [evidence] : []),
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export function stalledMessage(mission: MissionRecord): string {
  const worktree = worktreeMessageLine(mission)
  return clip(
    [
      `[orca] Mission ${mission.id} stalled.`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      "The coordinator went idle without own background work, an open decision, or a final report.",
      ...(worktree !== undefined ? [worktree] : []),
      "Action: Tell the human; a follow-up can resume it.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export function failedMessage(mission: MissionRecord, notice: MissionNotice): string {
  const worktree = worktreeMessageLine(mission)
  return clip(
    [
      `[orca] Mission ${mission.id} failed.`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      notice.reason !== undefined
        ? `Reason: ${clip(notice.reason, MAX_QUESTION)}`
        : "The coordinator execution failed.",
      ...(worktree !== undefined ? [worktree] : []),
      "Action: Tell the human; do not restart it yourself.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export function answerMessage(mission: MissionRecord, decision: MissionDecision): string {
  return clip(
    [
      `[orca] Answer for decision ${decision.id}: ${clip(decision.answer ?? "", MAX_QUESTION)}`,
      `Mission: ${mission.id} — ${clip(mission.goal, MAX_GOAL)}`,
      "Continue the mission now: resume work, or escalate a decision or final report.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export const NUDGE_MESSAGE =
  "[orca] Coordinator check: no own background work is running, no decision is open, and no final report has been escalated. Continue the mission, or call orca_escalate with a decision or final report."

/** A returned order the coordinator has not verified or collected since it returned. */
export interface ReturnedOrderSummary {
  runID: string
  orderID: string
  agent: string
  childSessionID?: string
  returnedAt?: number
  /** True when the order belongs to a read-only fan-out run. */
  fanout?: true
}

/**
 * Ledger marker written by a fan-out collect. It carries the return time so a
 * later report on the same order (a re-run) is unhandled again. Kept in the
 * existing bounded `notified` map: this is bookkeeping, not a new run field.
 */
export function fanoutCollectedKey(orderID: string, returnedAt?: number): string {
  return `orca.fanout.collect:${orderID}:${returnedAt ?? 0}`
}

/**
 * Ledger marker written after a nudge or startup prompt actually named a
 * returned fan-out report. The host can deliver child reports as background
 * messages, so a coordinator may act on a fan-out without ever calling collect;
 * once announced, the same (order, return time) is never announced again.
 */
export function fanoutAnnouncedKey(orderID: string, returnedAt?: number): string {
  return `orca.fanout.announced:${orderID}:${returnedAt ?? 0}`
}

function returnedOrderLine(order: ReturnedOrderSummary): string {
  return [
    `run ${order.runID}`,
    `order ${order.orderID}`,
    `agent ${order.agent}`,
    `child ${order.childSessionID ?? "none"}`,
  ].join(" / ")
}

function returnedOrderLines(
  orders: readonly ReturnedOrderSummary[],
  truncated: boolean,
): string[] {
  return [
    ...orders.map((order) => `- ${returnedOrderLine(order)}`),
    ...(truncated ? ["- The list is truncated; more returned reports may be waiting."] : []),
  ]
}

/**
 * One startup prompt for reports that returned while the coordinator was idle
 * or between processes. Naming them is the point: a bare "nothing is running"
 * check cannot tell a handled report from one that still needs a collect or a
 * verify after a restart.
 */
export function returnedReportsMessage(
  mission: MissionRecord,
  orders: readonly ReturnedOrderSummary[],
  truncated = false,
): string {
  const count = orders.length
  return clip(
    [
      `[orca] Coordinator check: ${count} worker report${count === 1 ? "" : "s"} returned and ${count === 1 ? "has" : "have"} no recorded verification or collection.`,
      `Mission: ${mission.id} — ${clip(mission.goal, MAX_GOAL)}`,
      "Returned reports:",
      ...returnedOrderLines(orders, truncated),
      "Action: continue from the ledger. Read each report with orca_status (or tools.orca.fanout({ collect: runID }) for a fan-out), then verify or collect it, and continue the mission or call orca_escalate with a decision or final report.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

/**
 * The idle nudge. With returned reports it names them; without any it keeps the
 * original wording so a quiet mission is not given busywork.
 */
export function nudgeMessage(
  mission: MissionRecord,
  orders: readonly ReturnedOrderSummary[] = [],
  truncated = false,
): string {
  if (orders.length === 0) return NUDGE_MESSAGE
  const count = orders.length
  return clip(
    [
      `[orca] Coordinator check: no own background work is running, no decision is open, and no final report has been escalated. ${count} worker report${count === 1 ? "" : "s"} returned and ${count === 1 ? "has" : "have"} no recorded verification or collection.`,
      `Mission: ${mission.id} — ${clip(mission.goal, MAX_GOAL)}`,
      "Returned reports:",
      ...returnedOrderLines(orders, truncated),
      "Action: continue from the ledger: read each report with orca_status (or tools.orca.fanout({ collect: runID })), verify or collect it, and continue the mission or call orca_escalate with a decision or final report.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

export async function deliver(
  ctx: OrcaContext,
  sessionID: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortError()
  await withAbort(ctx.session.prompt({ sessionID, text, delivery: "queue" }), signal)
}

export async function sendDecision(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  decisionIDValue: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const claim = await store.claimDecisionDelivery(missionIDValue, decisionIDValue)
  if (!claim?.deliver) return false
  if (signal?.aborted) {
    await store.releaseDecisionDelivery(missionIDValue, decisionIDValue)
    return false
  }
  try {
    // Re-read immediately before the send: a final, a revival or a superseded
    // decision may have landed while this claim waited in the queue.
    const latest = await store.get(missionIDValue)
    const current = latest?.decisions.find((entry) => entry.id === decisionIDValue)
    if (
      !latest ||
      !current ||
      latest.final !== undefined ||
      latest.state === "done" ||
      latest.state === "failed" ||
      current.status !== "open"
    ) {
      await store.releaseDecisionDelivery(missionIDValue, decisionIDValue)
      return false
    }
    await deliver(
      ctx,
      latest.mainSessionID,
      decisionMessage(latest, current),
      signal,
    )
    await store.markDecisionDelivered(missionIDValue, decisionIDValue)
    return true
  } catch (error) {
    await store.releaseDecisionDelivery(missionIDValue, decisionIDValue)
    throw error
  }
}

export async function sendAnswer(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  decisionIDValue: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const claim = await store.claimAnswerDelivery(missionIDValue, decisionIDValue)
  if (!claim?.deliver) return false
  if (signal?.aborted) {
    await store.releaseAnswerDelivery(missionIDValue, decisionIDValue)
    return false
  }
  try {
    const latest = await store.get(missionIDValue)
    const current = latest?.decisions.find((entry) => entry.id === decisionIDValue)
    if (
      !latest ||
      !current ||
      current.status !== "answered" ||
      latest.final !== undefined ||
      latest.state === "done" ||
      latest.state === "failed"
    ) {
      await store.releaseAnswerDelivery(missionIDValue, decisionIDValue)
      return false
    }
    await deliver(
      ctx,
      latest.coordinatorSessionID,
      answerMessage(latest, current),
      signal,
    )
    await store.markAnswerDelivered(missionIDValue, decisionIDValue)
    return true
  } catch (error) {
    await store.releaseAnswerDelivery(missionIDValue, decisionIDValue)
    throw error
  }
}

export async function sendFinal(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  signal?: AbortSignal,
  ledger?: Pick<LedgerStore, "list">,
): Promise<boolean> {
  if (signal?.aborted) return false
  const claim = await store.claimFinalDelivery(missionIDValue)
  if (!claim?.deliver || claim.mission.final === undefined) return false
  if (signal?.aborted) {
    await store.releaseFinalDelivery(missionIDValue)
    return false
  }
  try {
    const latest = await store.get(missionIDValue)
    if (!latest?.final) {
      await store.releaseFinalDelivery(missionIDValue)
      return false
    }
    // Usage is optional evidence: a ledger, catalog or coordinator read failure
    // yields the final without it (or with an explicit `unknown`) and never
    // changes the claim/release semantics around the send.
    //
    // One computation supplies both the delivered line and the persisted
    // summary facts: the ledger and coordinator session are each read once.
    let usageLine: string | undefined
    let usage: FinalUsageDetails | undefined
    try {
      usage = await buildFinalUsageDetails({
        ctx,
        ...(ledger !== undefined ? { ledger } : {}),
        coordinatorSessionID: latest.coordinatorSessionID,
        ...(signal !== undefined ? { signal } : {}),
      })
      usageLine = usage.line
    } catch {
      usage = undefined
      usageLine = undefined
    }
    if (usage?.runs !== undefined && usage.workers !== undefined) {
      try {
        await store.recordSummaryFacts(
          missionIDValue,
          buildMissionSummaryFactsFromUsage({
            runs: usage.runs,
            coordinatorSessionID: latest.coordinatorSessionID,
            usage: usage.workers,
            ...(usage.coordinator !== undefined ? { coordinator: usage.coordinator } : {}),
            complete: true,
          }),
        )
      } catch {
        // Persisted facts are an optimisation; the final still delivers.
      }
    }
    // Worktree evidence is computed at final time, read-only. A failure to read
    // it still delivers the final with an honest unknown instead of blocking it.
    let worktreeLines: string[] = []
    if (latest.isolation === "worktree" || latest.worktree !== undefined) {
      try {
        worktreeLines = worktreeFinalLines(latest)
      } catch {
        worktreeLines = [
          "Commits ahead of base: unknown",
          "Uncommitted work: unknown (the worktree status could not be read)",
          "Landing (not done by Orca): main or the human must land the mission branch manually.",
        ]
      }
    }
    await deliver(
      ctx,
      latest.mainSessionID,
      finalMessage(latest, latest.final, usageLine, worktreeLines),
      signal,
    )
    await store.markFinalDelivered(missionIDValue)
    return true
  } catch (error) {
    await store.releaseFinalDelivery(missionIDValue)
    throw error
  }
}

export async function sendNotice(
  ctx: OrcaContext,
  store: MissionStore,
  missionIDValue: string,
  kind: "stalled" | "failed",
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const claim = await store.claimNoticeDelivery(missionIDValue, kind)
  if (!claim?.deliver) return false
  const notice = claim.mission.notices[kind]
  if (notice === undefined) return false
  if (signal?.aborted) {
    await store.releaseNoticeDelivery(missionIDValue, kind)
    return false
  }
  try {
    const latest = await store.get(missionIDValue)
    const current = latest?.notices[kind]
    const valid =
      latest !== undefined &&
      current !== undefined &&
      latest.final === undefined &&
      (kind === "stalled"
        ? latest.state === "stalled" && latest.notices.failed === undefined
        : latest.state === "failed")
    if (!valid || latest === undefined || current === undefined) {
      await store.releaseNoticeDelivery(missionIDValue, kind)
      return false
    }
    await deliver(
      ctx,
      latest.mainSessionID,
      kind === "stalled" ? stalledMessage(latest) : failedMessage(latest, current),
      signal,
    )
    await store.markNoticeDelivered(missionIDValue, kind)
    return true
  } catch (error) {
    await store.releaseNoticeDelivery(missionIDValue, kind)
    throw error
  }
}
