import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"

import type {
  AnswerDeliveryFields,
  CreateMissionInput,
  DeliveryFields,
  MissionDecision,
  MissionDecisionStatus,
  MissionFinal,
  MissionNotices,
  MissionRecord,
  MissionRef,
  MissionState,
  MissionSummaryFacts,
  MissionTotalFacts,
  MissionUsageFacts,
  MissionVerdictCounts,
  MissionWorktree,
} from "./types.ts"
import {
  COORDINATOR_PREFIX,
  DECISION_STATES,
  INDEX_KEY,
  MAIN_PREFIX,
  MAX_COORDINATOR_MISSES,
  MAX_GOAL,
  MAX_OPTIONS_IN_REF,
  MAX_OPEN_DECISIONS_IN_REF,
  MAX_OPTION,
  MAX_QUESTION,
  MAX_RESUMES,
  MAX_SUMMARY,
  MAX_SUMMARY_FACT_RUN_IDS,
  PROCESS_TOKEN_KEY,
  RECORD_PREFIX,
  SCAN_LIMIT,
  STATES,
} from "./types.ts"
import type { StorageLike } from "../types.ts"
import type { Run } from "../types.ts"
import {
  clip,
  isRecord,
  missionID,
  readDeliveryState,
  stringList,
  withAbort,
} from "./util.ts"

interface SharedStoreState {
  /** Shared by every store instance participating in one plugin process. */
  generation: string
  /** When this process's shared state was created; earlier nudges predate it. */
  createdAt: number
  queues: Map<string, Promise<unknown>>
  /** coordinator session -> mission id, primed at startup, on lookup and on create. */
  coordinators: Map<string, string>
  /** Bounded negative cache for coordinator lookups; cleared when a mission is created. */
  coordinatorMisses: Map<string, true>
  /** Every known mission projection, used for the read-only list fallback. */
  missions: Map<string, MissionRef>
}

/**
 * Process-wide dedupe state.
 *
 * The host may hand each plugin generation a fresh `ctx.storage` wrapper even
 * while both wrappers address the same backing store, so a WeakMap keyed by the
 * wrapper would split the queue/generation and allow double sends. Instead the
 * state is keyed by a process token persisted next to the mission records: two
 * wrappers over one backing map read the same token and therefore share one
 * state. The token is written once, by the first create, never by a read path.
 */
const sharedByToken = new Map<string, SharedStoreState>()
/**
 * Identifies this JavaScript process. Persisted nudge claims carry it so a
 * different process never mistakes a live in-flight nudge for a crash remnant.
 * Injection is only for tests that model a second process.
 */
const PROCESS_INSTANCE = `proc_${randomUUID()}`

export interface MissionStoreOptions {
  /**
   * Process identity used in persisted nudge claims. Defaults to this
   * process's id; tests simulating two processes pass distinct values.
   */
  processInstance?: string
}
/** Serializes the first create across wrappers so exactly one token wins. */
let tokenClaimQueue: Promise<void> = Promise.resolve()
/** Serializes token adoption so two fresh wrappers cannot pick different states. */
let tokenResolveQueue: Promise<void> = Promise.resolve()

function createSharedState(): SharedStoreState {
  return {
    generation: randomUUID(),
    createdAt: Date.now(),
    queues: new Map(),
    coordinators: new Map(),
    coordinatorMisses: new Map(),
    missions: new Map(),
  }
}

/** `instance:generation`, split at the first colon (instance ids never contain one). */
export function nudgeClaimOwner(instance: string, generation: string): string {
  return `${instance}:${generation}`
}

export interface ParsedNudgeClaimOwner {
  instance: string
  generation: string
}

/** Parse a persisted nudge owner; malformed or legacy values are `undefined`. */
export function parseNudgeClaimOwner(value: unknown): ParsedNudgeClaimOwner | undefined {
  if (typeof value !== "string") return undefined
  const index = value.indexOf(":")
  if (index <= 0 || index === value.length - 1) return undefined
  return { instance: value.slice(0, index), generation: value.slice(index + 1) }
}

function readMission(value: unknown): MissionRecord | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== "string" || !value.id.startsWith("mis_")) return undefined
  if (typeof value.mainSessionID !== "string" || value.mainSessionID.length === 0) {
    return undefined
  }
  if (
    typeof value.coordinatorSessionID !== "string" ||
    value.coordinatorSessionID.length === 0
  ) {
    return undefined
  }
  if (typeof value.goal !== "string") return undefined
  if (typeof value.state !== "string" || !STATES.has(value.state)) return undefined

  const decisions: MissionDecision[] = []
  if (Array.isArray(value.decisions)) {
    for (const entry of value.decisions) {
      if (!isRecord(entry)) continue
      if (typeof entry.id !== "string" || typeof entry.question !== "string") continue
      if (typeof entry.status !== "string" || !DECISION_STATES.has(entry.status)) continue
      const delivery = readDeliveryState(entry, "delivery", "delivered") ?? "pending"
      const deliveryAttemptAt =
        typeof entry.deliveryAttemptAt === "number" ? entry.deliveryAttemptAt : undefined
      const deliveryOwner =
        typeof entry.deliveryOwner === "string" ? entry.deliveryOwner : undefined
      const answerDelivery = readDeliveryState(entry, "answerDelivery", "answerDelivered")
      const answerDeliveryAttemptAt =
        typeof entry.answerDeliveryAttemptAt === "number"
          ? entry.answerDeliveryAttemptAt
          : undefined
      const answerDeliveryOwner =
        typeof entry.answerDeliveryOwner === "string" ? entry.answerDeliveryOwner : undefined
      decisions.push({
        id: entry.id,
        question: entry.question,
        options: stringList(entry.options),
        ...(typeof entry.recommendation === "string"
          ? { recommendation: entry.recommendation }
          : {}),
        status: entry.status as MissionDecisionStatus,
        ...(typeof entry.answer === "string" ? { answer: entry.answer } : {}),
        delivery,
        ...(deliveryAttemptAt !== undefined ? { deliveryAttemptAt } : {}),
        ...(deliveryOwner !== undefined ? { deliveryOwner } : {}),
        ...(answerDelivery !== undefined
          ? { answerDelivery }
          : entry.status === "answered"
            ? { answerDelivery: "pending" as const }
            : {}),
        ...(answerDeliveryAttemptAt !== undefined ? { answerDeliveryAttemptAt } : {}),
        ...(answerDeliveryOwner !== undefined ? { answerDeliveryOwner } : {}),
        at: typeof entry.at === "number" ? entry.at : 0,
        ...(typeof entry.answeredAt === "number" ? { answeredAt: entry.answeredAt } : {}),
      })
    }
  }

  let final: MissionFinal | undefined
  if (isRecord(value.final)) {
    const outcome = value.final.outcome
    if (outcome === "verified" || outcome === "unverified" || outcome === "failed") {
      final = {
        outcome,
        summary: typeof value.final.summary === "string" ? value.final.summary : "",
        ...(Array.isArray(value.final.evidence)
          ? { evidence: stringList(value.final.evidence) }
          : {}),
        delivery: readDeliveryState(value.final, "delivery", "delivered") ?? "pending",
        ...(typeof value.final.deliveryAttemptAt === "number"
          ? { deliveryAttemptAt: value.final.deliveryAttemptAt }
          : {}),
        ...(typeof value.final.deliveryOwner === "string"
          ? { deliveryOwner: value.final.deliveryOwner }
          : {}),
        at: typeof value.final.at === "number" ? value.final.at : 0,
      }
    }
  }

  const notices: MissionNotices = {}
  if (isRecord(value.notices)) {
    for (const key of ["stalled", "failed"] as const) {
      const notice = value.notices[key]
      if (!isRecord(notice)) continue
      notices[key] = {
        at: typeof notice.at === "number" ? notice.at : 0,
        delivery: readDeliveryState(notice, "delivery", "delivered") ?? "pending",
        ...(typeof notice.deliveryAttemptAt === "number"
          ? { deliveryAttemptAt: notice.deliveryAttemptAt }
          : {}),
        ...(typeof notice.deliveryOwner === "string"
          ? { deliveryOwner: notice.deliveryOwner }
          : {}),
        ...(typeof notice.reason === "string" ? { reason: notice.reason } : {}),
      }
    }
  }

  const worktree = readWorktree(value.worktree)
  const summaryFacts = readSummaryFacts(value.summaryFacts)

  return {
    id: value.id,
    mainSessionID: value.mainSessionID,
    coordinatorSessionID: value.coordinatorSessionID,
    goal: value.goal,
    ...(typeof value.brief === "string" ? { brief: value.brief } : {}),
    ...(Array.isArray(value.acceptance) ? { acceptance: stringList(value.acceptance) } : {}),
    state: value.state as MissionState,
    decisions,
    ...(final !== undefined ? { final } : {}),
    notices,
    ...(typeof value.nudgedAt === "number" ? { nudgedAt: value.nudgedAt } : {}),
    ...(value.nudgeDelivery === "pending" || value.nudgeDelivery === "sent"
      ? { nudgeDelivery: value.nudgeDelivery }
      : typeof value.nudgedAt === "number"
        ? { nudgeDelivery: "sent" as const }
        : {}),
    ...(typeof value.nudgeDeliveryOwner === "string"
      ? { nudgeDeliveryOwner: value.nudgeDeliveryOwner }
      : {}),
    ...(typeof value.nudgeAttemptAt === "number" && Number.isFinite(value.nudgeAttemptAt)
      ? { nudgeAttemptAt: value.nudgeAttemptAt }
      : {}),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    revision: typeof value.revision === "number" ? value.revision : 0,
    ...(Array.isArray(value.resumedAt)
      ? {
          resumedAt: value.resumedAt.filter(
            (entry): entry is number =>
              typeof entry === "number" && Number.isFinite(entry) && entry >= 0,
          ).slice(-MAX_RESUMES),
        }
      : {}),
    ...(value.isolation === "worktree" || value.isolation === "shared"
      ? { isolation: value.isolation }
      : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(summaryFacts !== undefined ? { summaryFacts } : {}),
  }
}

/** Parse an optional worktree record, tolerating absent/malformed legacy data. */
function readWorktree(value: unknown): MissionWorktree | undefined {  if (!isRecord(value)) return undefined
  if (
    typeof value.directory !== "string" ||
    !isAbsolute(value.directory) ||
    typeof value.branch !== "string" ||
    value.branch.trim().length === 0 ||
    typeof value.baseHead !== "string" ||
    !/^[0-9a-f]{40,64}$/i.test(value.baseHead)
  ) {
    return undefined
  }
  if (
    value.baseDirectory !== undefined &&
    (typeof value.baseDirectory !== "string" || !isAbsolute(value.baseDirectory))
  ) {
    return undefined
  }
  return {
    directory: value.directory,
    branch: value.branch,
    ...(typeof value.baseDirectory === "string"
      ? { baseDirectory: value.baseDirectory }
      : {}),
    ...(typeof value.baseBranch === "string" && value.baseBranch.length > 0
      ? { baseBranch: value.baseBranch }
      : {}),
    baseHead: value.baseHead,
  }
}

function readCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function readVerdictCounts(value: unknown): MissionVerdictCounts | undefined {
  if (!isRecord(value)) return undefined
  const verified = readCount(value.verified)
  const reviewed = readCount(value.reviewed)
  const unverified = readCount(value.unverified)
  const failed = readCount(value.failed)
  if (
    verified === undefined ||
    reviewed === undefined ||
    unverified === undefined ||
    failed === undefined
  ) {
    return undefined
  }
  return { verified, reviewed, unverified, failed }
}

function readUsageFacts(value: unknown): MissionUsageFacts | undefined {
  if (!isRecord(value)) return undefined
  const workers = readCount(value.workers)
  const knownBreakdowns = readCount(value.knownBreakdowns)
  const unknownBreakdowns = readCount(value.unknownBreakdowns)
  const input = readCount(value.input)
  const output = readCount(value.output)
  const reasoning = readCount(value.reasoning)
  const cacheRead = readCount(value.cacheRead)
  const cacheWrite = readCount(value.cacheWrite)
  const costKnown = readCount(value.costKnown)
  const costUnknown = readCount(value.costUnknown)
  const costEstimated = readBoolean(value.costEstimated)
  const costListPrice = readBoolean(value.costListPrice)
  const costSavedCatalog = readBoolean(value.costSavedCatalog)
  if (
    workers === undefined ||
    knownBreakdowns === undefined ||
    unknownBreakdowns === undefined ||
    input === undefined ||
    output === undefined ||
    reasoning === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    costKnown === undefined ||
    costUnknown === undefined ||
    costEstimated === undefined ||
    costListPrice === undefined ||
    costSavedCatalog === undefined
  ) {
    return undefined
  }
  const cost = readCount(value.cost)
  return {
    workers,
    knownBreakdowns,
    unknownBreakdowns,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    ...(cost !== undefined ? { cost } : {}),
    costKnown,
    costUnknown,
    costEstimated,
    costListPrice,
    costSavedCatalog,
  }
}

function readCoordinatorFacts(value: unknown): MissionSummaryFacts["coordinator"] | undefined {
  if (!isRecord(value)) return undefined
  const cost = readCount(value.cost)
  const costSource =
    value.costSource === "host" || value.costSource === "estimated" ? value.costSource : undefined
  const costBasis = value.costBasis === "list-price" ? "list-price" : undefined
  const savedCatalog = readBoolean(value.savedCatalog)
  if (
    cost === undefined &&
    costSource === undefined &&
    costBasis === undefined &&
    savedCatalog === undefined
  ) {
    return undefined
  }
  return {
    ...(cost !== undefined ? { cost } : {}),
    ...(costSource !== undefined ? { costSource } : {}),
    ...(costBasis !== undefined ? { costBasis } : {}),
    ...(savedCatalog !== undefined ? { savedCatalog } : {}),
  }
}

function readTotalFacts(value: unknown): MissionTotalFacts | undefined {
  if (!isRecord(value)) return undefined
  const includesCoordinator = readBoolean(value.includesCoordinator)
  const estimated = readBoolean(value.estimated)
  const listPrice = readBoolean(value.listPrice)
  const partial = readBoolean(value.partial)
  if (
    includesCoordinator === undefined ||
    estimated === undefined ||
    listPrice === undefined ||
    partial === undefined
  ) {
    return undefined
  }
  // A present-but-malformed cost would turn a known total into a misleading
  // "cost unknown, not partial"; drop the whole total instead.
  if (value.cost !== undefined && readCount(value.cost) === undefined) return undefined
  const cost = readCount(value.cost)
  const savedCatalog = readBoolean(value.savedCatalog)
  return {
    ...(cost !== undefined ? { cost } : {}),
    includesCoordinator,
    estimated,
    listPrice,
    ...(savedCatalog !== undefined ? { savedCatalog } : {}),
    partial,
  }
}

/**
 * Parse persisted summary facts. Malformed values are ignored field by field
 * (treated as unknown), never trusted or zero-filled; a facts object without a
 * valid timestamp is discarded as a whole.
 */
function readSummaryFacts(value: unknown): MissionSummaryFacts | undefined {
  if (!isRecord(value)) return undefined
  const at = readCount(value.at)
  if (at === undefined) return undefined
  const reviewed = readBoolean(value.reviewed)
  const verdicts = readVerdictCounts(value.verdicts)
  const usage = readUsageFacts(value.usage)
  const coordinator = readCoordinatorFacts(value.coordinator)
  const total = readTotalFacts(value.total)
  const countedRunIDs = Array.isArray(value.countedRunIDs)
    ? value.countedRunIDs
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        .slice(-MAX_SUMMARY_FACT_RUN_IDS)
    : undefined
  const workerCount = readCount(value.workerCount)
  const runCount = readCount(value.runCount)
  const countedThroughAt = readCount(value.countedThroughAt)
  return {
    at,
    ...(workerCount !== undefined ? { workerCount } : {}),
    ...(runCount !== undefined ? { runCount } : {}),
    ...(reviewed !== undefined ? { reviewed } : {}),
    ...(verdicts !== undefined ? { verdicts } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(coordinator !== undefined ? { coordinator } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(countedRunIDs !== undefined && countedRunIDs.length > 0 ? { countedRunIDs } : {}),
    ...(countedThroughAt !== undefined ? { countedThroughAt } : {}),
  }
}

/** Small, stable-shape facts objects; JSON equality is exact and cheap here. */
function factsEqual(left: MissionSummaryFacts | undefined, right: MissionSummaryFacts): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right)
}

/** Scan values may be JSON-serialized strings in some hosts; parse like `read`. */
function readScannedMission(value: unknown): MissionRecord | undefined {  if (typeof value === "string") {
    try {
      return readMission(JSON.parse(value))
    } catch {
      return undefined
    }
  }
  return readMission(value)
}

function toRef(mission: MissionRecord): MissionRef {
  const openDecisions = mission.decisions
    .filter((decision) => decision.status === "open")
    .slice(0, MAX_OPEN_DECISIONS_IN_REF)
    .map((decision) => ({
      id: decision.id,
      question: clip(decision.question, MAX_QUESTION),
      options: decision.options
        .slice(0, MAX_OPTIONS_IN_REF)
        .map((option) => clip(option, MAX_OPTION)),
      ...(decision.recommendation !== undefined
        ? { recommendation: clip(decision.recommendation, MAX_OPTION) }
        : {}),
    }))
  const openDecisionCount = mission.decisions.filter(
    (decision) => decision.status === "open",
  ).length
  return {
    id: mission.id,
    mainSessionID: mission.mainSessionID,
    coordinatorSessionID: mission.coordinatorSessionID,
    state: mission.state,
    goal: clip(mission.goal, MAX_GOAL),
    createdAt: mission.createdAt,
    updatedAt: mission.updatedAt,
    revision: mission.revision,
    ...(openDecisions.length > 0 ? { openDecisions } : {}),
    ...(openDecisionCount > 0 ? { openDecisionCount } : {}),
    ...(mission.final !== undefined
      ? {
          final: {
            outcome: mission.final.outcome,
            summary: clip(mission.final.summary, MAX_SUMMARY),
            at: mission.final.at,
          },
        }
      : {}),
    ...(mission.isolation !== undefined ? { isolation: mission.isolation } : {}),
    ...(mission.worktree !== undefined
      ? {
          worktree: {
            directory: mission.worktree.directory,
            branch: mission.worktree.branch,
            ...(mission.worktree.baseDirectory !== undefined
              ? { baseDirectory: mission.worktree.baseDirectory }
              : {}),
            ...(mission.worktree.baseBranch !== undefined
              ? { baseBranch: mission.worktree.baseBranch }
              : {}),
          },
        }
      : {}),
    ...(mission.summaryFacts !== undefined
      ? { summaryFacts: structuredClone(mission.summaryFacts) }
      : {}),
  }
}

/**
 * Claim one delivery attempt. A `sending` state owned by this same store
 * generation is an in-flight send and stays single-flight; a `sending` state
 * left by another generation is a crash remnant and may be taken over.
 */
export function claimDelivery(target: DeliveryFields, generation: string): boolean {
  const state = target.delivery ?? "pending"
  if (state === "delivered") return false
  if (state === "sending" && target.deliveryOwner === generation) return false
  target.delivery = "sending"
  target.deliveryOwner = generation
  target.deliveryAttemptAt = Date.now()
  return true
}

export function settleDelivery(target: DeliveryFields, state: "pending" | "delivered"): void {
  target.delivery = state
  target.deliveryOwner = undefined
}

export function claimAnswerDelivery(target: AnswerDeliveryFields, generation: string): boolean {
  const state = target.answerDelivery ?? "pending"
  if (state === "delivered") return false
  if (state === "sending" && target.answerDeliveryOwner === generation) return false
  target.answerDelivery = "sending"
  target.answerDeliveryOwner = generation
  target.answerDeliveryAttemptAt = Date.now()
  return true
}

export function settleAnswerDelivery(
  target: AnswerDeliveryFields,
  state: "pending" | "delivered",
): void {
  target.answerDelivery = state
  target.answerDeliveryOwner = undefined
}

function recordKey(id: string): string {
  return `${RECORD_PREFIX}${id}`
}

function coordinatorKey(sessionID: string): string {
  return `${COORDINATOR_PREFIX}${sessionID}`
}

function mainKey(sessionID: string): string {
  return `${MAIN_PREFIX}${sessionID}`
}

function readIDs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

/**
 * The mission store. Reads and writes are intentionally blunt: mission records
 * are small and only touched at lifecycle boundaries. All delivery claims run
 * inside the process-global per-mission queue, so concurrent callers (including
 * two plugin generations in one process) cannot both observe a claimable
 * delivery. Delivery is at-least-once: `delivered` is persisted only after the
 * host enqueue resolves, and a claim left `sending` by a process that crashed is
 * reclaimed by the next process's reconciliation.
 */
export class MissionStoreCore {
  private readonly storage: StorageLike
  private readonly onChange?: (mission: MissionRecord) => void
  /** This JavaScript process, as persisted in nudge claims. */
  readonly processInstance: string
  protected shared: SharedStoreState
  private sharedResolved = false
  private sharedResolving?: Promise<void>
  private tokenClaimed = false

  constructor(
    storage: StorageLike,
    onChange?: (mission: MissionRecord) => void,
    options?: MissionStoreOptions,
  ) {
    this.storage = storage
    this.onChange = onChange
    this.processInstance = options?.processInstance ?? PROCESS_INSTANCE
    // Provisional state: adopted by the process token on first use, so two
    // wrappers over one backing store converge on the same queues/generation.
    this.shared = createSharedState()
  }

  protected get generation(): string {
    return this.shared.generation
  }

  /** When this process's shared state was created. */
  get storeCreatedAt(): number {
    return this.shared.createdAt
  }

  /**
   * Resolve the process token lazily. Read-only callers never write: if no
   * token exists yet, they keep their provisional state. The first create
   * claims the token instead (below), so guardrail/status reads stay read-only.
   */
  protected async ensureShared(): Promise<void> {
    if (this.sharedResolved) return
    if (!this.sharedResolving) this.sharedResolving = this.resolveShared()
    await this.sharedResolving
  }

  private async resolveShared(): Promise<void> {
    let release!: () => void
    const previous = tokenResolveQueue
    tokenResolveQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      let token: string | undefined
      try {
        const stored = await this.read<unknown>(PROCESS_TOKEN_KEY)
        if (typeof stored === "string" && stored.length > 0) token = stored
      } catch {
        // A storage read failure keeps the provisional process-local state.
      }
      if (token !== undefined) {
        const existing = sharedByToken.get(token)
        if (existing) {
          this.shared = existing
        } else {
          sharedByToken.set(token, this.shared)
        }
        this.tokenClaimed = true
      }
      this.sharedResolved = true
    } finally {
      release()
    }
  }

  /**
   * Claim (or adopt) the process token before the first mission write. A real
   * restart finds the stored token and joins the matching module state; a fresh
   * store writes one token so every later wrapper shares this state.
   */
  private async claimProcessToken(): Promise<void> {
    await this.ensureShared()
    if (this.tokenClaimed) return
    let release!: () => void
    const previous = tokenClaimQueue
    tokenClaimQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      let token: string | undefined
      try {
        const stored = await this.read<unknown>(PROCESS_TOKEN_KEY)
        if (typeof stored === "string" && stored.length > 0) token = stored
      } catch {
        // Fall through to a fresh token; create still needs a durable record.
      }
      if (token === undefined) {
        token = `proc_${randomUUID()}`
        try {
          await this.storage.set(PROCESS_TOKEN_KEY, token)
        } catch {
          // The in-memory state still dedupes every store in this process.
        }
        sharedByToken.set(token, this.shared)
      } else {
        const existing = sharedByToken.get(token)
        if (existing) this.shared = existing
        else sharedByToken.set(token, this.shared)
      }
      this.tokenClaimed = true
    } finally {
      release()
    }
  }

  /** Storage may hand back JSON-serialized values; tolerate both shapes. */
  private async read<T>(key: string): Promise<T | undefined> {
    const raw = await this.storage.get(key)
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw) as T
      } catch {
        return raw as unknown as T
      }
    }
    return raw as T
  }

  private remember(mission: MissionRecord): void {
    this.shared.missions.set(mission.id, toRef(mission))
    this.shared.coordinatorMisses.delete(mission.coordinatorSessionID)
    if (!this.shared.coordinators.has(mission.coordinatorSessionID)) {
      this.shared.coordinators.set(mission.coordinatorSessionID, mission.id)
    }
  }

  /**
   * Persist one mutated record and notify the process observer. The observer is
   * presentation only: a throwing or slow callback must never fail the mutation,
   * so it runs after the durable write and its errors are swallowed.
   */
  protected async persistRecord(id: string, mission: MissionRecord): Promise<void> {
    await this.storage.set(recordKey(id), mission)
    this.remember(mission)
    this.announce(mission)
  }

  /** Best-effort change notification for the read-model event stream. */
  private announce(mission: MissionRecord): void {
    if (!this.onChange) return
    try {
      this.onChange(mission)
    } catch {
      // A presentation observer must never fail a mission mutation.
    }
  }

  private rememberCoordinatorMiss(sessionID: string): void {
    if (this.shared.coordinatorMisses.has(sessionID)) return
    this.shared.coordinatorMisses.set(sessionID, true)
    while (this.shared.coordinatorMisses.size > MAX_COORDINATOR_MISSES) {
      const oldest = this.shared.coordinatorMisses.keys().next().value
      if (oldest === undefined) break
      this.shared.coordinatorMisses.delete(oldest)
    }
  }

  async create(input: CreateMissionInput): Promise<MissionRecord> {
    await this.claimProcessToken()
    const now = Date.now()
    const mission: MissionRecord = {
      id: input.id ?? missionID(),
      mainSessionID: input.mainSessionID,
      coordinatorSessionID: input.coordinatorSessionID,
      goal: input.goal,
      ...(input.brief !== undefined ? { brief: input.brief } : {}),
      ...(input.acceptance !== undefined && input.acceptance.length > 0
        ? { acceptance: [...input.acceptance] }
        : {}),
      ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      ...(input.worktree !== undefined ? { worktree: { ...input.worktree } } : {}),
      state: "running",
      decisions: [],
      notices: {},
      createdAt: now,
      updatedAt: now,
      revision: 0,
    }

    // The coordinator binding is the uniqueness key, so binding and record are
    // written under that key's queue first. Index updates then run on the same
    // shared keys `repairIndexes` uses, so two parallel delegates cannot
    // read-modify-write the main or global index and lose one entry. A failure
    // after the record but before an index is repaired at next startup.
    await this.enqueue(`coord:${mission.coordinatorSessionID}`, async () => {
      const bound = await this.read<unknown>(coordinatorKey(mission.coordinatorSessionID))
      if (typeof bound === "string" && bound.length > 0) {
        const other = await this.get(bound)
        if (other && other.coordinatorSessionID === mission.coordinatorSessionID) {
          throw new Error(
            `A coordinator session is already bound to mission ${other.id}.`,
          )
        }
      }
      const known = this.shared.coordinators.get(mission.coordinatorSessionID)
      if (known !== undefined && known !== mission.id) {
        throw new Error(`A coordinator session is already bound to mission ${known}.`)
      }

      await this.storage.set(coordinatorKey(mission.coordinatorSessionID), mission.id)
      await this.storage.set(recordKey(mission.id), mission)
    })
    await this.enqueue(mainKey(mission.mainSessionID), async () => {
      const ids = readIDs(await this.read(mainKey(mission.mainSessionID)))
      if (!ids.includes(mission.id)) {
        await this.storage.set(mainKey(mission.mainSessionID), [...ids, mission.id])
      }
    })
    await this.enqueue("mission-index", async () => {
      const ids = readIDs(await this.read(INDEX_KEY))
      if (!ids.includes(mission.id)) {
        await this.storage.set(INDEX_KEY, [...ids, mission.id])
      }
    })
    this.remember(mission)
    this.announce(mission)
    return mission
  }

  async get(id: string): Promise<MissionRecord | undefined> {
    return readMission(await this.read(recordKey(id)))
  }

  /**
   * Read-only and cheap in the steady state. The coordinator map is primed by
   * startup reconciliation and by every create. On a map miss this performs at
   * most one keyed read of that coordinator's index key (never a scan) and
   * caches both hits and misses, so repeated unknown-session idles stay
   * zero-read. It never writes.
   */
  async findByCoordinator(
    sessionID: string,
    options?: { fresh?: boolean },
  ): Promise<MissionRef | undefined> {
    await this.ensureShared()
    const cached = this.shared.coordinators.get(sessionID)
    if (cached !== undefined) {
      const mission = await this.get(cached)
      if (mission && mission.coordinatorSessionID === sessionID) return toRef(mission)
      // A stale in-memory binding is not a hit; drop it and try one keyed read.
      this.shared.coordinators.delete(sessionID)
    }
    // A caller that knows the map may simply be cold (`fresh`) must not accept
    // a negative cache entry written before the mission existed.
    if (!options?.fresh && this.shared.coordinatorMisses.has(sessionID)) return undefined
    let bound: unknown
    try {
      bound = await this.read<unknown>(coordinatorKey(sessionID))
    } catch {
      return undefined
    }
    if (typeof bound === "string" && bound.length > 0) {
      const mission = await this.get(bound)
      if (mission && mission.coordinatorSessionID === sessionID) {
        this.shared.coordinators.set(sessionID, mission.id)
        this.shared.coordinatorMisses.delete(sessionID)
        return toRef(mission)
      }
    }
    if (!options?.fresh) this.rememberCoordinatorMiss(sessionID)
    return undefined
  }

  /** Cheap in-memory coordinator check for read-only consumers (summary). */
  isCoordinatorSession(sessionID: string): boolean {
    return this.shared.coordinators.has(sessionID)
  }

  /**
   * The cheap part of a main-session listing: the persisted index plus the refs
   * this process already knows. No mission body is opened and nothing is
   * written, so a caller can bound its own body reads.
   */
  async listMainIndex(mainSessionID: string): Promise<{
    ids: string[]
    refs: MissionRef[]
  }> {
    await this.ensureShared()
    let ids: string[] = []
    try {
      ids = readIDs(await this.read(mainKey(mainSessionID)))
    } catch {
      ids = []
    }
    const refs = [...this.shared.missions.values()].filter(
      (ref) => ref.mainSessionID === mainSessionID,
    )
    return { ids, refs }
  }

  /**
   * Read-only; merges the persisted main index with every mission this process
   * already knows, so an index written before the serialization fix (or one
   * lost to an overlapping generation) still lists both missions.
   */
  async listByMain(mainSessionID: string): Promise<MissionRef[]> {
    await this.ensureShared()
    const byID = new Map<string, MissionRecord>()
    let ids: string[] = []
    try {
      ids = readIDs(await this.read(mainKey(mainSessionID)))
    } catch {
      ids = []
    }
    for (const id of ids) {
      try {
        const mission = await this.get(id)
        if (mission?.mainSessionID === mainSessionID) byID.set(mission.id, mission)
      } catch {
        // One unreadable index entry must not hide the others.
      }
    }
    for (const ref of this.shared.missions.values()) {
      if (ref.mainSessionID !== mainSessionID || byID.has(ref.id)) continue
      try {
        const mission = await this.get(ref.id)
        if (mission?.mainSessionID === mainSessionID) byID.set(mission.id, mission)
      } catch {
        // Keep the persisted results already collected.
      }
    }
    const missions = [...byID.values()].sort(
      (left, right) => right.updatedAt - left.updatedAt,
    )
    return missions.map(toRef)
  }

  /** Every persisted mission, indexed first and scan-recovered after a crash. */
  async listAll(signal?: AbortSignal): Promise<MissionRecord[]> {
    await this.ensureShared()
    const byID = new Map<string, MissionRecord>()
    let ids: string[] = []
    try {
      ids = readIDs(
        await (signal ? withAbort(this.read(INDEX_KEY), signal) : this.read(INDEX_KEY)),
      )
    } catch {
      ids = []
    }
    for (const id of ids) {
      if (signal?.aborted) break
      try {
        const mission = signal
          ? await withAbort(this.get(id), signal)
          : await this.get(id)
        if (mission) byID.set(mission.id, mission)
      } catch {
        // A corrupt or deleted record cannot abort reconciliation for the rest.
      }
    }

    if (!signal?.aborted && typeof this.storage.scan === "function") {
      let after: string | undefined
      for (;;) {
        if (signal?.aborted) break
        let page: { entries: readonly { key: string; value: unknown }[]; next?: string }
        try {
          page = await withAbort(
            this.storage.scan({
              prefix: RECORD_PREFIX,
              ...(after !== undefined ? { after } : {}),
              limit: SCAN_LIMIT,
            }),
            signal,
          )
        } catch {
          // Stop paging on an unreadable page, but keep every record read so far.
          break
        }
        for (const entry of page.entries) {
          try {
            const mission = readScannedMission(entry.value)
            if (mission) byID.set(mission.id, mission)
          } catch {
            // One corrupt value is skipped; the page and the rest still apply.
          }
        }
        if (page.next === undefined) break
        after = page.next
      }
    }

    const missions = [...byID.values()].sort((left, right) => right.updatedAt - left.updatedAt)
    for (const mission of missions) this.remember(mission)
    return missions
  }

  async update(
    id: string,
    mutate: (mission: MissionRecord) => void,
  ): Promise<MissionRecord | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      mutate(mission)
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return mission
    })
  }

  /**
   * Persist collapsed-segment facts without changing the record's meaning:
   * `updatedAt` and `revision` are deliberately untouched, so a backfill can
   * never reorder the list or invalidate a revision-keyed cache. No change
   * notification is emitted for the same reason; the facts ride along on the
   * next list/detail read. An identical write is skipped.
   */
  async recordSummaryFacts(id: string, facts: MissionSummaryFacts): Promise<boolean> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return false
      if (factsEqual(mission.summaryFacts, facts)) return false
      mission.summaryFacts = structuredClone(facts)
      await this.persistFacts(id, mission)
      return true
    })
  }

  /**
   * Fold one newly created run into a mission's persisted counts. Idempotent
   * per run id and cheaper than a ledger reread; a record without persisted
   * counts is left alone (unknown stays unknown until a complete read).
   */
  async noteRunForSummary(id: string, run: Run): Promise<boolean> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      const facts = mission?.summaryFacts
      if (!mission || !facts) return false
      if (run.rootSessionID !== mission.coordinatorSessionID) return false
      if (facts.runCount === undefined && facts.workerCount === undefined) return false
      if (facts.countedThroughAt !== undefined && run.createdAt < facts.countedThroughAt) {
        return false
      }
      const counted = facts.countedRunIDs ?? []
      if (counted.includes(run.id)) return false
      const next: MissionSummaryFacts = { ...facts }
      if (next.runCount !== undefined) next.runCount += 1
      if (next.workerCount !== undefined) {
        next.workerCount += Array.isArray(run.orders) ? run.orders.length : 0
      }
      next.countedRunIDs = [...counted, run.id].slice(-MAX_SUMMARY_FACT_RUN_IDS)
      next.countedThroughAt = Math.max(facts.countedThroughAt ?? 0, run.createdAt)
      next.at = Date.now()
      mission.summaryFacts = next
      await this.persistFacts(id, mission)
      return true
    })
  }

  /** Quiet fact write: durable and visible to refs, but no revision/announce. */
  private async persistFacts(id: string, mission: MissionRecord): Promise<void> {
    await this.storage.set(recordKey(id), mission)
    this.remember(mission)
  }
  /**
   * Repair missing derived indexes for a record found by scanning. Startup only:
   * never called from the read path. An existing coordinator binding that names
   * another valid mission is preserved, never overwritten.
   */
  async repairIndexes(mission: MissionRecord, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    await this.enqueue(`coord:${mission.coordinatorSessionID}`, async () => {
      if (signal?.aborted) return
      const current = await this.read<unknown>(coordinatorKey(mission.coordinatorSessionID))
      if (typeof current === "string" && current !== mission.id) {
        const other = await this.get(current)
        if (other && other.coordinatorSessionID === mission.coordinatorSessionID) return
      }
      if (current !== mission.id) {
        await this.storage.set(coordinatorKey(mission.coordinatorSessionID), mission.id)
      }
      if (!this.shared.coordinators.has(mission.coordinatorSessionID)) {
        this.shared.coordinators.set(mission.coordinatorSessionID, mission.id)
      }
    })
    await this.enqueue(mainKey(mission.mainSessionID), async () => {
      if (signal?.aborted) return
      const ids = readIDs(await this.read(mainKey(mission.mainSessionID)))
      if (!ids.includes(mission.id)) {
        await this.storage.set(mainKey(mission.mainSessionID), [...ids, mission.id])
      }
    })
    await this.enqueue("mission-index", async () => {
      if (signal?.aborted) return
      const ids = readIDs(await this.read(INDEX_KEY))
      if (!ids.includes(mission.id)) {
        await this.storage.set(INDEX_KEY, [...ids, mission.id])
      }
    })
  }

  protected async enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    // Every mutation joins (and, on a fresh store, claims) the process token,
    // so a wrapper created before the token existed cannot keep a split queue.
    await this.claimProcessToken()
    const previous = this.shared.queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.shared.queues.set(key, tail)
    // Drop settled tails so the shared map does not grow without bound.
    void tail.then(() => {
      if (this.shared.queues.get(key) === tail) this.shared.queues.delete(key)
    })
    return next
  }
}
