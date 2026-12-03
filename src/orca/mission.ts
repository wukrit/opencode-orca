/**
 * Missions: the durable link between a thin human-facing Orca session and the
 * coordinator session that owns a plan, its workers and its verification.
 *
 * The main session must only be woken for a decision only the human can make or
 * for the mission's final report. Worker completions and coordinating idles are
 * absorbed here; they never reach the main chat.
 *
 * Persistence is deliberately small and additive. Each mission is one record
 * keyed under `orca/mission/rec/`, with indexes by main and coordinator session.
 * Every mutation runs through a process-global per-key queue, matching the
 * ledger's pattern, so retries, concurrent tool calls and two overlapping
 * plugin generations cannot double-send an escalation. Delivery itself is
 * at-least-once: state is persisted before the host enqueue and only marked
 * delivered after it resolves, so a crash mid-send is retried at startup rather
 * than losing a decision. Each message carries its stable ids so a rare
 * crash-induced duplicate is recognizable to the receiver.
 */

export type {
  MissionDecision,
  MissionDecisionStatus,
  MissionDeliveryStatus,
  MissionFinal,
  MissionFinalOutcome,
  MissionIsolation,
  MissionLookup,
  MissionNotice,
  MissionNotices,
  MissionRecord,
  MissionRef,
  MissionState,
  MissionWorktree,
} from "./mission/types.ts"
export { MissionStore } from "./mission/store-mutations.ts"
export type { MissionRuntimeOptions } from "./mission/tools.ts"
export { registerMissions } from "./mission/tools.ts"
