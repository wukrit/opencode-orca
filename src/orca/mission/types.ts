/** Mission record shapes, bounds and persisted status vocabularies. */

export const RECORD_PREFIX = "orca/mission/rec/"
export const INDEX_KEY = "orca/mission/index"
export const COORDINATOR_PREFIX = "orca/mission/coord/"
export const MAIN_PREFIX = "orca/mission/main/"
export const PROCESS_TOKEN_KEY = "orca/mission/process"
export const SCAN_LIMIT = 100
export const MAX_COORDINATOR_MISSES = 500
export const MAX_VERIFIED_RUNS = 20
export const STOP_TIMEOUT_MS = 3_000
export const MAX_TEXT = 8_000
export const MAX_SUMMARY = 4_000
export const MAX_MESSAGE = 6_000
export const MAX_GOAL = 500
export const MAX_QUESTION = 600
export const MAX_OPTION = 300
export const MAX_EVIDENCE = 8
export const MAX_EVIDENCE_ITEM = 300
export const MAX_OPEN_DECISIONS_IN_REF = 5
export const MAX_OPTIONS_IN_REF = 5
/** Most revival timestamps kept on a mission record. */
export const MAX_RESUMES = 20
export const COORDINATOR_AGENT_ID = "orca-coordinator"

export type MissionState = "running" | "needs-decision" | "done" | "failed" | "stalled"

/** Where a mission's coordinator (and so its workers) operate. */
export type MissionIsolation = "shared" | "worktree"

/**
 * The linked checkout created for an isolated mission. `baseHead` is the exact
 * commit the mission started from; `branch` is the branch the host/new worktree
 * actually ended up on, never an assumed name.
 */
export interface MissionWorktree {
  directory: string
  branch: string
  /** Recorded at delegation; legacy records may omit it. */
  baseDirectory?: string
  baseBranch?: string
  baseHead: string
}

export type MissionDecisionStatus = "open" | "answered" | "superseded"

export type MissionFinalOutcome = "verified" | "unverified" | "failed"

/**
 * At-least-once delivery state. `pending` has never been attempted (or was
 * released after a failed attempt), `sending` is claimed and may be in flight,
 * and `delivered` is only persisted after the host prompt call resolves. A
 * `sending` record owned by a previous process is stale after a crash and is
 * reclaimed by startup reconciliation.
 */
export type MissionDeliveryStatus = "pending" | "sending" | "delivered"

export interface DeliveryFields {
  delivery?: MissionDeliveryStatus
  deliveryAttemptAt?: number
  /** Store generation that holds the in-flight claim; absent on legacy records. */
  deliveryOwner?: string
}

export interface AnswerDeliveryFields {
  answerDelivery?: MissionDeliveryStatus
  answerDeliveryAttemptAt?: number
  answerDeliveryOwner?: string
}

export interface MissionDecision extends DeliveryFields, AnswerDeliveryFields {
  id: string
  question: string
  options: string[]
  recommendation?: string
  status: MissionDecisionStatus
  answer?: string
  /** At-least-once delivery state of the compact wake-up to the main session. */
  delivery: MissionDeliveryStatus
  /** At-least-once delivery state of the answer prompt to the coordinator. */
  answerDelivery?: MissionDeliveryStatus
  at: number
  answeredAt?: number
}

export interface MissionFinal extends DeliveryFields {
  outcome: MissionFinalOutcome
  summary: string
  evidence?: string[]
  /** At-least-once delivery state of the final report to the main session. */
  delivery: MissionDeliveryStatus
  at: number
}

export interface MissionNotice extends DeliveryFields {
  at: number
  /** At-least-once delivery state of the notice to the main session. */
  delivery: MissionDeliveryStatus
  reason?: string
}

export interface MissionNotices {
  stalled?: MissionNotice
  failed?: MissionNotice
}

export interface MissionRecord {
  id: string
  mainSessionID: string
  coordinatorSessionID: string
  goal: string
  brief?: string
  acceptance?: string[]
  state: MissionState
  decisions: MissionDecision[]
  final?: MissionFinal
  notices: MissionNotices
  /** First idle-with-no-work nudge was emitted; a second idle stalls. */
  nudgedAt?: number
  /**
   * `pending` while a nudge prompt is in flight, `sent` once it resolved. A
   * crash between claim and send leaves `pending`, which startup treats as not
   * nudged so the next quiet idle can retry instead of stalling.
   */
  nudgeDelivery?: "pending" | "sent"
  createdAt: number
  updatedAt: number
  revision: number
  /** Times a stalled mission was revived, newest last. Additive, bounded. */
  resumedAt?: number[]
  /** Absent on legacy records means the historical `shared` behaviour. */
  isolation?: MissionIsolation
  /** Present only for a worktree-isolated mission. */
  worktree?: MissionWorktree
}

export interface MissionRef {
  id: string
  mainSessionID: string
  coordinatorSessionID: string
  state: MissionState
  goal: string
  createdAt?: number
  updatedAt: number
  /** Monotonic record revision, so a list can key a cached detail without opening it. */
  revision?: number
  /** Bounded projection for authority/status; never the full decision list. */
  openDecisions?: Array<{
    id: string
    question: string
    options: string[]
    recommendation?: string
  }>
  /** Exact number of open decisions, even when `openDecisions` is capped. */
  openDecisionCount?: number
  final?: { outcome: string; summary: string; at?: number }
  /** Additive routing projections; absent on legacy records. */
  isolation?: MissionIsolation
  worktree?: Pick<MissionWorktree, "directory" | "branch" | "baseDirectory" | "baseBranch">
}

/**
 * Structural contract consumed by `authority.ts`. Keeping this local (rather
 * than importing the sibling module) avoids a load-order cycle; TypeScript
 * checks structural compatibility at the call sites.
 */
export interface MissionLookup {
  findByCoordinator(sessionID: string): Promise<MissionRef | undefined>
  listByMain(mainSessionID: string): Promise<MissionRef[]>
  /** Best-effort progress from an accepted dispatch/verify. */
  noteProgress?(coordinatorSessionID: string): Promise<void>
}

export interface CreateMissionInput {
  /** Optional caller-generated id, so the coordinator metadata can carry it. */
  id?: string
  mainSessionID: string
  coordinatorSessionID: string
  goal: string
  brief?: string
  acceptance?: string[]
  isolation?: MissionIsolation
  worktree?: MissionWorktree
}

export const STATES: ReadonlySet<string> = new Set([
  "running",
  "needs-decision",
  "done",
  "failed",
  "stalled",
])

export const DECISION_STATES: ReadonlySet<string> = new Set(["open", "answered", "superseded"])

export const DELIVERY_STATES: ReadonlySet<string> = new Set(["pending", "sending", "delivered"])
