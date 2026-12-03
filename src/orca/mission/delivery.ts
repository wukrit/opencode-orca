import type { OrcaContext } from "../context.ts"
import { buildFinalUsage } from "../final-usage.ts"
import type { LedgerStore } from "../types.ts"
import type { MissionStore } from "./store-mutations.ts"
import type {
  MissionDecision,
  MissionFinal,
  MissionNotice,
  MissionRecord,
} from "./types.ts"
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
    let usageLine: string | undefined
    try {
      usageLine = await buildFinalUsage({
        ctx,
        ...(ledger !== undefined ? { ledger } : {}),
        coordinatorSessionID: latest.coordinatorSessionID,
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch {
      usageLine = undefined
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
