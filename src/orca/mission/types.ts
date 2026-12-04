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
/** Most run ids kept for idempotent incremental summary-fact updates. */
export const MAX_SUMMARY_FACT_RUN_IDS = 64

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

/** Run-verdict histogram, from stored run verdicts only. */
export interface MissionVerdictCounts {
  verified: number
  reviewed: number
  unverified: number
  failed: number
}

/**
 * Summed worker usage and cost, matching the final-usage aggregate. Only
 * complete breakdowns are summed; `unknownBreakdowns` keeps unknown distinct
 * from zero.
 */
export interface MissionUsageFacts {
  workers: number
  knownBreakdowns: number
  unknownBreakdowns: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  /** Omitted when no worker cost resolved; never a fabricated zero. */
  cost?: number
  costKnown: number
  costUnknown: number
  costEstimated: boolean
  costListPrice: boolean
  costSavedCatalog: boolean
}

/** The coordinator's own cost as resolved at final time. */
export interface MissionCoordinatorCostFacts {
  cost?: number
  costSource?: "host" | "estimated"
  costBasis?: "list-price"
  savedCatalog?: boolean
}

/** Worker plus coordinator cost, in the same shape as the summary `total`. */
export interface MissionTotalFacts {
  cost?: number
  includesCoordinator: boolean
  estimated: boolean
  listPrice: boolean
  savedCatalog?: boolean
  partial: boolean
}

/**
 * The collapsed-segment facts every finished mission needs: counts, verdicts
 * and usage/cost totals computed once from a complete ledger read. Persisted
 * on the mission record so `missionList` can show them after a restart without
 * reading the ledger. Every field is optional and means unknown when absent.
 */
export interface MissionSummaryFacts {
  /** When these facts were last computed or incremented. */
  at: number
  /** Worker orders counted across runs; present only after a complete read. */
  workerCount?: number
  /** Runs rooted at the coordinator; present only after a complete read. */
  runCount?: number
  /** A run verdict of `reviewed` was seen. */
  reviewed?: boolean
  verdicts?: MissionVerdictCounts
  usage?: MissionUsageFacts
  coordinator?: MissionCoordinatorCostFacts
  /** Omitted when the combined total is partial (a figure is unknown). */
  total?: MissionTotalFacts
  /** Recent run ids already folded into the counts, for idempotent updates. */
  countedRunIDs?: string[]
  /** Newest run creation time folded into the counts. */
  countedThroughAt?: number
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
  /**
   * Process instance and store generation that hold or sent this nudge, as
   * `instance:generation`. Additive and optional: a legacy record omits it and
   * its nudge is treated as an earlier process's. Persisting the owner keeps a
   * second OpenCode process from releasing a nudge that is still being sent
   * here, and lets startup tell its own nudge from an earlier process's without
   * comparing wall-clock milliseconds.
   */
  nudgeDeliveryOwner?: string
  /** When the in-flight nudge claim was made; bounds a claim orphaned by a dead process. */
  nudgeAttemptAt?: number
  createdAt: number
  updatedAt: number
  revision: number
  /** Times a stalled mission was revived, newest last. Additive, bounded. */
  resumedAt?: number[]
  /** Absent on legacy records means the historical `shared` behaviour. */
  isolation?: MissionIsolation
  /** Present only for a worktree-isolated mission. */
  worktree?: MissionWorktree
  /**
   * Collapsed-segment facts computed from a complete ledger read. Additive and
   * optional: legacy records omit it and are treated as unknown.
   */
  summaryFacts?: MissionSummaryFacts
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
  /** Persisted collapsed-segment facts; absent means unknown. */
  summaryFacts?: MissionSummaryFacts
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
