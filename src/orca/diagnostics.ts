/**
 * Opt-in diagnostics for Orca.
 *
 * Two rules shape this module:
 *
 * 1. Diagnostics must never change Orca's behavior. Emitting is synchronous and
 *    best-effort: a disabled, unconfigured, malformed or overflowing event is
 *    dropped, and a failing console sink is swallowed.
 * 2. Diagnostics must never become a content leak. Callers can only name a
 *    closed event union, and each event accepts a tiny allowlist of
 *    token/count/boolean data. Messages, prompts, goals, notes, answers,
 *    patches, file contents, command text/output, paths, URLs, environment
 *    values and raw `Error` objects have no field to travel in. Session IDs are
 *    replaced with a truncated SHA-256 hash; run and order IDs must look like
 *    internal tokens.
 *
 * State is kept per plugin context in a `WeakMap`, so two projects or two
 * servers never share events or configuration. Nothing here is persisted or
 * sent anywhere; the only sink is an optional console line.
 *
 * The envelope is versioned (`v: 1`). Future fields must be additive inside
 * `data`, or ship as a new version.
 */

import { createHash } from "node:crypto"
import type { OrcaContext } from "./context.ts"
import type { DiagnosticsLevel, DiagnosticsOptions } from "./types.ts"

export const DIAGNOSTICS_ENVELOPE_VERSION = 1

export const DEFAULT_DIAGNOSTICS_LEVEL: DiagnosticsLevel = "info"
export const DEFAULT_MAX_EVENTS = 1000
export const HARD_MAX_EVENTS = 5000
export const DEFAULT_EXPORT_LIMIT = 1000
export const MAX_EXPORT_LIMIT = 1000
/** Defensive ceiling for one serialized envelope. */
export const MAX_EVENT_BYTES = 2048
/** Largest allowed numeric data value (counts, not byte sizes or durations). */
export const MAX_DATA_NUMBER = 1_000_000
/** Largest allowed `durationMs` (24 hours). */
export const MAX_DURATION_MS = 86_400_000

const MAX_SESSION_ID_INPUT = 1024
const MAX_RUN_ID = 64
const MAX_ORDER_ID = 64
const MAX_ERROR_CODE = 64
const MAX_STRING_VALUE = 64
const MAX_DATA_KEYS = 8

/** Internal IDs and token-shaped data must match this; no paths, URLs or prose. */
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const LEVEL_WEIGHT: Record<DiagnosticsLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

export const DIAGNOSTIC_EVENT_NAMES = [
  "setup.start",
  "setup.ok",
  "setup.error",
  "ledger.reconcile.start",
  "ledger.reconcile.ok",
  "ledger.reconcile.error",
  "ledger.error",
  "dispatch.start",
  "dispatch.ok",
  "dispatch.error",
  "order.stage",
  "verify.start",
  "verify.ok",
  "verify.error",
  "track.report",
  "track.error",
  "rpc.request",
  "rpc.error",
  "summary.sync",
  "mission.delegate",
  "mission.escalate",
  "mission.answer",
  "mission.reconcile.start",
  "mission.reconcile.ok",
  "mission.reconcile.error",
] as const

export type DiagnosticEventName = (typeof DIAGNOSTIC_EVENT_NAMES)[number]

export const DIAGNOSTIC_SUBSYSTEMS = [
  "setup",
  "ledger",
  "dispatch",
  "order",
  "verify",
  "track",
  "rpc",
  "summary",
  "mission",
] as const

export type DiagnosticSubsystem = (typeof DIAGNOSTIC_SUBSYSTEMS)[number]

export type DiagnosticOutcome = "ok" | "error" | "skipped" | "partial" | "incomplete"

export type DiagnosticErrorKind =
  | "validation"
  | "storage"
  | "timeout"
  | "unavailable"
  | "unknown"

/**
 * Data is allowlisted per event. A spec value is either a primitive kind or the
 * complete list of accepted strings, so no free-form text can be smuggled in.
 */
type DataValueSpec = "string" | "number" | "boolean" | readonly string[]

const DATA_SPECS = {
  "setup.start": {},
  "setup.ok": { agents: "number", skills: "number", tools: "number" },
  "setup.error": { phase: ["agents", "skill", "tools", "rpc", "tracking"] },
  "ledger.reconcile.start": {},
  "ledger.reconcile.ok": { runs: "number", pruned: "number" },
  "ledger.reconcile.error": { phase: ["scan", "read", "prune"] },
  "ledger.error": {
    operation: ["get", "set", "remove", "scan", "create", "update"],
  },
  "dispatch.start": { orders: "number" },
  "dispatch.ok": { orders: "number", spawned: "number" },
  "dispatch.error": {
    orders: "number",
    phase: ["validate", "create", "spawn", "bind"],
  },
  "order.stage": {
    stage: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
  },
  "verify.start": { orders: "number" },
  "verify.ok": {
    orders: "number",
    verdict: ["verified", "unverified", "failed"],
  },
  "verify.error": {
    phase: ["baseline", "checks", "attribution", "fingerprint", "authority"],
  },
  "track.report": {
    status: ["done", "blocked", "needs-agent", "needs-decision", "needs-info", "needs-review", "unknown"],
  },
  "track.error": { phase: ["resolve", "parse", "flush"] },
  "rpc.request": { method: ["state", "missions", "missionList", "missionDetail"] },
  "rpc.error": { method: ["state", "missions", "missionList", "missionDetail"] },
  "summary.sync": { ok: "boolean" },
  "mission.delegate": {},
  "mission.escalate": {},
  "mission.answer": {},
  "mission.reconcile.start": {},
  "mission.reconcile.ok": { missions: "number" },
  "mission.reconcile.error": {},
} as const satisfies Record<DiagnosticEventName, Record<string, DataValueSpec>>

const EVENT_SUBSYSTEM = {
  "setup.start": "setup",
  "setup.ok": "setup",
  "setup.error": "setup",
  "ledger.reconcile.start": "ledger",
  "ledger.reconcile.ok": "ledger",
  "ledger.reconcile.error": "ledger",
  "ledger.error": "ledger",
  "dispatch.start": "dispatch",
  "dispatch.ok": "dispatch",
  "dispatch.error": "dispatch",
  "order.stage": "order",
  "verify.start": "verify",
  "verify.ok": "verify",
  "verify.error": "verify",
  "track.report": "track",
  "track.error": "track",
  "rpc.request": "rpc",
  "rpc.error": "rpc",
  "summary.sync": "summary",
  "mission.delegate": "mission",
  "mission.escalate": "mission",
  "mission.answer": "mission",
  "mission.reconcile.start": "mission",
  "mission.reconcile.ok": "mission",
  "mission.reconcile.error": "mission",
} as const satisfies Record<DiagnosticEventName, DiagnosticSubsystem>

type SpecValue<Spec> = Spec extends readonly string[]
  ? Spec[number]
  : Spec extends "string"
    ? string
    : Spec extends "number"
      ? number
      : Spec extends "boolean"
        ? boolean
        : never

/** Compile-time data shape for one event. Unknown keys are rejected by TypeScript. */
export type DiagnosticDataFor<Event extends DiagnosticEventName> = {
  readonly [Key in keyof (typeof DATA_SPECS)[Event]]?: SpecValue<
    (typeof DATA_SPECS)[Event][Key]
  >
}

/** Fields every event may carry. Values are re-validated at runtime. */
export interface DiagnosticInputBase {
  level?: DiagnosticsLevel
  runID?: string
  orderID?: string
  /** Hashed before it reaches the envelope; the raw value is never stored. */
  rootSessionID?: string
  /** Hashed before it reaches the envelope; the raw value is never stored. */
  childSessionID?: string
  durationMs?: number
  outcome?: DiagnosticOutcome
  errorKind?: DiagnosticErrorKind
  errorCode?: string
}

export type DiagnosticInputFor<Event extends DiagnosticEventName> = DiagnosticInputBase & {
  event: Event
  data?: DiagnosticDataFor<Event>
}

export type DiagnosticInput = {
  [Event in DiagnosticEventName]: DiagnosticInputFor<Event>
}[DiagnosticEventName]

export interface DiagnosticEventBase {
  /** Envelope version. */
  readonly v: typeof DIAGNOSTICS_ENVELOPE_VERSION
  /** Epoch milliseconds. */
  readonly ts: number
  readonly level: DiagnosticsLevel
  readonly subsystem: DiagnosticSubsystem
  readonly runID?: string
  readonly orderID?: string
  /** SHA-256 of the root session ID, truncated to 12 hex characters. */
  readonly rootSessionIDHash?: string
  /** SHA-256 of the child session ID, truncated to 12 hex characters. */
  readonly childSessionIDHash?: string
  readonly durationMs?: number
  readonly outcome?: DiagnosticOutcome
  readonly errorKind?: DiagnosticErrorKind
  readonly errorCode?: string
}

/** One versioned, redacted envelope. */
export type DiagnosticEventFor<Event extends DiagnosticEventName> = DiagnosticEventBase & {
  readonly event: Event
  readonly data?: DiagnosticDataFor<Event>
}

export type DiagnosticEvent = {
  [Event in DiagnosticEventName]: DiagnosticEventFor<Event>
}[DiagnosticEventName]

export type DiagnosticExportOrder = "newest" | "oldest"

export interface DiagnosticsExportFilter {
  /** Only events tagged with this run ID. */
  runID?: string
  /** Inclusive lower bound on `ts`. Non-finite values are ignored. */
  since?: number
  /** Minimum level to include. */
  minLevel?: DiagnosticsLevel
  /** Alias for `minLevel`. */
  level?: DiagnosticsLevel
  /** Default 1000; clamped to 0..1000. */
  limit?: number
  /** Default "newest". The result states which order was used. */
  order?: DiagnosticExportOrder
}

export interface DiagnosticsExport {
  readonly v: typeof DIAGNOSTICS_ENVELOPE_VERSION
  readonly enabled: boolean
  readonly order: DiagnosticExportOrder
  readonly events: DiagnosticEvent[]
  /** Matching events before `limit` was applied. */
  readonly total: number
  readonly truncated: boolean
  readonly dropped: number
}

export interface DiagnosticsHealth {
  readonly enabled: boolean
  readonly level: DiagnosticsLevel
  /** Events currently retained in the ring. */
  readonly buffered: number
  /** Events evicted from the ring to make room. */
  readonly dropped: number
  /** Events accepted into the ring, including ones later evicted. */
  readonly emitted: number
  readonly lastSetupAt?: number
  readonly lastReconcileAt?: number
  readonly lastErrorAt?: number
}

interface DiagnosticsState {
  enabled: boolean
  level: DiagnosticsLevel
  maxEvents: number
  console: boolean
  events: DiagnosticEvent[]
  dropped: number
  emitted: number
  lastSetupAt?: number
  lastReconcileAt?: number
  lastErrorAt?: number
}

/** One independent buffer per plugin context. */
let states = new WeakMap<OrcaContext, DiagnosticsState>()

const ENCODER = new TextEncoder()

const OUTCOMES: ReadonlySet<DiagnosticOutcome> = new Set([
  "ok",
  "error",
  "skipped",
  "partial",
  "incomplete",
])

const ERROR_KINDS: ReadonlySet<DiagnosticErrorKind> = new Set([
  "validation",
  "storage",
  "timeout",
  "unavailable",
  "unknown",
])

function isLevel(value: unknown): value is DiagnosticsLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error"
}

function isOutcome(value: unknown): value is DiagnosticOutcome {
  return typeof value === "string" && OUTCOMES.has(value as DiagnosticOutcome)
}

function isErrorKind(value: unknown): value is DiagnosticErrorKind {
  return typeof value === "string" && ERROR_KINDS.has(value as DiagnosticErrorKind)
}

function isEventName(value: string): value is DiagnosticEventName {
  return Object.prototype.hasOwnProperty.call(DATA_SPECS, value)
}

/** An event named `*.error` is an error even when the caller omits a level. */
function defaultLevelFor(event: DiagnosticEventName): DiagnosticsLevel {
  return event.endsWith(".error") ? "error" : DEFAULT_DIAGNOSTICS_LEVEL
}

/** SHA-256 truncated to 12 hex characters. Short, stable, not reversible. */
export function hashSessionID(sessionID: string): string {
  return createHash("sha256").update(sessionID, "utf8").digest("hex").slice(0, 12)
}

function safeToken(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > maxLength) return undefined
  if (!TOKEN_PATTERN.test(value)) return undefined
  return value
}

function sanitizeSessionHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length === 0 || value.length > MAX_SESSION_ID_INPUT) return undefined
  return hashSessionID(value)
}

/** Counts must be safe, non-negative integers; malformed values are omitted. */
function sanitizeCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATA_NUMBER) return undefined
  return value
}

function sanitizeDuration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value < 0 || value > MAX_DURATION_MS) return undefined
  return value
}

function sanitizeValue(
  spec: DataValueSpec,
  value: unknown,
): string | number | boolean | undefined {
  if (typeof spec !== "string") {
    if (typeof value !== "string") return undefined
    return spec.includes(value) ? value : undefined
  }
  switch (spec) {
    case "string":
      return safeToken(value, MAX_STRING_VALUE)
    case "number":
      return sanitizeCount(value)
    case "boolean":
      return typeof value === "boolean" ? value : undefined
    default:
      return undefined
  }
}

/**
 * Copy only allowlisted keys. Anything else — a message, a prompt, an Error,
 * an absolute path — has no destination in `data` and is discarded.
 */
function sanitizeData(
  event: DiagnosticEventName,
  raw: unknown,
): Record<string, string | number | boolean> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const spec = DATA_SPECS[event] as Record<string, DataValueSpec>
  const output: Record<string, string | number | boolean> = {}
  let keys = 0

  for (const key of Object.keys(spec)) {
    if (keys >= MAX_DATA_KEYS) break
    const candidate = record[key]
    if (candidate === undefined) continue
    const sanitized = sanitizeValue(spec[key], candidate)
    if (sanitized === undefined) continue
    output[key] = sanitized
    keys += 1
  }

  return keys > 0 ? output : undefined
}

function withinSize(event: DiagnosticEvent): boolean {
  try {
    const json = JSON.stringify(event)
    if (typeof json !== "string") return false
    return ENCODER.encode(json).byteLength <= MAX_EVENT_BYTES
  } catch {
    return false
  }
}

function buildEvent(
  event: DiagnosticEventName,
  level: DiagnosticsLevel,
  input: DiagnosticInput,
): DiagnosticEvent {
  const data = sanitizeData(event, (input as { data?: unknown }).data)
  const runID = safeToken(input.runID, MAX_RUN_ID)
  const orderID = safeToken(input.orderID, MAX_ORDER_ID)
  const rootSessionIDHash = sanitizeSessionHash(input.rootSessionID)
  const childSessionIDHash = sanitizeSessionHash(input.childSessionID)
  const durationMs = sanitizeDuration(input.durationMs)
  const outcome = isOutcome(input.outcome) ? input.outcome : undefined
  const errorKind = isErrorKind(input.errorKind) ? input.errorKind : undefined
  const errorCode = safeToken(input.errorCode, MAX_ERROR_CODE)
  const now = Date.now()

  const eventEnvelope = {
    v: DIAGNOSTICS_ENVELOPE_VERSION,
    ts: Number.isFinite(now) ? now : 0,
    level,
    event,
    subsystem: EVENT_SUBSYSTEM[event],
    ...(runID !== undefined ? { runID } : {}),
    ...(orderID !== undefined ? { orderID } : {}),
    ...(rootSessionIDHash !== undefined ? { rootSessionIDHash } : {}),
    ...(childSessionIDHash !== undefined ? { childSessionIDHash } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(errorKind !== undefined ? { errorKind } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(data !== undefined ? { data } : {}),
  } as unknown as DiagnosticEvent

  return eventEnvelope
}

function updateHealth(state: DiagnosticsState, event: DiagnosticEvent): void {
  if (event.event.startsWith("setup.")) state.lastSetupAt = event.ts
  if (event.event.startsWith("ledger.reconcile.")) state.lastReconcileAt = event.ts
  if (event.level === "error" || event.event.endsWith(".error")) {
    state.lastErrorAt = event.ts
  }
}

/** Also the sink boundary: a broken console must not reach Orca. */
function writeConsole(event: DiagnosticEvent): void {
  try {
    console.log(`[orca-diag] ${JSON.stringify(event)}`)
  } catch {
    // Diagnostics are best-effort by contract.
  }
}

function normalizeMaxEvents(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value) || value < 1) {
    return DEFAULT_MAX_EVENTS
  }
  return Math.min(HARD_MAX_EVENTS, Math.floor(value))
}

function normalizeExportLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_EXPORT_LIMIT
  }
  return Math.min(MAX_EXPORT_LIMIT, Math.floor(value))
}

function cloneEvent(event: DiagnosticEvent): DiagnosticEvent {
  return {
    ...event,
    ...(event.data !== undefined ? { data: { ...event.data } } : {}),
  } as unknown as DiagnosticEvent
}

/**
 * Replace this context's diagnostics state. The buffer and counters start
 * empty, so configuration never carries events across sessions or tests.
 * Calling this with `enabled: false` (or no arguments) installs a disabled
 * state; calls to `emitDiagnostic` then do nothing.
 */
export function configureDiagnostics(
  ctx: OrcaContext,
  options: DiagnosticsOptions = {},
): void {
  if (ctx === null || typeof ctx !== "object") return
  try {
    const opts = (options ?? {}) as DiagnosticsOptions
    states.set(ctx, {
      enabled: opts.enabled === true,
      level: isLevel(opts.level) ? opts.level : DEFAULT_DIAGNOSTICS_LEVEL,
      maxEvents: normalizeMaxEvents(opts.maxEvents),
      console: opts.console === true,
      events: [],
      dropped: 0,
      emitted: 0,
    })
  } catch {
    // A malformed config leaves diagnostics disabled, never breaks setup.
    states.delete(ctx)
  }
}

function emitUnsafe(
  ctx: OrcaContext,
  input: DiagnosticInput,
): DiagnosticEvent | undefined {
  if (ctx === null || typeof ctx !== "object") return undefined
  const state = states.get(ctx)
  if (state === undefined || !state.enabled) return undefined

  const candidate = input as unknown as { event?: unknown; level?: unknown }
  if (candidate === null || typeof candidate !== "object") return undefined
  const name = candidate.event
  if (typeof name !== "string" || !isEventName(name)) return undefined

  const level = isLevel(candidate.level) ? candidate.level : defaultLevelFor(name)
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[state.level]) return undefined

  const event = buildEvent(name, level, input)
  if (!withinSize(event)) return undefined

  if (state.events.length >= state.maxEvents) {
    state.events.shift()
    state.dropped += 1
  }
  state.events.push(event)
  state.emitted += 1
  updateHealth(state, event)

  if (state.console) writeConsole(event)
  // Hand back a copy, not the ring's object, so a caller cannot mutate state.
  return cloneEvent(event)
}

/**
 * Record one diagnostics event. Returns the stored envelope, or `undefined`
 * when diagnostics are disabled, the event is unknown, the level is below the
 * configured threshold, the data is malformed, or the sink is broken.
 *
 * Never throws: a malformed input (including a throwing getter or a raw
 * `Error`) is simply not recorded.
 */
export function emitDiagnostic<Event extends DiagnosticEventName>(
  ctx: OrcaContext,
  input: DiagnosticInputFor<Event>,
): DiagnosticEventFor<Event> | undefined {
  try {
    return emitUnsafe(ctx, input as DiagnosticInput) as DiagnosticEventFor<Event> | undefined
  } catch {
    return undefined
  }
}

/**
 * Export a bounded snapshot. The newest/oldest decision is explicit in the
 * result, and `total`/`truncated` describe the events cut off by `limit`.
 * Returned events are copies; mutating them cannot corrupt the buffer.
 */
export function exportDiagnostics(
  ctx: OrcaContext,
  filter: DiagnosticsExportFilter = {},
): DiagnosticsExport {
  const state = states.get(ctx)
  const opts = (filter ?? {}) as DiagnosticsExportFilter
  const order: DiagnosticExportOrder = opts.order === "oldest" ? "oldest" : "newest"
  const limit = normalizeExportLimit(opts.limit)
  const minimum = isLevel(opts.minLevel)
    ? opts.minLevel
    : isLevel(opts.level)
      ? opts.level
      : undefined
  const since =
    typeof opts.since === "number" && Number.isFinite(opts.since) ? opts.since : undefined
  const runID = typeof opts.runID === "string" ? opts.runID : undefined

  const matching = (state?.events ?? []).filter((event) => {
    if (runID !== undefined && event.runID !== runID) return false
    if (since !== undefined && event.ts < since) return false
    if (minimum !== undefined && LEVEL_WEIGHT[event.level] < LEVEL_WEIGHT[minimum]) return false
    return true
  })

  const ordered = order === "newest" ? [...matching].reverse() : matching
  const events = ordered.slice(0, limit).map(cloneEvent)

  return {
    v: DIAGNOSTICS_ENVELOPE_VERSION,
    enabled: state?.enabled === true,
    order,
    events,
    total: matching.length,
    truncated: matching.length > events.length,
    dropped: state?.dropped ?? 0,
  }
}

/** Counters and coarse timestamps only: no event data, IDs or content. */
export function diagnosticsHealth(ctx: OrcaContext): DiagnosticsHealth {
  const state = states.get(ctx)
  if (state === undefined) {
    return {
      enabled: false,
      level: DEFAULT_DIAGNOSTICS_LEVEL,
      buffered: 0,
      dropped: 0,
      emitted: 0,
    }
  }

  return {
    enabled: state.enabled,
    level: state.level,
    buffered: state.events.length,
    dropped: state.dropped,
    emitted: state.emitted,
    ...(state.lastSetupAt !== undefined ? { lastSetupAt: state.lastSetupAt } : {}),
    ...(state.lastReconcileAt !== undefined ? { lastReconcileAt: state.lastReconcileAt } : {}),
    ...(state.lastErrorAt !== undefined ? { lastErrorAt: state.lastErrorAt } : {}),
  }
}

/**
 * Drop one context's diagnostics state, or every context when called without
 * an argument. Intended for tests and explicit teardown only.
 */
export function resetDiagnosticsForTests(ctx?: OrcaContext): void {
  if (ctx !== undefined) {
    states.delete(ctx)
    return
  }
  states = new WeakMap<OrcaContext, DiagnosticsState>()
}
