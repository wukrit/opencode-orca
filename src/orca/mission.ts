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

import { randomUUID } from "node:crypto"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import { emitDiagnostic } from "./diagnostics.ts"
import { buildFinalUsage } from "./final-usage.ts"
import type { LedgerStore, StorageLike } from "./types.ts"
import { currentTreeFingerprint } from "./verify.ts"

const RECORD_PREFIX = "orca/mission/rec/"
const INDEX_KEY = "orca/mission/index"
const COORDINATOR_PREFIX = "orca/mission/coord/"
const MAIN_PREFIX = "orca/mission/main/"
const PROCESS_TOKEN_KEY = "orca/mission/process"
const SCAN_LIMIT = 100
const MAX_COORDINATOR_MISSES = 500
const MAX_VERIFIED_RUNS = 20
const STOP_TIMEOUT_MS = 3_000
const MAX_TEXT = 8_000
const MAX_SUMMARY = 4_000
const MAX_MESSAGE = 6_000
const MAX_GOAL = 500
const MAX_QUESTION = 600
const MAX_OPTION = 300
const MAX_EVIDENCE = 8
const MAX_EVIDENCE_ITEM = 300
const MAX_OPEN_DECISIONS_IN_REF = 5
const MAX_OPTIONS_IN_REF = 5
/** Most revival timestamps kept on a mission record. */
const MAX_RESUMES = 20
const COORDINATOR_AGENT_ID = "orca-coordinator"

export type MissionState = "running" | "needs-decision" | "done" | "failed" | "stalled"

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

interface DeliveryFields {
  delivery?: MissionDeliveryStatus
  deliveryAttemptAt?: number
  /** Store generation that holds the in-flight claim; absent on legacy records. */
  deliveryOwner?: string
}

interface AnswerDeliveryFields {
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
}

export interface MissionRef {
  id: string
  mainSessionID: string
  coordinatorSessionID: string
  state: MissionState
  goal: string
  updatedAt: number
  /** Bounded projection for authority/status; never the full decision list. */
  openDecisions?: Array<{
    id: string
    question: string
    options: string[]
    recommendation?: string
  }>
  /** Exact number of open decisions, even when `openDecisions` is capped. */
  openDecisionCount?: number
  final?: { outcome: string; summary: string }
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

interface CreateMissionInput {
  /** Optional caller-generated id, so the coordinator metadata can carry it. */
  id?: string
  mainSessionID: string
  coordinatorSessionID: string
  goal: string
  brief?: string
  acceptance?: string[]
}

const STATES: ReadonlySet<string> = new Set([
  "running",
  "needs-decision",
  "done",
  "failed",
  "stalled",
])

const DECISION_STATES: ReadonlySet<string> = new Set(["open", "answered", "superseded"])

const DELIVERY_STATES: ReadonlySet<string> = new Set(["pending", "sending", "delivered"])

interface SharedStoreState {
  /** Shared by every store instance participating in one plugin process. */
  generation: string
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
/** Serializes the first create across wrappers so exactly one token wins. */
let tokenClaimQueue: Promise<void> = Promise.resolve()
/** Serializes token adoption so two fresh wrappers cannot pick different states. */
let tokenResolveQueue: Promise<void> = Promise.resolve()

function createSharedState(): SharedStoreState {
  return {
    generation: randomUUID(),
    queues: new Map(),
    coordinators: new Map(),
    coordinatorMisses: new Map(),
    missions: new Map(),
  }
}

/**
 * Read an explicit delivery state, falling back to the legacy boolean. A
 * record written by an older process has `delivered: true|false` but no
 * `delivery` field, so migration happens on read without a rewrite.
 */
function readDeliveryState(
  value: Record<string, unknown>,
  key: string,
  legacyKey?: string,
): MissionDeliveryStatus | undefined {
  const raw = value[key]
  if (typeof raw === "string" && DELIVERY_STATES.has(raw)) {
    return raw as MissionDeliveryStatus
  }
  if (legacyKey !== undefined) {
    if (value[legacyKey] === true) return "delivered"
    if (value[legacyKey] === false) return "pending"
  }
  return undefined
}

function missionID(): string {
  return `mis_${randomUUID().replaceAll("-", "")}`
}

function decisionID(): string {
  return `dec_${randomUUID().replaceAll("-", "")}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function clip(value: string, max: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`
}

function nonEmpty(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, max)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    const text = nonEmpty(entry)
    if (text !== undefined && !out.includes(text)) out.push(text)
  }
  return out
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
  }
}

/** Scan values may be JSON-serialized strings in some hosts; parse like `read`. */
function readScannedMission(value: unknown): MissionRecord | undefined {
  if (typeof value === "string") {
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
    updatedAt: mission.updatedAt,
    ...(openDecisions.length > 0 ? { openDecisions } : {}),
    ...(openDecisionCount > 0 ? { openDecisionCount } : {}),
    ...(mission.final !== undefined
      ? { final: { outcome: mission.final.outcome, summary: clip(mission.final.summary, MAX_SUMMARY) } }
      : {}),
  }
}

/**
 * Claim one delivery attempt. A `sending` state owned by this same store
 * generation is an in-flight send and stays single-flight; a `sending` state
 * left by another generation is a crash remnant and may be taken over.
 */
function claimDelivery(target: DeliveryFields, generation: string): boolean {
  const state = target.delivery ?? "pending"
  if (state === "delivered") return false
  if (state === "sending" && target.deliveryOwner === generation) return false
  target.delivery = "sending"
  target.deliveryOwner = generation
  target.deliveryAttemptAt = Date.now()
  return true
}

function settleDelivery(target: DeliveryFields, state: "pending" | "delivered"): void {
  target.delivery = state
  target.deliveryOwner = undefined
}

function claimAnswerDelivery(target: AnswerDeliveryFields, generation: string): boolean {
  const state = target.answerDelivery ?? "pending"
  if (state === "delivered") return false
  if (state === "sending" && target.answerDeliveryOwner === generation) return false
  target.answerDelivery = "sending"
  target.answerDeliveryOwner = generation
  target.answerDeliveryAttemptAt = Date.now()
  return true
}

function settleAnswerDelivery(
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function abortError(): Error {
  const error = new Error("Mission work aborted")
  error.name = "AbortError"
  return error
}

/** Reject when the signal aborts, even if the underlying storage call never settles. */
function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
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
export class MissionStore implements MissionLookup {
  private readonly storage: StorageLike
  private readonly onChange?: (mission: MissionRecord) => void
  private shared: SharedStoreState
  private sharedResolved = false
  private sharedResolving?: Promise<void>
  private tokenClaimed = false

  constructor(storage: StorageLike, onChange?: (mission: MissionRecord) => void) {
    this.storage = storage
    this.onChange = onChange
    // Provisional state: adopted by the process token on first use, so two
    // wrappers over one backing store converge on the same queues/generation.
    this.shared = createSharedState()
  }

  private get generation(): string {
    return this.shared.generation
  }

  /**
   * Resolve the process token lazily. Read-only callers never write: if no
   * token exists yet, they keep their provisional state. The first create
   * claims the token instead (below), so guardrail/status reads stay read-only.
   */
  private async ensureShared(): Promise<void> {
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
  private async persistRecord(id: string, mission: MissionRecord): Promise<void> {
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

  /** Any accepted escalation or answer clears a pending nudge and revives a stall. */
  private progress(mission: MissionRecord): boolean {
    let changed = false
    if (mission.nudgedAt !== undefined || mission.nudgeDelivery !== undefined) {
      mission.nudgedAt = undefined
      mission.nudgeDelivery = undefined
      changed = true
    }
    if (mission.state === "stalled") {
      mission.state = "running"
      mission.resumedAt = [...(mission.resumedAt ?? []), Date.now()].slice(-MAX_RESUMES)
      // A revival answers the stall: an undelivered notice must never arrive
      // after the coordinator is working again.
      const stalled = mission.notices.stalled
      if (stalled !== undefined && stalled.delivery !== "delivered") {
        settleDelivery(stalled, "delivered")
      }
      changed = true
    }
    return changed
  }

  /**
   * Persist a decision. An identical question that is still open is the same
   * decision, not a new one; this is what makes a retried escalate call quiet.
   * A final (or a failed mission) closes the door on new decisions.
   */
  async addDecision(
    id: string,
    input: { question: string; options: string[]; recommendation?: string },
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; created: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        throw new Error(
          "The mission is already finished; a decision cannot be recorded after its final report.",
        )
      }
      const duplicate = mission.decisions.find(
        (decision) => decision.status === "open" && decision.question === input.question,
      )
      if (duplicate) {
        if (this.progress(mission)) {
          mission.state = "needs-decision"
          mission.updatedAt = Date.now()
          mission.revision += 1
          await this.persistRecord(id, mission)
        }
        return { mission, decision: duplicate, created: false }
      }

      const decision: MissionDecision = {
        id: decisionID(),
        question: input.question,
        options: [...input.options],
        ...(input.recommendation !== undefined
          ? { recommendation: input.recommendation }
          : {}),
        status: "open",
        delivery: "pending",
        at: Date.now(),
      }
      this.progress(mission)
      mission.decisions.push(decision)
      mission.state = "needs-decision"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, created: true }
    })
  }

  /**
   * Atomically claim the next delivery attempt of a decision message. Returns
   * `deliver: false` for a delivery already made or still in flight in this
   * process; a stale `sending` claim from a crashed process is taken over. A
   * final closes every open decision first, so a superseded decision is never
   * claimed.
   */
  async claimDecisionDelivery(
    id: string,
    decisionIDValue: string,
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (!decision) return undefined
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed" ||
        decision.status !== "open"
      ) {
        return { mission, decision, deliver: false }
      }
      if (!claimDelivery(decision, this.generation)) {
        return { mission, decision, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, deliver: true }
    })
  }

  /** Persist success only after the host enqueue resolved. */
  async markDecisionDelivered(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleDelivery(decision, "delivered")
    })
  }

  /** Release a claimed delivery that could not be sent, so a retry can claim it. */
  async releaseDecisionDelivery(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleDelivery(decision, "pending")
    })
  }

  async answerDecision(
    id: string,
    decisionIDValue: string,
    answer: string,
  ): Promise<
    | {
        mission: MissionRecord
        decision: MissionDecision
        changed: boolean
      }
    | undefined
  > {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        throw new Error("The mission is already finished; an answer cannot revive it.")
      }
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (!decision) return undefined
      if (decision.status === "answered") {
        const changed = this.progress(mission)
        if (changed) {
          mission.updatedAt = Date.now()
          mission.revision += 1
          await this.persistRecord(id, mission)
        }
        return { mission, decision, changed: false }
      }
      if (decision.status === "superseded") {
        throw new Error("That decision was closed by the mission's final report.")
      }
      decision.status = "answered"
      decision.answer = answer
      decision.answeredAt = Date.now()
      decision.answerDelivery = "pending"
      decision.answerDeliveryOwner = undefined
      decision.answerDeliveryAttemptAt = undefined
      this.progress(mission)
      // Derive state from terminal evidence, never from the previous value, so
      // a stray answer cannot flip a finished mission back to running.
      mission.state = mission.decisions.some((entry) => entry.status === "open")
        ? "needs-decision"
        : "running"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, changed: true }
    })
  }

  async claimAnswerDelivery(
    id: string,
    decisionIDValue: string,
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      // An answer accepted before a final still owes its at-least-once delivery;
      // a new answer after a final is rejected before it can be recorded. A
      // mission that finished first must not tell a finished coordinator to
      // continue, so the pending answer is simply not delivered.
      if (!decision || decision.status !== "answered") {
        return undefined
      }
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed"
      ) {
        return { mission, decision, deliver: false }
      }
      if (!claimAnswerDelivery(decision, this.generation)) {
        return { mission, decision, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, deliver: true }
    })
  }

  async markAnswerDelivered(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleAnswerDelivery(decision, "delivered")
    })
  }

  async releaseAnswerDelivery(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleAnswerDelivery(decision, "pending")
    })
  }

  /**
   * Persist the first final report. A later call is a no-op: the first final is
   * the mission's result, even when a retry races it with different wording.
   * Storing a final atomically supersedes every still-open decision.
   */
  async escalateFinal(
    id: string,
    input: { outcome: MissionFinalOutcome; summary: string; evidence?: string[] },
  ): Promise<{ mission: MissionRecord; created: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined) return { mission, created: false }
      if (mission.state === "failed") {
        throw new Error(
          "The mission has already failed; a final report cannot replace the failure notice.",
        )
      }
      mission.final = {
        outcome: input.outcome,
        summary: input.summary,
        ...(input.evidence !== undefined && input.evidence.length > 0
          ? { evidence: [...input.evidence] }
          : {}),
        delivery: "pending",
        at: Date.now(),
      }
      for (const decision of mission.decisions) {
        if (decision.status === "open") decision.status = "superseded"
      }
      mission.state = input.outcome === "failed" ? "failed" : "done"
      mission.nudgedAt = undefined
      mission.nudgeDelivery = undefined
      const stalledNotice = mission.notices.stalled
      if (stalledNotice !== undefined && stalledNotice.delivery !== "delivered") {
        settleDelivery(stalledNotice, "delivered")
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, created: true }
    })
  }

  async claimFinalDelivery(
    id: string,
  ): Promise<{ mission: MissionRecord; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission?.final) return undefined
      if (!claimDelivery(mission.final, this.generation)) {
        return { mission, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, deliver: true }
    })
  }

  async markFinalDelivered(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final) settleDelivery(mission.final, "delivered")
    })
  }

  async releaseFinalDelivery(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final) settleDelivery(mission.final, "pending")
    })
  }

  async markCoordinatorFailed(
    id: string,
    reason?: string,
  ): Promise<{ mission: MissionRecord; notify: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done") {
        return { mission, notify: false }
      }
      if (mission.notices.failed !== undefined) {
        return { mission, notify: false }
      }
      mission.notices.failed = {
        at: Date.now(),
        delivery: "pending",
        ...(reason !== undefined ? { reason } : {}),
      }
      // A failed mission has nobody left to answer an open decision.
      for (const decision of mission.decisions) {
        if (decision.status === "open") decision.status = "superseded"
      }
      if (mission.state === "stalled") {
        const stalled = mission.notices.stalled
        if (stalled !== undefined && stalled.delivery !== "delivered") {
          settleDelivery(stalled, "delivered")
        }
      }
      mission.state = "failed"
      mission.nudgedAt = undefined
      mission.nudgeDelivery = undefined
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, notify: true }
    })
  }

  async claimNoticeDelivery(
    id: string,
    kind: "stalled" | "failed",
  ): Promise<{ mission: MissionRecord; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      const notice = mission?.notices[kind]
      if (!mission || !notice) return undefined
      // A final report supersedes any notice that is still waiting.
      if (mission.final !== undefined) return { mission, deliver: false }
      // A notice is only true while its state holds: a revived mission must not
      // send a stale stall, and a failed mission's state is terminal.
      if (kind === "stalled" && (mission.state !== "stalled" || mission.notices.failed !== undefined)) {
        return { mission, deliver: false }
      }
      if (kind === "failed" && mission.state !== "failed") {
        return { mission, deliver: false }
      }
      if (!claimDelivery(notice, this.generation)) {
        return { mission, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, deliver: true }
    })
  }

  async markNoticeDelivered(id: string, kind: "stalled" | "failed"): Promise<void> {
    await this.update(id, (mission) => {
      const notice = mission.notices[kind]
      if (notice) settleDelivery(notice, "delivered")
    })
  }

  async releaseNoticeDelivery(id: string, kind: "stalled" | "failed"): Promise<void> {
    await this.update(id, (mission) => {
      const notice = mission.notices[kind]
      if (notice) settleDelivery(notice, "pending")
    })
  }

  /**
   * Record a coordinator idle. Returns `nudge` for the first idle with no work,
   * `stalled` for the next one, and `silent` while workers, a decision or a
   * final report legitimately explain the idle.
   */
  async noteCoordinatorIdle(
    id: string,
  ): Promise<{ mission: MissionRecord; action: "nudge" | "stalled" | "silent" } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined) return { mission, action: "silent" }
      if (mission.state === "done" || mission.state === "failed") {
        return { mission, action: "silent" }
      }
      if (mission.decisions.some((decision) => decision.status === "open")) {
        return { mission, action: "silent" }
      }
      // A mission that already stalled waits for a progress transition; this
      // idle is not a second notice.
      if (mission.state === "stalled") return { mission, action: "silent" }
      // A nudge prompt already in flight: do not stall or double-send it.
      if (mission.nudgeDelivery === "pending") return { mission, action: "silent" }
      if (mission.nudgedAt !== undefined) {
        mission.notices.stalled = { at: Date.now(), delivery: "pending" }
        mission.state = "stalled"
        mission.nudgeDelivery = undefined
        mission.updatedAt = Date.now()
        mission.revision += 1
        await this.persistRecord(id, mission)
        return { mission, action: "stalled" }
      }

      // Claim the nudge, but treat it as sent only after the prompt resolves.
      mission.nudgeDelivery = "pending"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, action: "nudge" }
    })
  }

  /**
   * Startup liveness nudge: only the first quiet idle nudges. A mission already
   * nudged or stalled waits for a real idle transition instead of double-waking.
   */
  async nudgeIfQuiet(
    id: string,
  ): Promise<{ mission: MissionRecord; action: "nudge" | "silent" } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (
        mission.final !== undefined ||
        mission.notices.failed !== undefined ||
        mission.state === "done" ||
        mission.state === "failed" ||
        mission.state === "stalled" ||
        mission.nudgedAt !== undefined ||
        mission.nudgeDelivery === "pending" ||
        mission.decisions.some((decision) => decision.status === "open")
      ) {
        return { mission, action: "silent" }
      }
      mission.nudgeDelivery = "pending"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, action: "nudge" }
    })
  }

  /** Persist a successfully delivered nudge, so the next idle can stall it. */
  async markNudgeSent(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        return
      }
      mission.nudgedAt = Date.now()
      mission.nudgeDelivery = "sent"
    })
  }

  /** Own background work is progress: clear the nudge flag and revive a stall. */
  async recordProgress(id: string): Promise<MissionRecord | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed"
      ) {
        return mission
      }
      if (!this.progress(mission)) return mission
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return mission
    })
  }

  /**
   * Accepted dispatch/verify progress, addressed by coordinator session. A map
   * hit is cheap; a miss falls back to the same one-shot keyed lookup, then the
   * method is a no-op for unknown or terminal missions.
   */
  async noteProgress(coordinatorSessionID: string): Promise<void> {
    await this.ensureShared()
    let id = this.shared.coordinators.get(coordinatorSessionID)
    if (id === undefined) {
      const ref = await this.findByCoordinator(coordinatorSessionID)
      id = ref?.id
    }
    if (id !== undefined) await this.recordProgress(id)
  }

  /** Main-session resume: revive a stalled/running mission and prompt once. */
  async resumeMission(id: string): Promise<MissionRecord | undefined> {
    return this.recordProgress(id)
  }

  /** Release a nudge whose send failed, so the mission is not one idle from stalled. */
  async releaseNudge(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.state === "running") {
        mission.nudgedAt = undefined
        mission.nudgeDelivery = undefined
      }
    })
  }

  /**
   * Release every claim this generation still holds. Called on stop so a send
   * that hung past the abort cannot leave a `sending` claim that blocks a retry
   * in the next process generation.
   */
  async releaseSendingClaims(): Promise<void> {
    await this.ensureShared()
    const generation = this.shared.generation
    for (const id of [...this.shared.missions.keys()]) {
      try {
        // Shutdown must not rewrite and announce every mission: only a record
        // that actually holds a claim owned by this generation needs a write.
        const mission = await this.get(id)
        if (!mission || !this.hasSendingClaim(mission, generation)) continue
        await this.update(id, (next) => {
          for (const decision of next.decisions) {
            if (decision.delivery === "sending" && decision.deliveryOwner === generation) {
              settleDelivery(decision, "pending")
            }
            if (
              decision.answerDelivery === "sending" &&
              decision.answerDeliveryOwner === generation
            ) {
              settleAnswerDelivery(decision, "pending")
            }
          }
          if (
            next.final !== undefined &&
            next.final.delivery === "sending" &&
            next.final.deliveryOwner === generation
          ) {
            settleDelivery(next.final, "pending")
          }
          for (const kind of ["stalled", "failed"] as const) {
            const notice = next.notices[kind]
            if (
              notice !== undefined &&
              notice.delivery === "sending" &&
              notice.deliveryOwner === generation
            ) {
              settleDelivery(notice, "pending")
            }
          }
        })
      } catch {
        // A storage failure during shutdown must not hang stop().
      }
    }
  }

  /** True when this generation owns an in-flight delivery on the record. */
  private hasSendingClaim(mission: MissionRecord, generation: string): boolean {
    const held = (fields: {
      delivery?: string
      deliveryOwner?: string
    }): boolean =>
      fields.delivery === "sending" && fields.deliveryOwner === generation
    for (const decision of mission.decisions) {
      if (held(decision)) return true
      if (
        decision.answerDelivery === "sending" &&
        decision.answerDeliveryOwner === generation
      ) {
        return true
      }
    }
    if (mission.final !== undefined && held(mission.final)) return true
    for (const kind of ["stalled", "failed"] as const) {
      const notice = mission.notices[kind]
      if (notice !== undefined && held(notice)) return true
    }
    return false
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

  private async enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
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

function decisionMessage(mission: MissionRecord, decision: MissionDecision): string {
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
  return clip(
    [
      `[orca] Decision needed — mission ${mission.id} / decision ${decision.id}`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      `Decision: ${clip(decision.question, MAX_QUESTION)}${options}${recommendation}`,
      `Action: Ask the human once in plain language, then call orca_answer({ missionID: "${mission.id}", decisionID: "${decision.id}", answer }) with the chosen option's full text.`,
    ].join("\n"),
    MAX_MESSAGE,
  )
}

function finalMessage(
  mission: MissionRecord,
  final: MissionFinal,
  usageLine?: string,
): string {
  const evidence =
    final.evidence !== undefined && final.evidence.length > 0
      ? `\nEvidence:\n${final.evidence
          .slice(0, MAX_EVIDENCE)
          .map((line) => `- ${clip(line, MAX_EVIDENCE_ITEM)}`)
          .join("\n")}`
      : ""
  // The action line sits before the evidence so the outer clip can only ever
  // cut evidence, never the instruction the main session must read. The usage
  // line is plugin-computed and also sits before the action for the same reason.
  return clip(
    [
      `[orca] Mission ${mission.id} finished: ${final.outcome}`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      `Summary: ${clip(final.summary, MAX_SUMMARY)}`,
      ...(usageLine !== undefined && usageLine.trim() !== "" ? [usageLine] : []),
      "Action: Report the outcome and summary to the human.",
      ...(evidence.length > 0 ? [evidence] : []),
    ].join("\n"),
    MAX_MESSAGE,
  )
}

function stalledMessage(mission: MissionRecord): string {
  return clip(
    [
      `[orca] Mission ${mission.id} stalled.`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      "The coordinator went idle without own background work, an open decision, or a final report.",
      "Action: Tell the human; a follow-up can resume it.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

function failedMessage(mission: MissionRecord, notice: MissionNotice): string {
  return clip(
    [
      `[orca] Mission ${mission.id} failed.`,
      `Goal: ${clip(mission.goal, MAX_GOAL)}`,
      notice.reason !== undefined
        ? `Reason: ${clip(notice.reason, MAX_QUESTION)}`
        : "The coordinator execution failed.",
      "Action: Tell the human; do not restart it yourself.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

function answerMessage(mission: MissionRecord, decision: MissionDecision): string {
  return clip(
    [
      `[orca] Answer for decision ${decision.id}: ${clip(decision.answer ?? "", MAX_QUESTION)}`,
      `Mission: ${mission.id} — ${clip(mission.goal, MAX_GOAL)}`,
      "Continue the mission now: resume work, or escalate a decision or final report.",
    ].join("\n"),
    MAX_MESSAGE,
  )
}

const NUDGE_MESSAGE =
  "[orca] Coordinator check: no own background work is running, no decision is open, and no final report has been escalated. Continue the mission, or call orca_escalate with a decision or final report."

async function deliver(
  ctx: OrcaContext,
  sessionID: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortError()
  await withAbort(ctx.session.prompt({ sessionID, text, delivery: "queue" }), signal)
}

async function sendDecision(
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

async function sendAnswer(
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

async function sendFinal(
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
    await deliver(
      ctx,
      latest.mainSessionID,
      finalMessage(latest, latest.final, usageLine),
      signal,
    )
    await store.markFinalDelivered(missionIDValue)
    return true
  } catch (error) {
    await store.releaseFinalDelivery(missionIDValue)
    throw error
  }
}

async function sendNotice(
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

function isSessionGone(error: unknown): boolean {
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

function isCoordinatorAgentNotFound(error: unknown): boolean {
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
async function isForeignCoordinatorAgentNotFound(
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

function timestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** A session with a known idle/busy watermark and no newer busy start is idle. */
function isCoordinatorIdle(info: any): boolean {
  const time = info?.time
  if (!isRecord(time)) return false
  const idle = timestamp(time.idle)
  const busy = timestamp(time.busy)
  if (idle === undefined) return false
  if (busy === undefined) return true
  return idle >= busy
}

async function failMission(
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
const OPEN_ORDER_STAGES: ReadonlySet<string> = new Set(["queued", "running", "verifying"])

/**
 * Startup liveness, one pass and abortable. A busy coordinator is fine; a gone
 * one fails the mission; a genuinely idle one gets at most one nudge, unless
 * the ledger shows work still in flight under this coordinator.
 */
async function checkMissionLiveness(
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
async function reconcileMissions(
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

const DELEGATE_DESCRIPTION = [
  "Delegate a whole mission to a dedicated Orca coordinator session. The coordinator owns",
  "planning, worker dispatch, verification and fix loops. Returns immediately with the mission",
  "and coordinator session ids; the main session is only woken for a human decision, a stalled",
  "or failed coordinator notice, or the mission's final report.",
].join(" ")

const ESCALATE_DESCRIPTION = [
  "Coordinator-only escalation. Ask the human one decision, or report the mission's final",
  "result. Delivery is at-least-once: a crash can repeat a message, but each carries stable",
  "mission and decision ids so a duplicate is recognizable.",
].join(" ")

const ANSWER_DESCRIPTION = [
  "Main-session-only answer to a mission decision. Records the answer and resumes the",
  "coordinator exactly once in the no-crash path; answering again is a no-op.",
].join(" ")

const delegateInput = {
  type: "object",
  properties: {
    goal: { type: "string", minLength: 1 },
    brief: { type: "string", minLength: 1 },
    acceptance: { type: "array", items: { type: "string" } },
  },
  required: ["goal", "brief"],
  additionalProperties: false,
} as const

const delegateOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    coordinatorSessionID: { type: "string" },
  },
  required: ["missionID", "coordinatorSessionID"],
  additionalProperties: false,
} as const

const escalateInput = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["decision", "final"] },
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    recommendation: { type: "string" },
    outcome: { type: "string", enum: ["verified", "unverified", "failed"] },
    summary: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
  },
  required: ["kind"],
  additionalProperties: false,
} as const

const escalateOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    kind: { type: "string", enum: ["decision", "final"] },
    id: { type: "string" },
    delivered: { type: "boolean" },
    duplicate: { type: "boolean" },
  },
  required: ["missionID", "kind", "id", "delivered", "duplicate"],
  additionalProperties: false,
} as const

const answerInput = {
  type: "object",
  properties: {
    missionID: { type: "string", minLength: 1 },
    decisionID: { type: "string", minLength: 1 },
    answer: { type: "string", minLength: 1 },
  },
  required: ["missionID", "decisionID", "answer"],
  additionalProperties: false,
} as const

const answerOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    decisionID: { type: "string" },
    answered: { type: "boolean" },
    changed: { type: "boolean" },
  },
  required: ["missionID", "decisionID", "answered", "changed"],
  additionalProperties: false,
} as const

const resumeInput = {
  type: "object",
  properties: {
    missionID: { type: "string", minLength: 1 },
    note: { type: "string", minLength: 1 },
  },
  required: ["missionID", "note"],
  additionalProperties: false,
} as const

const resumeOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    state: { type: "string" },
  },
  required: ["missionID", "state"],
  additionalProperties: false,
} as const

export interface MissionRuntimeOptions {
  /** Optional: verified finals need the run ledger as proof. */
  ledger?: Pick<LedgerStore, "list">
  /** Experimental: create the coordinator as a native child of the main session. */
  coordinatorParent?: boolean
}

function firstPrompt(goal: string, brief: string, acceptance: string[]): string {
  return [
    `Goal: ${goal}`,
    "",
    brief,
    ...(acceptance.length > 0
      ? ["", "Acceptance:", ...acceptance.map((entry) => `- ${entry}`)]
      : []),
  ].join("\n")
}

function verifiedFinalError(runIDs: string[]): string {
  const runs = runIDs.length > 0 ? runIDs.join(", ") : "none"
  return [
    "A verified final needs at least one run rooted at this coordinator session and every order",
    'in every such run must be in stage "verified".',
    `Run orca_verify({ runID }) for each run (${runs}) or report outcome "unverified".`,
  ].join(" ")
}

/**
 * Register the mission tools, coordinator idle hook and coordinator failure
 * events. Reconciliation and liveness start immediately and are aborted by
 * `stop()`, which resolves only after both background tasks have settled.
 */
export async function registerMissions(
  ctx: OrcaContext,
  store: MissionStore,
  registrations: OrcaRegistration[] = [],
  options: MissionRuntimeOptions = {},
): Promise<{ stop: () => Promise<void> }> {
  const controller = new AbortController()
  const ledger = options.ledger
  const coordinatorParent = options.coordinatorParent === true

  const agentOf = (context: { agent: unknown }): string => String(context.agent)

  const toolRegistration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "orca_delegate",
      description: DELEGATE_DESCRIPTION,
      input: delegateInput as any,
      output: delegateOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as {
          goal?: unknown
          brief?: unknown
          acceptance?: unknown
        }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_delegate is only available to the main Orca agent.")
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_delegate is only available in a top-level Orca session.")
          }
          if (await store.findByCoordinator(context.sessionID)) {
            throw new Error("orca_delegate cannot be called from a coordinator session.")
          }

          const goal = nonEmpty(input.goal)
          const brief = nonEmpty(input.brief)
          if (goal === undefined || brief === undefined) {
            throw new Error("orca_delegate needs a non-empty goal and brief.")
          }
          const acceptance = stringList(input.acceptance)
          const missionIDValue = missionID()

          // An independent session by default: native children auto-report their
          // idle to the parent every round, which is what this layer absorbs.
          // `coordinatorParent` is an experimental opt-in for host testing.
          const createInput: Record<string, unknown> = {
            agent: "orca-coordinator",
            title: goal.slice(0, 80),
            metadata: { orcaMissionID: missionIDValue },
          }
          if (current?.model !== undefined) createInput.model = current.model
          if (coordinatorParent && current !== undefined) {
            createInput.parentID = context.sessionID
          }
          const created = await ctx.session.create(createInput as any)
          const coordinatorSessionID = String(created.id)
          let mission: MissionRecord
          try {
            mission = await store.create({
              id: missionIDValue,
              mainSessionID: context.sessionID,
              coordinatorSessionID,
              goal,
              brief,
              acceptance,
            })
          } catch (error) {
            // The coordinator was created but never recorded; it has no mission
            // and must not be left running as an orphan.
            try {
              await ctx.session.remove({ sessionID: coordinatorSessionID })
            } catch (removeError) {
              console.warn("[orca] failed to remove an orphan coordinator session", removeError)
            }
            throw error
          }

          // Do not await the coordinator's first execution: delegation is a
          // hand-off, not a blocking tool call. Promise.resolve().then(...)
          // converts a synchronous host throw into the same rejection path.
          void Promise.resolve()
            .then(() =>
              ctx.session.prompt({
                sessionID: coordinatorSessionID,
                text: firstPrompt(goal, brief, acceptance),
                delivery: "queue",
              }),
            )
            .catch(async (error) => {
              console.error("[orca] failed to start the coordinator", error)
              try {
                await failMission(
                  ctx,
                  store,
                  mission.id,
                  "The coordinator's first prompt could not be delivered.",
                )
              } catch (failError) {
                console.error("[orca] failed to record a failed coordinator start", failError)
              }
            })

          emitDiagnostic(ctx, {
            event: "mission.delegate",
            durationMs: Date.now() - startedAt,
            outcome: "ok",
          })
          return {
            output: {
              missionID: mission.id,
              coordinatorSessionID,
            },
          }
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.delegate",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "delegate_rejected",
          })
          throw error
        }
      },
    })

    editor.add({
      name: "orca_escalate",
      description: ESCALATE_DESCRIPTION,
      input: escalateInput as any,
      output: escalateOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as Record<string, unknown>
        const missionRef = await store.findByCoordinator(context.sessionID)
        if (!missionRef) {
          throw new Error("orca_escalate is only available from a mission coordinator session.")
        }
        const missionIDValue = missionRef.id

        try {
          if (input.kind === "decision") {
            if (missionRef.state === "done" || missionRef.state === "failed") {
              throw new Error("The mission is already finished; only a final report can be repeated.")
            }
            const question = nonEmpty(input.question)
            const options = stringList(input.options)
            if (question === undefined || options.length === 0) {
              throw new Error("A decision escalation needs a question and at least one option.")
            }
            if (options.length > MAX_OPTIONS_IN_REF) {
              throw new Error(
                `A decision supports at most ${MAX_OPTIONS_IN_REF} options; give the human fewer choices.`,
              )
            }
            const recommendation = nonEmpty(input.recommendation)
            const added = await store.addDecision(missionIDValue, {
              question,
              options,
              ...(recommendation !== undefined ? { recommendation } : {}),
            })
            if (!added) throw new Error("Mission not found.")
            const delivered = await sendDecision(
              ctx,
              store,
              missionIDValue,
              added.decision.id,
            )
            emitDiagnostic(ctx, {
              event: "mission.escalate",
              durationMs: Date.now() - startedAt,
              outcome: "ok",
            })
            return {
              output: {
                missionID: missionIDValue,
                kind: "decision",
                id: added.decision.id,
                delivered,
                duplicate: !added.created,
              },
            }
          }

          if (input.kind === "final") {
            const outcome = input.outcome
            const summary = nonEmpty(input.summary, MAX_SUMMARY)
            if (
              outcome !== "verified" &&
              outcome !== "unverified" &&
              outcome !== "failed"
            ) {
              throw new Error("A final escalation needs outcome verified, unverified or failed.")
            }
            if (summary === undefined) {
              throw new Error("A final escalation needs a summary.")
            }
            const existing = await store.get(missionIDValue)
            if (!existing) throw new Error("Mission not found.")
            if (existing.final !== undefined) {
              const repeated = await store.escalateFinal(missionIDValue, {
                outcome,
                summary,
              })
              if (!repeated) throw new Error("Mission not found.")
              // A retried final still owes its delivery when the first send
              // failed; sendFinal is idempotent once delivered.
              const delivered =
                existing.final.delivery === "delivered"
                  ? false
                  : await sendFinal(ctx, store, missionIDValue, undefined, ledger)
              return {
                output: {
                  missionID: missionIDValue,
                  kind: "final",
                  id: missionIDValue,
                  delivered,
                  duplicate: true,
                },
              }
            }
            if (outcome === "verified") {
              // A verified final is proof, not a claim: every order in every
              // run this coordinator rooted must carry a verified verdict and
              // a stored fingerprint that still matches the working tree.
              if (!ledger) {
                throw new Error(verifiedFinalError([]))
              }
              const rooted = (await ledger.list(existing.coordinatorSessionID)).filter(
                (run) => run.rootSessionID === existing.coordinatorSessionID,
              )
              const bounded = rooted.slice(0, MAX_VERIFIED_RUNS)
              const runIDs = bounded.map((run) => run.id)
              if (rooted.length === 0 || rooted.length > MAX_VERIFIED_RUNS) {
                throw new Error(verifiedFinalError(runIDs))
              }
              const orders = bounded.flatMap((run) => run.orders)
              const allVerified =
                orders.length > 0 &&
                orders.every(
                  (order) =>
                    order.stage === "verified" &&
                    order.verify?.verdict === "verified" &&
                    typeof order.verify.fingerprint === "string" &&
                    order.verify.fingerprint.length > 0,
                )
              if (!allVerified) throw new Error(verifiedFinalError(runIDs))
              // Fail closed when the tree cannot be read: a proof we cannot
              // check against the present tree is not current proof.
              const current = await currentTreeFingerprint(ctx)
              if (current === undefined) throw new Error(verifiedFinalError(runIDs))
              if (
                !orders.every((order) => order.verify?.fingerprint === current)
              ) {
                throw new Error(verifiedFinalError(runIDs))
              }
            }
            const evidence = stringList(input.evidence)
            const escalated = await store.escalateFinal(missionIDValue, {
              outcome,
              summary,
              ...(evidence.length > 0 ? { evidence } : {}),
            })
            if (!escalated) throw new Error("Mission not found.")
            const delivered = await sendFinal(ctx, store, missionIDValue, undefined, ledger)
            emitDiagnostic(ctx, {
              event: "mission.escalate",
              durationMs: Date.now() - startedAt,
              outcome: "ok",
            })
            return {
              output: {
                missionID: missionIDValue,
                kind: "final",
                id: missionIDValue,
                delivered,
                duplicate: !escalated.created,
              },
            }
          }

          throw new Error('orca_escalate needs kind "decision" or "final".')
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.escalate",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "escalate_rejected",
          })
          throw error
        }
      },
    })

    editor.add({
      name: "orca_answer",
      description: ANSWER_DESCRIPTION,
      input: answerInput as any,
      output: answerOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as {
          missionID?: unknown
          decisionID?: unknown
          answer?: unknown
        }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_answer is only available to the main Orca agent.")
          }
          const missionIDValue = nonEmpty(input.missionID, 128)
          const decisionIDValue = nonEmpty(input.decisionID, 128)
          const answer = nonEmpty(input.answer)
          if (missionIDValue === undefined || decisionIDValue === undefined || answer === undefined) {
            throw new Error("orca_answer needs a missionID, decisionID and non-empty answer.")
          }

          const mission = await store.get(missionIDValue)
          if (!mission) throw new Error("Mission not found.")
          if (mission.mainSessionID !== context.sessionID) {
            throw new Error("orca_answer is only available in the mission's main session.")
          }
          if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
            throw new Error("The mission is already finished.")
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_answer is only available in a top-level Orca session.")
          }

          const answered = await store.answerDecision(
            missionIDValue,
            decisionIDValue,
            answer,
          )
          if (!answered) throw new Error("Decision not found.")

          if (!answered.changed) {
            // A retry after a failed delivery may still owe the coordinator its
            // one answer prompt; a genuinely repeated answer stays a no-op.
            if (answered.decision.answerDelivery !== "delivered") {
              await sendAnswer(ctx, store, missionIDValue, decisionIDValue)
            }
            emitDiagnostic(ctx, {
              event: "mission.answer",
              durationMs: Date.now() - startedAt,
              outcome: "skipped",
            })
            return {
              output: {
                missionID: missionIDValue,
                decisionID: decisionIDValue,
                answered: answered.decision.status === "answered",
                changed: false,
              },
            }
          }

          await sendAnswer(ctx, store, missionIDValue, decisionIDValue)
          emitDiagnostic(ctx, {
            event: "mission.answer",
            durationMs: Date.now() - startedAt,
            outcome: "ok",
          })
          return {
            output: {
              missionID: missionIDValue,
              decisionID: decisionIDValue,
              answered: true,
              changed: true,
            },
          }
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.answer",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "answer_rejected",
          })
          throw error
        }
      },
    })
    editor.add({
      name: "orca_resume",
      description:
        "Main-session-only resume for a stalled or running mission. Records progress and prompts the coordinator once with the human's note; finished or failed missions cannot be resumed.",
      input: resumeInput as any,
      output: resumeOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const input = (raw ?? {}) as { missionID?: unknown; note?: unknown }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_resume is only available to the main Orca agent.")
          }
          const missionIDValue = nonEmpty(input.missionID, 128)
          const note = nonEmpty(input.note)
          if (missionIDValue === undefined || note === undefined) {
            throw new Error("orca_resume needs a missionID and a non-empty note.")
          }
          const mission = await store.get(missionIDValue)
          if (!mission) throw new Error("Mission not found.")
          if (mission.mainSessionID !== context.sessionID) {
            throw new Error("orca_resume is only available in the mission's main session.")
          }
          if (
            mission.final !== undefined ||
            mission.state === "done" ||
            mission.state === "failed"
          ) {
            throw new Error(
              `The mission is already ${mission.state}; only a stalled or running mission can be resumed.`,
            )
          }
          if (mission.state !== "stalled" && mission.state !== "running") {
            throw new Error(
              `Only a stalled or running mission can be resumed; this mission is ${mission.state}.`,
            )
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_resume is only available in a top-level Orca session.")
          }

          const resumed = await store.resumeMission(missionIDValue)
          if (!resumed) throw new Error("Mission not found.")
          if (resumed.final !== undefined || resumed.state === "done" || resumed.state === "failed") {
            throw new Error("The mission finished before it could be resumed.")
          }
          await deliver(
            ctx,
            resumed.coordinatorSessionID,
            [
              `[orca] Mission ${resumed.id} resumed by the human.`,
              `Goal: ${clip(resumed.goal, MAX_GOAL)}`,
              `Note: ${clip(note, MAX_QUESTION)}`,
              "Continue the mission now: resume work, or escalate a decision or final report.",
            ].join("\n"),
          )
          return {
            output: {
              missionID: missionIDValue,
              state: resumed.state,
            },
          }
        } catch (error) {
          throw error
        }
      },
    })
  })
  registrations.push(toolRegistration)

  // The idle hook sees the coordinator's own background list plus descendant
  // work. Only work the coordinator itself owns keeps the mission alive;
  // descendant-owned leftovers do not. An undefined list means an unknown host,
  // so stay silent rather than guess.
  const idleRegistration = await ctx.session.hook("experimental.idle", async (input: any) => {
    try {
      if (controller.signal.aborted) return
      const sessionID = String(input?.sessionID ?? "")
      if (sessionID.length === 0) return
      const background = input?.background
      if (background === undefined || background === null) return
      if (!Array.isArray(background)) return

      const missionRef = await store.findByCoordinator(sessionID)
      if (!missionRef) return

      const hasOwnBackground = background.some(
        (entry: any) =>
          entry !== null &&
          typeof entry === "object" &&
          String(entry.sessionID) === missionRef.coordinatorSessionID,
      )
      if (hasOwnBackground) {
        await store.recordProgress(missionRef.id)
        return
      }

      const noted = await store.noteCoordinatorIdle(missionRef.id)
      if (!noted) return
      if (noted.action === "nudge") {
        try {
          await deliver(ctx, missionRef.coordinatorSessionID, NUDGE_MESSAGE, controller.signal)
          await store.markNudgeSent(missionRef.id)
        } catch (error) {
          // A failed or aborted nudge must not leave the mission one idle from
          // stalled; release the flag so a future idle can nudge again.
          await store.releaseNudge(missionRef.id)
          console.error("[orca] failed to nudge the coordinator", error)
        }
      } else if (noted.action === "stalled") {
        try {
          await sendNotice(ctx, store, missionRef.id, "stalled", controller.signal)
        } catch (error) {
          console.error("[orca] failed to send the stalled notice", error)
        }
      }
    } catch (error) {
      console.error("[orca] failed to handle coordinator idle", error)
    }
  })
  registrations.push(idleRegistration as OrcaRegistration)

  const eventController = controller
  const consume = async (): Promise<void> => {
    try {
      const events = ctx.event.subscribe({
        types: ["session.execution.failed", "session.execution.interrupted"] as any,
        signal: eventController.signal,
      } as any)
      for await (const event of events as AsyncIterable<any>) {
        // One malformed or storage-failing event must not end consumption.
        try {
          if (eventController.signal.aborted) break
          const type = event?.type as string | undefined
          const data = event?.data ?? {}
          if (type !== "session.execution.failed" && type !== "session.execution.interrupted") {
            continue
          }
          const sessionID = data?.sessionID as string | undefined
          if (!sessionID) continue
          if (
            type === "session.execution.interrupted" &&
            (data?.reason === "shutdown" || data?.reason === "superseded")
          ) {
            continue
          }
          const missionRef = await store.findByCoordinator(sessionID)
          if (!missionRef) continue
          if (
            type === "session.execution.failed" &&
            (await isForeignCoordinatorAgentNotFound(ctx, data?.error))
          ) {
            // Another OpenCode process sharing this database may not load Orca,
            // so it cannot resolve our coordinator agent. The session is still
            // ours and healthy here; this failure is foreign, not a mission
            // failure. Record it without waking main.
            emitDiagnostic(ctx, {
              event: "mission.reconcile.error",
              outcome: "skipped",
              errorKind: "unavailable",
              errorCode: "foreign_agent_not_found",
            })
            continue
          }
          const reason =
            type === "session.execution.failed"
              ? typeof data?.error?.message === "string"
                ? data.error.message.slice(0, 500)
                : undefined
              : typeof data?.reason === "string"
                ? data.reason.slice(0, 500)
                : undefined
          const failed = await store.markCoordinatorFailed(missionRef.id, reason)
          if (failed?.notify) {
            await sendNotice(ctx, store, missionRef.id, "failed", eventController.signal)
          }
        } catch (error) {
          if (!eventController.signal.aborted) {
            console.error("[orca] failed to record coordinator failure", error)
          }
        }
      }
    } catch (error) {
      if (!eventController.signal.aborted) {
        console.error("[orca] mission event subscription ended", error)
      }
    }
  }
  const consumeTask = consume()

  // Defer one microtask so the ledger's own startup reconciliation starts
  // first; mission recovery must not delay run recovery.
  const reconcileTask = Promise.resolve()
    .then(() => reconcileMissions(ctx, store, ledger, controller.signal))
    .catch((error) => {
      if (!controller.signal.aborted) {
        console.error("[orca] mission reconciliation failed", error)
      }
    })

  return {
    stop: async () => {
      controller.abort()
      // Release any claim this generation still holds, then do not wait forever:
      // a hung storage read or host prompt must not wedge plugin unload.
      const claims = store.releaseSendingClaims().catch((error) => {
        if (!controller.signal.aborted) {
          console.warn("[orca] failed to release mission delivery claims", error)
        }
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS)
      })
      try {
        await Promise.race([
          Promise.allSettled([reconcileTask, consumeTask, claims]),
          bounded,
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}
