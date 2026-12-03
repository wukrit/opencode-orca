/**
 * `orca_verify`: run-scoped verification.
 *
 * A child's "done" is a claim. This tool captures the working tree, subtracts the run's
 * baseline, attributes changed paths to the orders that declared them, runs the acceptance
 * checks, and returns an honest verdict. It fails closed: missing evidence is `unverified`,
 * a failed check or a failed child is `failed`, and only complete evidence is `verified`.
 */

import { createHash } from "node:crypto"
import { isAbsolute, relative, resolve } from "node:path"
import { Effect } from "effect"
import {
  DEFAULT_READ_ONLY_AGENT_IDS,
  readOnlyAgentIds,
} from "./agents.ts"
import type { MissionLookup } from "./authority.ts"
import { controlAuthorityError, resolveCaller } from "./authority.ts"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import { emitDiagnostic } from "./diagnostics.ts"
import type { DiagnosticErrorKind } from "./diagnostics.ts"
import { pathMatchesScope, scopePatternProblem } from "./scope.ts"
import { reportStatusFromNote } from "./track.ts"
import type {
  CheckResult,
  LedgerStore,
  Order,
  Run,
  VerificationVerdict,
  VerifyInput,
  VerifyOutput,
  VerifyResult,
  Verdict,
} from "./types.ts"
import type { OrcaOptions } from "./types.ts"

const TOOL_NAME = "orca_verify"
const CHECK_TIMEOUT_MS = 120_000
const TAIL_CHARS = 1_000

/**
 * A passing check's full log is redundant proof for the model: the verdict and
 * `passed` already say it worked. The ledger keeps the bounded tail for the
 * panel, while the model gets the useful final line. Failures and incomplete
 * checks keep their full bounded tail, because that is the actionable part.
 */
const MODEL_SUCCESS_TAIL_CHARS = 240

const VERIFY_DESCRIPTION = [
  "Check a Orca run against its baseline and acceptance checks; returns verified, reviewed,",
  "unverified, or failed with reasons. A write order needs passing acceptance checks; a",
  "report-only order (no files on a trusted read-only agent) is `reviewed` when it returned a",
  "well-formed done report, needs no checks, and keeps its returned stage. A run of only",
  "reviewed reports is `reviewed`, never `verified`. Never call an order done without it.",
  "Pass the runID from orca_dispatch; omit it only when exactly one run is active.",
].join(" ")

const verdictSchema = {
  type: "string",
  enum: ["verified", "reviewed", "unverified", "failed"],
} as const

const checkSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    passed: { type: "boolean" },
    outputTail: { type: "string" },
    incomplete: { type: "boolean" },
  },
  required: ["name", "passed", "outputTail"],
  additionalProperties: false,
} as const

const verifyInputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
  },
  additionalProperties: false,
} as const

const verifyOutputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
    verdict: verdictSchema,
    orders: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          verdict: verdictSchema,
          reasons: { type: "array", items: { type: "string" } },
        },
        required: ["id", "verdict", "reasons"],
        additionalProperties: false,
      },
    },
    unattributed: { type: "array", items: { type: "string" } },
    checks: { type: "array", items: checkSchema },
  },
  required: ["runID", "verdict", "orders", "unattributed", "checks"],
  additionalProperties: false,
} as const

interface StatusEntry {
  file: string
  status?: string
}

interface DiffEntry {
  file: string
  patch: string
  additions?: number
  deletions?: number
  status?: string
}

interface TreeEvidence {
  status: StatusEntry[]
  diff: DiffEntry[]
  fingerprint: string
}

interface OrderOutcome {
  verdict: VerificationVerdict
  reasons: string[]
  checks: CheckResult[]
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "")
}

function sha1(value: string): string {
  return createHash("sha1").update(value).digest("hex")
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function tail(value: string): string {
  return value.length <= TAIL_CHARS ? value : value.slice(value.length - TAIL_CHARS)
}

/** The last non-empty line of a log, or "" when it has no content. */
function finalLine(value: string): string {
  const lines = value.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim()
    if (line.length > 0) return line
  }
  return ""
}

/**
 * The model-facing copy of a check result. Command identity and status stay
 * intact; only successful output is condensed to its final line. The ledger
 * persists the original full bounded tail, never this projection.
 */
function modelCheck(check: CheckResult): CheckResult {
  if (!check.passed || check.incomplete) return check
  return {
    ...check,
    outputTail: finalLine(check.outputTail).slice(0, MODEL_SUCCESS_TAIL_CHARS),
  }
}

function messageText(result: any): string {
  if (typeof result?.output?.output === "string") return result.output.output
  if (typeof result?.output === "string") return result.output
  const content = result?.content
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part?.type === "text" ? part.text : ""))
      .filter((text: string) => text.length > 0)
      .join("\n")
  }
  return ""
}

/** Read a bare array or an OpenCode `{ data }` envelope. Anything else is malformed. */
function entryList(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data
  }
  return undefined
}

function readStatus(value: unknown): StatusEntry[] | undefined {
  const entries = entryList(value)
  if (!entries) return undefined
  const status: StatusEntry[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") return undefined
    const file = (entry as { file?: unknown }).file
    if (typeof file !== "string" || file.length === 0) return undefined
    const state = (entry as { status?: unknown }).status
    if (state !== undefined && typeof state !== "string") return undefined
    status.push({ file, ...(state !== undefined ? { status: state } : {}) })
  }
  return status
}

function readDiff(value: unknown): DiffEntry[] | undefined {
  const entries = entryList(value)
  if (!entries) return undefined
  const diff: DiffEntry[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") return undefined
    const raw = entry as { file?: unknown; patch?: unknown; status?: unknown }
    if (typeof raw.file !== "string" || raw.file.length === 0) return undefined
    if (typeof raw.patch !== "string") return undefined
    if (raw.status !== undefined && typeof raw.status !== "string") return undefined
    diff.push({
      file: raw.file,
      patch: raw.patch,
      ...(raw.status !== undefined ? { status: raw.status } : {}),
    })
  }
  return diff
}

/**
 * A stable hash of the tree evidence: sorted `{file,status}` status entries plus
 * `{file,sha1(patch)}` diff entries. Returns undefined for malformed responses so any
 * caller fails closed instead of treating garbage as a clean tree.
 */
export function treeFingerprint(statusValue: unknown, diffValue: unknown): string | undefined {
  const status = readStatus(statusValue)
  const diff = readDiff(diffValue)
  if (!status || !diff) return undefined
  const parts = [
    ...status.map((entry) => `status ${normalizePath(entry.file)} ${entry.status ?? ""}`),
    ...diff.map((entry) => `diff ${normalizePath(entry.file)} ${sha1(entry.patch)}`),
  ].sort()
  return sha1(parts.join("\n"))
}

async function readTree(
  ctx: OrcaContext,
  signal?: AbortSignal,
): Promise<TreeEvidence | undefined> {
  try {
    // The host accepts request options on the VCS calls, including an abort
    // signal. Passing it lets a bounded display read cancel the underlying
    // work where the host supports cancellation; hosts that ignore it are
    // still bounded by the caller's race.
    const request = signal ? { signal } : undefined
    const diffInput = { mode: "working", context: 3, untracked: "files" } as any
    const [statusValue, diffValue] = await Promise.all([
      request ? ctx.vcs.status(undefined, request) : ctx.vcs.status(),
      request ? ctx.vcs.diff(diffInput, request) : ctx.vcs.diff(diffInput),
    ])
    const status = readStatus(statusValue)
    const diff = readDiff(diffValue)
    if (!status || !diff) return undefined
    const fingerprint = treeFingerprint(statusValue, diffValue)
    if (!fingerprint) return undefined
    return { status, diff, fingerprint }
  } catch {
    return undefined
  }
}

/** The current working-tree fingerprint, or undefined when the VCS response is unusable. */
export async function currentTreeFingerprint(
  ctx: OrcaContext,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const tree = await readTree(ctx, signal)
  return tree?.fingerprint
}

/**
 * How long a completed display fingerprint stays usable. Panels refetch in
 * bursts and a doctor retry follows quickly; a short window collapses that
 * work without ever pretending an old tree is current for long.
 */
export const DISPLAY_FINGERPRINT_TTL_MS = 1000

/**
 * A display read is bounded even when the host's VCS never answers. The
 * accessor returns "unavailable" instead of wedging every panel refresh; the
 * bound stays below the doctor's own check timeout so doctor reports the VCS
 * evidence as unavailable rather than a generic timeout.
 */
export const DISPLAY_FINGERPRINT_TIMEOUT_MS = 1500

/**
 * True when a display view must compare the stored verdicts with the current
 * tree. With no verdict on any run there is nothing to mark stale, so the
 * caller can skip the VCS read entirely.
 */
export function needsCurrentFingerprint(runs: readonly Run[]): boolean {
  return runs.some((run) => run.orders.some((order) => order.verify !== undefined))
}

interface DisplayFingerprintCache {
  at: number
  fingerprint: string | undefined
}

interface DisplayFingerprintFlight {
  pending: Promise<string | undefined>
  controller: AbortController
  timedOut: boolean
}

/** Distinguishes an actual `undefined` fingerprint from a timeout. */
const DISPLAY_FINGERPRINT_TIMEOUT = Symbol("display-fingerprint-timeout")

/**
 * Display-only fingerprint state, per plugin context. A `WeakMap` keeps the
 * cache attached to the context that owns the VCS surface and lets it be
 * collected with the plugin.
 */
const displayFingerprintCache = new WeakMap<object, DisplayFingerprintCache>()
const displayFingerprintFlight = new WeakMap<object, DisplayFingerprintFlight>()

export interface DisplayFingerprintOptions {
  /** Cache clock in milliseconds; tests pass a deterministic value. */
  now?: number
  /** Cache lifetime; defaults to DISPLAY_FINGERPRINT_TTL_MS. */
  ttlMs?: number
  /** Bound for one display read; defaults to DISPLAY_FINGERPRINT_TIMEOUT_MS. */
  timeoutMs?: number
}

/**
 * The fingerprint used by display surfaces (`orca.state`, doctor): briefly
 * cached and single-flight per context, so a burst of panel refreshes or a
 * doctor retry never multiplies tree reads.
 *
 * Verification must not use this: `orca_verify` reads the tree directly
 * before and after its checks, because a stale display value could mask a
 * check that changed the working tree.
 */
export async function displayTreeFingerprint(
  ctx: OrcaContext,
  options: DisplayFingerprintOptions = {},
): Promise<string | undefined> {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DISPLAY_FINGERPRINT_TTL_MS
  const timeoutMs = options.timeoutMs ?? DISPLAY_FINGERPRINT_TIMEOUT_MS

  const cached = displayFingerprintCache.get(ctx)
  if (cached && now - cached.at < ttlMs) return cached.fingerprint

  // Reuse the in-flight read even after the TTL: a slow VCS must not be
  // multiplied by another panel refresh or a doctor retry.
  const flight = displayFingerprintFlight.get(ctx)
  if (flight) return flight.pending

  const controller = new AbortController()
  const current: DisplayFingerprintFlight = {
    pending: undefined as unknown as Promise<string | undefined>,
    controller,
    timedOut: false,
  }

  const work = (async () => {
    const fingerprint = await currentTreeFingerprint(ctx, controller.signal)
    // A timed-out read was abandoned and negatively cached. If it answers
    // later, its value describes an older moment and must not replace the
    // cache a newer, healthy read may already have populated.
    if (!current.timedOut) {
      displayFingerprintCache.set(ctx, {
        at: options.now ?? Date.now(),
        fingerprint,
      })
    }
    return fingerprint
  })()

  // Every caller joins this bounded promise, never the raw VCS work.
  const bounded = (async (): Promise<string | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await Promise.race([
        work,
        new Promise<typeof DISPLAY_FINGERPRINT_TIMEOUT>((resolve) => {
          timer = setTimeout(() => resolve(DISPLAY_FINGERPRINT_TIMEOUT), timeoutMs)
        }),
      ])
      if (outcome === DISPLAY_FINGERPRINT_TIMEOUT) {
        current.timedOut = true
        // Cancel the host read where it supports cancellation. A host that
        // ignores the signal is still unblocked by the race above.
        try {
          controller.abort()
        } catch {
          // A host abort shim may throw; the caller is already unblocked.
        }
        // Throttle retry multiplication while the VCS is unavailable: a burst
        // of refreshes shares this negative result for one cache window, then
        // a later call gets a fresh chance to recover.
        displayFingerprintCache.set(ctx, {
          at: options.now ?? Date.now(),
          fingerprint: undefined,
        })
        return undefined
      }
      return outcome
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (displayFingerprintFlight.get(ctx) === current) {
        displayFingerprintFlight.delete(ctx)
      }
    }
  })()

  current.pending = bounded
  displayFingerprintFlight.set(ctx, current)
  return bounded
}

/** An absolute, non-empty path normalized for comparisons, or undefined for invalid evidence. */
function absolutePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) return undefined
  return resolve(value)
}

/** The normalized path of `target` inside `root` ("" for the root itself), or undefined. */
function pathWithin(root: string, target: string): string | undefined {
  const rel = relative(root, target)
  if (rel === "" || rel === ".") return ""
  const normalized = normalizePath(rel)
  if (isAbsolute(rel) || normalized === ".." || normalized.startsWith("../")) return undefined
  return normalized
}

/**
 * Directories of the project's known checkouts (the canonical root and its worktrees), or
 * undefined when the inventory is unavailable or malformed. This corroborates that a session
 * outside the canonical root is a linked worktree of the same project, not an arbitrary path.
 */
async function knownWorktreeRoots(
  ctx: OrcaContext,
  projectID: string,
): Promise<readonly string[] | undefined> {
  const worktree = (ctx as { worktree?: { list?: unknown } }).worktree
  if (!worktree || typeof worktree.list !== "function") return undefined
  try {
    const value = await (worktree.list as (input: { projectID: string }) => Promise<unknown>)({
      projectID,
    })
    const entries = entryList(value)
    if (!entries) return undefined
    const roots: string[] = []
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object") return undefined
      const directory = absolutePath((entry as { directory?: unknown }).directory)
      if (!directory) return undefined
      roots.push(directory)
    }
    return roots
  } catch {
    return undefined
  }
}

/**
 * A working-copy-relative prefix for the session directory, or undefined when the session
 * does not live in a repository checkout OpenCode resolved for this project. Orders declare
 * paths relative to their session, while VCS reports paths relative to the actual worktree
 * root, so attribution must translate between them.
 *
 * `project.directory` is OpenCode's working-copy root (the canonical checkout or a linked
 * worktree); `project.canonical` alone is only the main checkout. A directory outside the
 * canonical root is accepted only when `project.directory` contains it and the project's
 * worktree inventory lists that root. Missing or malformed evidence fails closed.
 */
async function scopePrefix(ctx: OrcaContext): Promise<string | undefined> {
  const location = (ctx as { location?: any }).location
  if (!location || typeof location !== "object") return undefined
  const directory = absolutePath(location?.directory)
  const canonical = absolutePath(location?.project?.canonical)
  const worktree = absolutePath(location?.project?.directory)
  if (!directory || !canonical || !worktree) return undefined

  const prefix = pathWithin(worktree, directory)
  if (prefix === undefined) return undefined

  // The canonical checkout needs no further proof: its working-copy root is the project root.
  if (resolve(worktree) === resolve(canonical)) return prefix

  // A linked worktree must be a known checkout of this project, not just an arbitrary path.
  const projectID = location?.project?.id
  if (typeof projectID !== "string" || projectID.length === 0) return undefined
  const roots = await knownWorktreeRoots(ctx, projectID)
  if (!roots || !roots.some((root) => resolve(root) === resolve(worktree))) return undefined
  return prefix
}

/**
 * Match a changed repo-relative path against an order's session-relative scope.
 * The session prefix stays a literal path: only the declared scope is parsed as
 * a glob, so a directory name containing glob characters cannot change it.
 */
function pathInOrderScope(file: string, scope: string, prefix: string): boolean {
  const path = normalizePath(file)
  const base = normalizePath(prefix)
  if (base.length === 0) return pathMatchesScope(path, scope)
  if (!path.startsWith(`${base}/`)) return false
  return pathMatchesScope(path.slice(base.length + 1), scope)
}

async function hasVcsProvider(ctx: OrcaContext): Promise<boolean> {
  try {
    if (typeof (ctx.vcs as { get?: unknown }).get !== "function") return false
    const info = (await (ctx.vcs as any).get()) as any
    const data = info?.data
    const provider =
      data !== null && typeof data === "object" ? data?.provider : undefined
    const value = provider ?? info?.provider
    return typeof value === "string" && value.length > 0
  } catch {
    return false
  }
}

function checkResult(result: any, command: string): CheckResult {
  const exitCode = result?.output?.exitCode
  const running =
    result?.output?.shellID !== undefined && result?.output?.shellID !== null
  // A background shell or a tool response without an exit code is incomplete evidence.
  const incomplete = running || typeof exitCode !== "number"
  const passed = !incomplete && exitCode === 0
  const output = messageText(result)
  return {
    name: command,
    passed,
    incomplete,
    outputTail: tail(running ? `still running in the background\n${output}` : output),
  }
}

interface Attribution {
  order?: Order
  path: string
  ambiguous?: string
}

/**
 * Attribute current changes to orders. A path that was already dirty at baseline and changed
 * again is attributed to its order but marked ambiguous: a patch hash cannot prove which
 * hunks the child added.
 */
function attribute(
  run: Run,
  current: readonly DiffEntry[],
  currentStatus: readonly StatusEntry[],
  prefix: string,
): { attributed: Attribution[]; unattributed: string[] } {
  const baselinePaths = new Set((run.baseline?.paths ?? []).map(normalizePath))
  const baselineHashes = new Map(
    (run.baseline?.entries ?? []).map((entry) => [normalizePath(entry.path), entry.hash]),
  )

  const paths = unique([
    ...current.map((entry) => normalizePath(entry.file)),
    ...currentStatus.map((entry) => normalizePath(entry.file)),
  ])
  const patchHash = new Map(current.map((entry) => [normalizePath(entry.file), sha1(entry.patch)]))

  const attributed: Attribution[] = []
  const unattributed: string[] = []

  for (const path of paths) {
    const dirtyAtBaseline = baselinePaths.has(path)
    const previousHash = baselineHashes.get(path)
    const nowHash = patchHash.get(path)
    const changedNow =
      !dirtyAtBaseline ||
      previousHash === undefined ||
      nowHash === undefined ||
      previousHash !== nowHash
    if (!changedNow) continue

    const owners = run.orders.filter((order) =>
      order.files.some((scope) => pathInOrderScope(path, scope, prefix)),
    )

    if (owners.length === 0) {
      unattributed.push(path)
      continue
    }
    for (const order of owners) {
      attributed.push({
        order,
        path,
        ...(dirtyAtBaseline ? { ambiguous: "file had pre-existing changes at baseline" } : {}),
      })
    }
    if (owners.length > 1) {
      for (const entry of attributed) {
        if (entry.path === path) entry.ambiguous = "path matches more than one order"
      }
    }
  }

  return { attributed, unattributed: unique(unattributed) }
}

async function runCheck(
  context: { tool: { call: (name: string, input: unknown) => Effect.Effect<any, any> } },
  command: string,
): Promise<CheckResult> {
  try {
    const result = await Effect.runPromise(
      context.tool.call("shell", {
        command,
        timeout: CHECK_TIMEOUT_MS,
      }) as any,
    )
    return checkResult(result, command)
  } catch (error) {
    return {
      name: command,
      passed: false,
      incomplete: true,
      outputTail: tail(`check could not start: ${String(error)}`),
    }
  }
}

function orderChecks(order: Order, checks: readonly CheckResult[], defaults: readonly string[]): CheckResult[] {
  const names = new Set(order.acceptance.length > 0 ? order.acceptance : defaults)
  return checks.filter((check) => names.has(check.name))
}

/**
 * How one order is treated at verify time. A report-only order must be
 * established from current trust; when that trust is gone the order fails
 * closed instead of falling through to the write path (where default checks
 * could otherwise "verify" a report-only order).
 */
type OrderMode = "write" | "report" | "trust-missing" | "unscoped"

function orderMode(order: Order, trusted: ReadonlySet<string>): OrderMode {
  if (order.files.length > 0) return "write"
  if (trusted.has(order.agent)) return "report"
  if (order.reportOnly === true || DEFAULT_READ_ONLY_AGENT_IDS.has(order.agent)) {
    return "trust-missing"
  }
  // An empty-files order on any other agent is a legacy/unmarked read-only
  // request, never a write order that default checks could "verify".
  return "unscoped"
}

/**
 * A report is well-formed evidence only when the tracker's status footer says
 * `done`. A returned report with no recognizable status (or needs-review) is
 * malformed and must not become `reviewed`.
 */
function reportIsDone(order: Order): boolean {
  const status = order.report?.status ?? reportStatusFromNote(order.note)
  return status === "done"
}

function verdictFor(
  order: Order,
  checks: readonly CheckResult[],
  attributed: readonly Attribution[],
  unattributed: readonly string[],
  defaults: readonly string[],
  prefix: string,
  mode: OrderMode,
): OrderOutcome {
  const reasons: string[] = []
  // Report-only orders run no acceptance checks: their evidence is the report.
  const ownChecks = mode === "write" ? orderChecks(order, checks, defaults) : []

  if (order.stage === "failed") reasons.push("order failed")
  if (order.stage === "needs-input") reasons.push("order needs input")
  if (order.stage === "running" || order.stage === "queued" || order.stage === "verifying") {
    reasons.push("order is still running")
  }
  if (mode === "trust-missing") {
    reasons.push(`read-only agent trust unavailable: ${order.agent}`)
  } else if (mode === "unscoped") {
    reasons.push(`order declares no files but its agent is not a trusted read-only agent: ${order.agent}`)
  }

  if (mode === "write") {
    const ambiguous = attributed.filter((entry) => entry.order?.id === order.id && entry.ambiguous)
    for (const entry of ambiguous) reasons.push(`${entry.path}: ${entry.ambiguous}`)

    const outOfScope = attributed.filter(
      (entry) =>
        entry.order?.id === order.id &&
        !order.files.some((scope) => pathInOrderScope(entry.path, scope, prefix)),
    )
    for (const entry of outOfScope) reasons.push(`${entry.path}: outside the order's scope`)

    for (const scope of order.files) {
      const problem = scopePatternProblem(scope)
      if (problem) reasons.push(`unsupported file scope "${scope}": ${problem}`)
    }

    if (ownChecks.length === 0) reasons.push("no acceptance checks")
    for (const check of ownChecks) {
      if (check.incomplete) reasons.push(`check did not finish: ${check.name}`)
      else if (!check.passed) reasons.push(`check failed: ${check.name}`)
    }
    if (unattributed.length > 0) reasons.push("run has unattributed changes")
  } else if (mode === "report") {
    // A report-only order has no write scope, so an unrelated tree change can
    // never be attributed to it: its own evidence is the report footer. The
    // run-level verdict still reports `unattributed`, and a report can never
    // turn a run into `verified`.
    const doneStage = order.stage === "returned" || order.stage === "verified"
    if (doneStage && !reportIsDone(order)) {
      reasons.push("report is not a well-formed done report (needs review)")
    }
  }

  // Only a completed non-zero exit is a failure. An incomplete check is missing evidence.
  const failed =
    order.stage === "failed" ||
    (mode === "write" && ownChecks.some((check) => !check.incomplete && !check.passed))
  if (failed) return { verdict: "failed", reasons: unique(reasons), checks: ownChecks }
  if (reasons.length > 0) return { verdict: "unverified", reasons: unique(reasons), checks: ownChecks }
  if (mode !== "write") return { verdict: "reviewed", reasons: [], checks: [] }
  return { verdict: "verified", reasons: [], checks: ownChecks }
}

/**
 * Run-level outcome. `verified` requires at least one proof and every order to
 * be proof (`verified`) or a reviewed report; unattributed changes block it.
 * A run of nothing but reviewed reports is `reviewed`, never `verified`.
 */
function combinedVerdict(
  orders: readonly { verdict: VerificationVerdict }[],
  unattributedCount: number,
  hasFileScopedVerification: boolean,
): VerificationVerdict {
  if (orders.some((order) => order.verdict === "failed")) return "failed"
  if (orders.length === 0) return "unverified"
  if (orders.every((order) => order.verdict === "reviewed")) return "reviewed"
  const verified =
    hasFileScopedVerification &&
    orders.some((order) => order.verdict === "verified") &&
    orders.every(
      (order) => order.verdict === "verified" || order.verdict === "reviewed",
    ) &&
    unattributedCount === 0
  return verified ? "verified" : "unverified"
}

function resultFor(
  run: Run,
  perOrder: Map<string, OrderOutcome>,
  unattributed: string[],
  checks: CheckResult[],
): VerifyOutput {
  const orders = run.orders.map((order) => ({
    id: order.id,
    verdict: perOrder.get(order.id)?.verdict ?? "unverified",
    reasons: perOrder.get(order.id)?.reasons ?? ["not evaluated"],
  }))
  const hasFileScopedVerification = run.orders.some(
    (order) => order.files.length > 0 && perOrder.get(order.id)?.verdict === "verified",
  )
  const verdict = combinedVerdict(orders, unattributed.length, hasFileScopedVerification)
  // The verdict and attribution are the actionable result; successful command
  // logs are stored evidence, not something the model must re-read.
  return { runID: run.id, verdict, orders, unattributed, checks: checks.map(modelCheck) }
}

function isOpenStage(stage: Order["stage"]): boolean {
  return stage === "queued" || stage === "running" || stage === "verifying"
}

function unverifiedOutcomes(run: Run, reason: string): Map<string, OrderOutcome> {
  const perOrder = new Map<string, OrderOutcome>()
  for (const order of run.orders) {
    if (order.stage === "failed") {
      perOrder.set(order.id, { verdict: "failed", reasons: ["order failed"], checks: [] })
    } else {
      perOrder.set(order.id, { verdict: "unverified", reasons: [reason], checks: [] })
    }
  }
  return perOrder
}

/** A safe diagnostics token for a fail-closed reason; never the reason text itself. */
function failClosedCode(reason: string): string {
  switch (reason) {
    case "unsupported session location":
      return "location"
    case "no VCS evidence":
      return "no_vcs"
    case "no baseline evidence":
      return "no_baseline"
    case "run is no longer available":
      return "run_missing"
    case "orders resumed during verification":
      return "orders_resumed"
    case "acceptance checks changed the working tree":
      return "tree_changed"
    default:
      return "fail_closed"
  }
}

/** What a guarded verdict write actually did, so the caller can stay honest. */
interface VerdictPersistResult {
  /** Order ids skipped because the durable order no longer matched the snapshot. */
  skipped: Set<string>
  /** The run was gone when the serialized write ran. */
  missing: boolean
}

/**
 * Deep equality for persisted order data. Optional keys set to `undefined` are
 * treated as absent, matching what the ledger stores. A snapshot is only safe
 * to persist while every persisted field is still what the verdict was
 * computed from.
 */
function sameOrderContent(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameOrderContent(value, right[index]))
  }

  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a).filter((key) => a[key] !== undefined)
  const otherKeys = Object.keys(b).filter((key) => b[key] !== undefined)
  if (keys.length !== otherKeys.length) return false
  return keys.every(
    (key) =>
      Object.hasOwn(b, key) && b[key] !== undefined && sameOrderContent(a[key], b[key]),
  )
}

/**
 * Fields that only describe display metadata, not the work a verdict was
 * computed from. A live usage/model refresh may land between the verification
 * snapshot and its guarded write; that must not discard a real proof.
 */
function verdictSnapshot(order: Order): Record<string, unknown> {
  const copy = { ...(order as unknown as Record<string, unknown>) }
  delete copy.tokens
  delete copy.usage
  delete copy.cost
  delete copy.sessionModel
  return copy
}

/** Compare everything that defines the work, ignoring display-only metrics. */
function sameOrderForVerdict(left: Order, right: Order): boolean {
  return sameOrderContent(verdictSnapshot(left), verdictSnapshot(right))
}

const CHANGED_DURING_VERIFICATION = "order changed during verification"
const RUN_GONE_DURING_VERIFICATION = "run is no longer available"

/**
 * A verdict is only the caller's result when it was actually written for the
 * state it was computed from. When a concurrent report, resume or rebinding
 * made the guard skip an order, say so instead of returning a stale verdict.
 */
function honestVerdictOutput(
  output: VerifyOutput,
  persisted: VerdictPersistResult,
  fileScopedOrderIDs: ReadonlySet<string>,
): VerifyOutput {
  if (!persisted.missing && persisted.skipped.size === 0) return output

  const orders = output.orders.map((order) => {
    if (persisted.missing) {
      return {
        id: order.id,
        verdict: "unverified" as Verdict,
        reasons: [RUN_GONE_DURING_VERIFICATION],
      }
    }
    if (!persisted.skipped.has(order.id)) return order
    return {
      id: order.id,
      verdict: "unverified" as Verdict,
      reasons: unique([CHANGED_DURING_VERIFICATION, ...order.reasons]),
    }
  })

  const hasFileScopedVerification = orders.some(
    (order) => fileScopedOrderIDs.has(order.id) && order.verdict === "verified",
  )
  return {
    ...output,
    verdict: combinedVerdict(orders, output.unattributed.length, hasFileScopedVerification),
    orders,
  }
}

/**
 * One revision of evidence: each order gets its verdict, checks, attribution
 * and fingerprint.
 *
 * The snapshot is the run the outcomes were computed from, not necessarily the
 * run in storage now. The guard therefore runs inside `store.update`, under
 * the ledger's per-run write queue: if a child report, resume, failure or
 * rebinding landed after the snapshot, that order is skipped rather than
 * overwritten. Checking before queueing (or re-reading before writing) would
 * leave the same race open.
 */
async function persistVerdicts(
  store: LedgerStore,
  snapshot: Run,
  perOrder: Map<string, OrderOutcome>,
  attributed: readonly Attribution[],
  unattributed: readonly string[],
  fingerprint: string | undefined,
): Promise<VerdictPersistResult> {
  const skipped = new Set<string>()
  let applied = 0

  const observed = await store.update(snapshot.id, (next) => {
    const byId = new Map(next.orders.map((order) => [order.id, order]))
    for (const [orderID, outcome] of perOrder) {
      const order = byId.get(orderID)
      const before = snapshot.orders.find((candidate) => candidate.id === orderID)
      // The guard is inside the serialized write. A report, resume or
      // rebinding that landed after the snapshot was taken must not be
      // overwritten by a verdict computed from older state.
      if (!order || !before || !sameOrderForVerdict(order, before)) {
        skipped.add(orderID)
        continue
      }
      const attributedPaths = attributed
        .filter((entry) => entry.order?.id === order.id)
        .map((entry) => entry.path)
      const verify: VerifyResult = {
        verdict: outcome.verdict,
        reasons: outcome.reasons,
        checks: outcome.checks,
        attributed: unique(attributedPaths),
        unattributed: [...unattributed],
        ...(fingerprint !== undefined ? { fingerprint } : {}),
        at: Date.now(),
      }
      order.verify = verify
      if (outcome.verdict === "verified") order.stage = "verified"
      else if (outcome.verdict === "failed") order.stage = "failed"
      else if (outcome.verdict === "reviewed") {
        // A reviewed order keeps its done stage (`returned`); it is deliberately
        // never labelled `verified`. An older record that still says verified is
        // moved back to its truthful done stage.
        if (order.stage !== "returned") order.stage = "returned"
      } else if (order.stage !== "needs-input" && !isOpenStage(order.stage)) {
        order.stage = "returned"
      }
      if (outcome.reasons.length > 0) order.note = tail(outcome.reasons.join(" · "))
      applied += 1
    }

    // Persist the run-level result additively for read models (the desktop
    // timeline). Only a verification that actually wrote at least one order
    // updates it, so a fully skipped stale verdict never claims the run.
    if (applied > 0) {
      const outcomes = [...perOrder.values()]
      const complete = skipped.size === 0 && outcomes.length === next.orders.length
      const failed = outcomes.some((outcome) => outcome.verdict === "failed")
      const hasFileScopedVerification = next.orders.some(
        (order) =>
          order.files.length > 0 && perOrder.get(order.id)?.verdict === "verified",
      )
      next.verdict = failed
        ? "failed"
        : complete
          ? combinedVerdict(outcomes, unattributed.length, hasFileScopedVerification)
          : "unverified"
      next.verifiedAt = Date.now()
    }
  })

  if (observed === undefined) {
    return { skipped: new Set(), missing: true }
  }
  return { skipped, missing: false }
}

/**
 * Register the `orca_verify` tool as direct-only (`codemode: false`). Verification reads
 * and writes durable evidence, so it must never run as an inline Code Mode side effect.
 *
 * Code Mode boundary: batched reads of existing run and child state belong to the separate
 * `orca_status` tool; enabling Code Mode here would let a single script bypass run-scoped
 * proof or steer a worker.
 */
export async function registerVerify(
  ctx: OrcaContext,
  store: LedgerStore,
  options: OrcaOptions = {},
  registrations: OrcaRegistration[] = [],
  missions?: MissionLookup,
): Promise<void> {
  const defaults = (options.defaultChecks ?? []).filter((command) => command.trim().length > 0)

  /**
   * Fail closed: no order may keep an old `verified` verdict when the evidence needed to
   * verify is missing. Returns the unverified output and persists the same evidence once.
   */
  async function failClosed(
    run: Run,
    reason: string,
    checks: CheckResult[] = [],
    fingerprint: string | undefined = undefined,
  ): Promise<VerifyOutput> {
    const perOrder = unverifiedOutcomes(run, reason)
    // Keep each order's own checks in evidence when checks already ran.
    for (const order of run.orders) {
      const outcome = perOrder.get(order.id)
      if (outcome) outcome.checks = orderChecks(order, checks, defaults)
    }
    const persisted = await persistVerdicts(store, run, perOrder, [], [], fingerprint)
    // Fail closed stays fail closed: if storage moved under us, the caller
    // must not trust the verdict computed from the older snapshot.
    const fileScopedOrderIDs = new Set(
      run.orders.filter((order) => order.files.length > 0).map((order) => order.id),
    )
    return honestVerdictOutput(
      resultFor(run, perOrder, [], checks),
      persisted,
      fileScopedOrderIDs,
    )
  }

  const registration = await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      description: VERIFY_DESCRIPTION,
      input: verifyInputSchema as any,
      output: verifyOutputSchema as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const rootSessionID = context.sessionID
        const elapsed = (): number => Math.max(0, Date.now() - startedAt)

        /** Set only for an accepted coordinator call, never the main legacy path. */
        let progressSessionID: string | undefined
        const noteAcceptedProgress = (): void => {
          const sessionID = progressSessionID
          if (sessionID === undefined) return
          try {
            const pending = missions?.noteProgress?.(sessionID)
            if (pending) void pending.catch(() => undefined)
          } catch {
            // Best effort only.
          }
        }

        const emitVerdict = (
          output: VerifyOutput,
          errorCode?: string,
          errorKind?: DiagnosticErrorKind,
        ): void => {
          const incomplete = output.checks.some((check) => check.incomplete === true)
          // `reviewed` is a successful terminal outcome for a report-only run.
          // The diagnostics schema publishes only the three proof verdicts, so
          // the event omits `verdict` rather than inventing one.
          const reviewed = output.verdict === "reviewed"
          const outcome =
            output.verdict === "verified" || reviewed
              ? "ok"
              : output.verdict === "failed"
                ? "error"
                : "incomplete"
          const code =
            errorCode ??
            (output.verdict === "verified" || reviewed
              ? undefined
              : incomplete
                ? "check_incomplete"
                : output.verdict === "failed"
                  ? "acceptance_failed"
                  : "unverified")
          const kind =
            errorKind ??
            (output.verdict === "verified" || reviewed
              ? undefined
              : incomplete
                ? "timeout"
                : output.verdict === "failed"
                  ? "unknown"
                  : "unavailable")
          emitDiagnostic(ctx, {
            event: "verify.ok",
            runID: output.runID,
            rootSessionID,
            durationMs: elapsed(),
            outcome,
            ...(code !== undefined ? { errorCode: code } : {}),
            ...(kind !== undefined ? { errorKind: kind } : {}),
            data: {
              orders: output.orders.length,
              ...(output.verdict === "verified" ||
              output.verdict === "unverified" ||
              output.verdict === "failed"
                ? { verdict: output.verdict }
                : {}),
            },
          })
          // Every accepted coordinator output is real progress; a finalized
          // mission must not be revived by its own rejection path.
          if (errorCode !== "mission_inactive") noteAcceptedProgress()
        }

        const resolveControl = () =>
          resolveCaller(
            missions,
            context.agent === undefined ? undefined : String(context.agent),
            context.sessionID,
          )
        const stillAuthorized = async (run: Run): Promise<boolean> => {
          const current = await resolveControl()
          if (current.role === "coordinator") return !current.terminal
          // A main session may only verify its own legacy run.
          if (current.role === "main") return run.rootSessionID === context.sessionID
          return false
        }
        /**
         * A result for a mission that finished while verification was running.
         * It is deliberately not persisted: a finalized mission must not gain a
         * new verdict from work it no longer owns.
         */
        const inactiveOutput = (
          current: Run,
          reason: string,
          checks: CheckResult[] = [],
        ): VerifyOutput => {
          const orders = current.orders.map((order) => ({
            id: order.id,
            verdict: (order.stage === "failed" ? "failed" : "unverified") as Verdict,
            reasons: [reason],
          }))
          const failed = orders.some((order) => order.verdict === "failed")
          return {
            runID: current.id,
            verdict: failed ? "failed" : "unverified",
            orders,
            unattributed: [],
            checks: checks.map(modelCheck),
          }
        }

        const failClosedOutput = async (
          current: Run,
          reason: string,
          checks: CheckResult[] = [],
          fingerprint: string | undefined = undefined,
        ): Promise<VerifyOutput> => {
          // Re-check before any verdict write. The mission can finalize while a
          // baseline is being captured or a check is running.
          if (!(await stillAuthorized(current))) {
            emitDiagnostic(ctx, {
              event: "verify.error",
              runID: current.id,
              rootSessionID,
              durationMs: elapsed(),
              outcome: "error",
              errorKind: "unavailable",
              errorCode: "mission_inactive",
              data: { phase: "authority" },
            })
            const output = inactiveOutput(current, "mission is no longer active", checks)
            emitVerdict(output, "mission_inactive", "unavailable")
            return output
          }
          let output: VerifyOutput
          try {
            output = await failClosed(current, reason, checks, fingerprint)
          } catch (error) {
            emitDiagnostic(ctx, {
              event: "verify.error",
              runID: current.id,
              rootSessionID,
              durationMs: elapsed(),
              outcome: "error",
              errorKind: "storage",
              errorCode: "persist",
              data: { phase: "attribution" },
            })
            throw error
          }
          emitVerdict(output, failClosedCode(reason), "unavailable")
          return output
        }

        // Verification is normally coordinator-only, decided by the live mission
        // binding. The one exception is the upgrade path: the main session may
        // verify a run it roots itself (a pre-refactor legacy run).
        const authority = await resolveControl()
        const legacyMain = authority.role === "main"
        if (authority.role !== "coordinator" && !legacyMain) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "validation",
            errorCode: "agent",
          })
          throw controlAuthorityError("orca_verify", authority)
        }
        if (authority.role === "coordinator" && authority.terminal) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "validation",
            errorCode: "terminal",
          })
          throw controlAuthorityError("orca_verify", authority)
        }
        if (authority.role === "coordinator") progressSessionID = context.sessionID
        if (legacyMain) {
          const session = await ctx.session.get({ sessionID: context.sessionID })
          if (session?.parentID) {
            emitDiagnostic(ctx, {
              event: "verify.error",
              rootSessionID,
              durationMs: elapsed(),
              outcome: "error",
              errorKind: "validation",
              errorCode: "agent",
            })
            throw controlAuthorityError("orca_verify", authority)
          }
        }

        const input = (raw ?? {}) as VerifyInput
        const requested =
          typeof input.runID === "string" && input.runID.trim().length > 0
            ? input.runID.trim()
            : undefined
        const run = await (requested
          ? store.get(requested)
          : store.active(context.sessionID)
        ).catch((error) => {
          emitDiagnostic(ctx, {
            event: "verify.error",
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "storage",
            errorCode: "lookup",
          })
          throw error
        })
        if (!run) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "validation",
            errorCode: requested ? "run_not_found" : "no_active_run",
          })
          throw new Error(
            requested
              ? `Orca run not found: ${requested}`
              : "No active Orca run to verify for this session.",
          )
        }
        if (run.rootSessionID !== context.sessionID) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            runID: run.id,
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "validation",
            errorCode: "session_mismatch",
          })
          // A main session only owns its legacy root. A mission run belongs to
          // its coordinator, so the main session still gets the delegate hint.
          throw legacyMain
            ? controlAuthorityError("orca_verify", authority)
            : new Error("Orca run belongs to another session.")
        }

        emitDiagnostic(ctx, {
          event: "verify.start",
          runID: run.id,
          rootSessionID,
          data: { orders: run.orders.length },
        })

        // A fan-out run is read-only by construction: its orders declare no
        // files and carry no acceptance checks, so there is nothing to verify.
        // Return the verdict without persisting it: the run may still be
        // running, and a fan-out ledger is never verification evidence.
        if (run.fanout === true) {
          const reason =
            "fan-out runs are read-only and carry no acceptance checks; nothing to verify"
          const output: VerifyOutput = {
            runID: run.id,
            verdict: "unverified",
            orders: run.orders.map((order) => ({
              id: order.id,
              verdict: "unverified",
              reasons: [reason],
            })),
            unattributed: [],
            checks: [],
          }
          emitVerdict(output)
          return { output }
        }

        // Do not run checks while children are still writing.
        const openOrders = run.orders.filter((order) => isOpenStage(order.stage))
        if (openOrders.length > 0) {
          const failed = run.orders.some((order) => order.stage === "failed")
          const output: VerifyOutput = {
            runID: run.id,
            verdict: failed ? "failed" : "unverified",
            orders: run.orders.map((order) => ({
              id: order.id,
              verdict: order.stage === "failed" ? "failed" : "unverified",
              reasons: [order.stage === "failed" ? "order failed" : "order is still running"],
            })),
            unattributed: [],
            checks: [],
          }
          emitVerdict(output, "open_orders", "unavailable")
          return { output }
        }

        // Orders name paths relative to the session, VCS names them relative to the repo.
        const prefix = await scopePrefix(ctx)
        if (prefix === undefined) {
          return { output: await failClosedOutput(run, "unsupported session location") }
        }

        // Read-only trust is a live fact. An order that looks report-only but
        // whose agent trust is gone is handled fail-closed, never as a write.
        const trusted = readOnlyAgentIds(ctx)
        const modes = new Map<string, OrderMode>()
        for (const order of run.orders) modes.set(order.id, orderMode(order, trusted))

        // OpenCode reports an empty diff when no VCS provider exists; that is not evidence.
        if (!(await hasVcsProvider(ctx))) {
          return { output: await failClosedOutput(run, "no VCS evidence") }
        }

        if (
          !run.baseline ||
          !Array.isArray(run.baseline.entries) ||
          !Array.isArray(run.baseline.paths)
        ) {
          return { output: await failClosedOutput(run, "no baseline evidence") }
        }

        const pre = await readTree(ctx)
        if (!pre) {
          return { output: await failClosedOutput(run, "no VCS evidence") }
        }

        const commands = unique(
          run.orders.flatMap((order) =>
            modes.get(order.id) === "write"
              ? order.acceptance.length > 0
                ? order.acceptance
                : defaults
              : [],
          ),
        )
        const checks: CheckResult[] = []
        for (const command of commands) {
          checks.push(await runCheck(context as any, command))
        }

        // A child can resume during a long check. Re-read the run before trusting anything.
        const latest = await store.get(run.id).catch((error) => {
          emitDiagnostic(ctx, {
            event: "verify.error",
            runID: run.id,
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "storage",
            errorCode: "reload",
            data: { phase: "checks" },
          })
          throw error
        })
        if (!latest) {
          return {
            output: await failClosedOutput(run, "run is no longer available", checks, pre.fingerprint),
          }
        }
        if (latest.orders.some((order) => isOpenStage(order.stage))) {
          return {
            output: await failClosedOutput(
              latest,
              "orders resumed during verification",
              checks,
              pre.fingerprint,
            ),
          }
        }

        // Checks can modify fixtures, snapshots or source. Both the tree and the run must be
        // unchanged between the pre-check capture and the post-check capture.
        const post = await readTree(ctx)
        if (!post) {
          return { output: await failClosedOutput(latest, "no VCS evidence", checks) }
        }
        if (post.fingerprint !== pre.fingerprint) {
          return {
            output: await failClosedOutput(
              latest,
              "acceptance checks changed the working tree",
              checks,
              post.fingerprint,
            ),
          }
        }

        const { attributed, unattributed } = attribute(latest, post.diff, post.status, prefix)

        // Read-only trust can be withdrawn while acceptance checks run. Re-read
        // it before deciding outcomes so a report-only order is never reviewed
        // after its agent stopped being trusted.
        const finalTrusted = readOnlyAgentIds(ctx)
        const perOrder = new Map<string, OrderOutcome>()
        for (const order of latest.orders) {
          const mode = orderMode(order, finalTrusted)
          perOrder.set(
            order.id,
            verdictFor(order, checks, attributed, unattributed, defaults, prefix, mode),
          )
        }

        const result = resultFor(latest, perOrder, unattributed, checks)

        // The checks above can take a long time. Re-check the mission binding
        // immediately before the first verdict write, so a mission finalized or
        // failed during the run cannot gain a new verdict.
        if (!(await stillAuthorized(latest))) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            runID: latest.id,
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "unavailable",
            errorCode: "mission_inactive",
            data: { phase: "authority" },
          })
          const output = inactiveOutput(latest, "mission is no longer active", checks)
          emitVerdict(output, "mission_inactive", "unavailable")
          return { output }
        }

        // Persist evidence once, in one revision, with the fingerprint it was computed from.
        // The write is guarded per order inside the ledger's serialized update.
        let persisted: VerdictPersistResult
        try {
          persisted = await persistVerdicts(
            store,
            latest,
            perOrder,
            attributed,
            unattributed,
            post.fingerprint,
          )
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "verify.error",
            runID: latest.id,
            rootSessionID,
            durationMs: elapsed(),
            outcome: "error",
            errorKind: "storage",
            errorCode: "persist",
            data: { phase: "attribution" },
          })
          throw error
        }

        // A skipped order means the ledger owns newer state than the snapshot.
        // Never return `verified` for a verdict that was not written for it.
        const fileScopedOrderIDs = new Set(
          latest.orders.filter((order) => order.files.length > 0).map((order) => order.id),
        )
        const output = honestVerdictOutput(result, persisted, fileScopedOrderIDs)
        emitVerdict(output)
        return { output }
      },
    })
  })
  registrations.push(registration)
}
