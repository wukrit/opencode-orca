/**
 * Shared contracts for the Orca plugin. Pure data: no OpenCode or Effect imports,
 * so the ledger, tools, RPC and tests can depend on the same shapes.
 */

export type Stage =
  | "queued"
  | "running"
  | "returned"
  | "verifying"
  | "verified"
  | "failed"
  | "needs-input"

export type ReportStatus =
  | "done"
  | "blocked"
  | "needs-agent"
  | "needs-decision"
  | "needs-info"
  | "needs-review"
  | "unknown"

export interface CheckResult {
  name: string
  passed: boolean
  outputTail: string
  /** The check did not finish (timeout, background shell, permission); not a failure. */
  incomplete?: boolean
}

export interface ChangedFile {
  path: string
  kind?: "added" | "deleted" | "modified"
  lines?: number
}

export interface WorkReport {
  status: ReportStatus
  summary: string
  files: ChangedFile[]
  checks: CheckResult[]
  followups: string[]
  decision?: {
    question: string
    options: string[]
    recommendation?: string
  }
}

export interface BaselineEntry {
  path: string
  /** Hash of this file's patch at capture time. */
  hash: string
  additions: number
  deletions: number
  status: string
}

export interface Baseline {
  capturedAt: number
  /** Changed paths already present when the run started. */
  paths: string[]
  /** Untracked paths already present when the run started. */
  untracked: string[]
  /** Stable hash of the baseline diff, for quick "did anything change" checks. */
  diffHash: string
  /** Per-file evidence, so a file that was already dirty is not attributed to an order. */
  entries: BaselineEntry[]
}

export type Verdict = "verified" | "unverified" | "failed"

/**
 * An order- or run-level verification outcome. `reviewed` is additive: a
 * report-only order (no declared files on a trusted read-only agent) has no
 * write scope to prove, so `orca_verify` records that its report was reviewed
 * instead of claiming `verified`. It is never a synonym for proof.
 *
 * `Verdict` itself stays the three proof outcomes because the RPC/timeline
 * contracts publish those; readers that only understand `Verdict` must treat
 * `reviewed` as "not verified" and must not fail on it.
 */
export type VerificationVerdict = Verdict | "reviewed"

export interface VerifyResult {
  verdict: VerificationVerdict
  reasons: string[]
  checks: CheckResult[]
  /** Paths the run is allowed to have changed. */
  attributed: string[]
  /** Changed paths outside every order's declared files. */
  unattributed: string[]
  /** Hash of the tree evidence the verdict was computed from. */
  fingerprint?: string
  at: number
}

/** The host's five-part token breakdown for one child session. */
export interface TokenBreakdown {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface Order {
  id: string
  goal: string
  /** Expected write scope. Empty means the order may not write. */
  files: string[]
  /**
   * Set by dispatch when the order had no files and its agent was a trusted
   * read-only agent, so it is report-only by construction. Additive and
   * optional: legacy records are classified from `files` and current trust.
   */
  reportOnly?: boolean
  /** Commands that prove the order. Empty means no proof was declared. */
  acceptance: string[]
  agent: string
  /** Model requested for the child, in `provider/model#variant` form. Not proof of the model used. */
  model?: string
  prompt: string

  stage: Stage
  childSessionID?: string
  report?: WorkReport
  verify?: VerifyResult
  note?: string

  /**
   * Host-reported cumulative USD cost of the bound child session, stored exactly
   * as reported. A real `0` is a known cost; absent means the host has not
   * reported one and it is never fabricated.
   */
  cost?: number
  /**
   * Total tokens the bound child session used: input + output + reasoning +
   * cache read + cache write. Absent means the host has not reported usage;
   * it is never a fabricated zero.
   */
  tokens?: number
  /**
   * The host's five-part breakdown for the bound child session. Absent while
   * the host has not reported one (for example a legacy total-only record).
   */
  usage?: TokenBreakdown
  /**
   * The model the child session actually resolved, in `provider/model#variant`
   * form. Kept apart from the requested `model` so a missing session never
   * presents the request as fact.
   */
  sessionModel?: string
  createdAt: number
  startedAt?: number
  returnedAt?: number
}

export interface Decision {
  id: string
  question: string
  options: string[]
  recommendation?: string
  status: "open" | "answered"
  answer?: string
  at: number
}

export interface Run {
  id: string
  rootSessionID: string
  createdAt: number
  updatedAt: number
  revision: number
  baseline?: Baseline
  orders: Order[]
  decisions: Decision[]
  /** Keys of notifications already sent, so a stage change never notifies twice. */
  notified: Record<string, boolean>
  /**
   * Run-level result recorded by the last `orca_verify` write. Absent on legacy
   * records and before the first verification; never inferred by the ledger.
   * `reviewed` means every order in the run was a reviewed report-only order.
   */
  verdict?: VerificationVerdict
  /** When the run-level `verdict` was recorded. Absent when never verified. */
  verifiedAt?: number
  /**
   * True when this run was started by the read-only `orca_fanout` tool rather
   * than `orca_dispatch`. Additive and optional: old records parse as a normal
   * write run. A fan-out run has no declared files or acceptance checks, so it is
   * never verification evidence for a mission's verified final.
   */
  fanout?: boolean
}

export interface OrderView {
  id: string
  goal: string
  stage: Stage
  agent: string
  files: string[]
  /**
   * Actual model of the bound child session, `provider/model#variant`. Absent
   * when the host cannot report it; the requested model is never substituted.
   */
  model?: string
  /**
   * Total tokens the bound child session used: input + output + reasoning +
   * cache read + cache write. Absent when unavailable, never zero-filled.
   */
  tokens?: number
  /** Host-reported five-part token breakdown. Absent when unavailable. */
  usage?: TokenBreakdown
  /** Host-reported cumulative USD cost of the bound child. A real `0` is kept. */
  cost?: number
  childSessionID?: string
  verdict?: Verdict
  note?: string
  checks?: CheckResult[]
  reasons?: string[]
  returnedAt?: number
  /** Paths attribution placed on this order; used for the native Review action. */
  changedFiles?: string[]
  /** The tree changed after this order was verified. */
  stale?: boolean
}

export interface DecisionView {
  id: string
  question: string
  options: string[]
  recommendation?: string
  status: "open" | "answered"
  answer?: string
}

export interface RunView {
  id: string
  rootSessionID: string
  revision: number
  updatedAt: number
  baselineAt?: number
  orders: OrderView[]
  decisions: DecisionView[]
  unattributed: string[]
}

export interface DispatchOrderInput {
  /** Optional; generated when omitted. */
  id?: string
  goal: string
  files?: string[]
  acceptance?: string[]
  agent?: string
  model?: string
  prompt: string
}

export interface DispatchInput {
  orders: DispatchOrderInput[]
}

export interface DispatchOrderOutput {
  id: string
  childSessionID?: string
  stage: Stage
}

export interface DispatchOutput {
  runID: string
  orders: DispatchOrderOutput[]
}

export interface VerifyInput {
  /** Defaults to the active run for the calling session. */
  runID?: string
}

export interface VerifyOrderOutput {
  id: string
  verdict: VerificationVerdict
  reasons: string[]
}

export interface VerifyOutput {
  runID: string
  /** `reviewed` only when every order was a reviewed report-only order. */
  verdict: VerificationVerdict
  orders: VerifyOrderOutput[]
  unattributed: string[]
  checks: CheckResult[]
}

/** Diagnostics verbosity; `debug` is the most verbose. */
export type DiagnosticsLevel = "debug" | "info" | "warn" | "error"

/**
 * Opt-in, bounded diagnostics. Disabled by default: when omitted or when
 * `enabled` is not exactly `true`, every diagnostics call is a no-op.
 */
export interface DiagnosticsOptions {
  /** Default false. Only `true` turns diagnostics on. */
  enabled?: boolean
  /** Minimum retained level. Default "info". */
  level?: DiagnosticsLevel
  /** Ring buffer size. Default 1000; values above the hard cap of 5000 clamp. */
  maxEvents?: number
  /** Write one JSON line per accepted event to the console. Default false. */
  console?: boolean
}

export interface OrcaOptions {
  /** Hard cap on orders per dispatch. Default 8. */
  maxOrders?: number
  /** Commands used when an order declares no acceptance checks. */
  defaultChecks?: string[]
  /** Agent used when an order omits one. Default "orca-general". */
  defaultAgent?: string
  /** Read-only reviewer agent. Default "orca-reviewer". */
  reviewerAgent?: string
  /** Enable the exact-prefix `/orca <task>` prompt entry (mobile fallback). */
  mobilePrefixEntry?: boolean
  /** Enable the optional `/orca` command. */
  command?: boolean
  /**
   * Experimental: create the coordinator as a native child of the main session
   * (`parentID: mainSessionID`) instead of an independent session. Default
   * false; native children auto-report idles, so this is host-testing only.
   */
  coordinatorParent?: boolean
  /**
   * Default maximum wait for `orca_fanout({ collect })` while unfinished
   * children report. Clamped to the tool's hard maximum; default 0 reads the
   * ledger without waiting.
   */
  fanoutWaitMs?: number
  /** Default isolation for `orca_delegate`; unset means "shared". */
  missionIsolation?: "shared" | "worktree"
  /** Opt-in, redacted, bounded diagnostics. Disabled by default. */
  diagnostics?: DiagnosticsOptions
}

export interface CreateRunInput {
  rootSessionID: string
  orders: Order[]
  baseline?: Baseline
  /** Mark a read-only fan-out run. See `Run.fanout`. */
  fanout?: boolean
}

/** The subset of ctx.storage the ledger needs; keeps the ledger unit-testable. */
export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan?(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: readonly { key: string; value: unknown }[]
    next?: string
  }>
}

export interface LedgerStore {
  create(input: CreateRunInput): Promise<Run>
  get(runID: string): Promise<Run | undefined>
  active(rootSessionID: string): Promise<Run | undefined>
  list(rootSessionID: string): Promise<Run[]>
  /** Every run that still owes work or has an open decision. */
  listOpen(): Promise<Run[]>
  /** The run and order that own a child session, across every run for the root. */
  findByChild(childSessionID: string): Promise<{ run: Run; order: Order } | undefined>
  update(runID: string, mutate: (run: Run) => void): Promise<Run | undefined>
  setOrder(runID: string, orderID: string, patch: Partial<Order>): Promise<Run | undefined>
  setStage(runID: string, orderID: string, stage: Stage, patch?: Partial<Order>): Promise<Run | undefined>
  addDecision(
    runID: string,
    decision: Omit<Decision, "id" | "at" | "status">,
  ): Promise<Run | undefined>
  answerDecision(runID: string, decisionID: string, answer: string): Promise<Run | undefined>
  /** True the first time this key is marked for the run. */
  markNotified(runID: string, key: string): Promise<boolean>
  prune(rootSessionID: string): Promise<void>
}

export function orderId(index: number): string {
  return `W${index + 1}`
}

function viewTokenBreakdown(value: unknown): TokenBreakdown | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Partial<TokenBreakdown>
  const parts = [
    raw.input,
    raw.output,
    raw.reasoning,
    raw.cacheRead,
    raw.cacheWrite,
  ]
  if (
    !parts.every(
      (part) => typeof part === "number" && Number.isFinite(part) && part >= 0,
    )
  ) {
    return undefined
  }
  return {
    input: raw.input as number,
    output: raw.output as number,
    reasoning: raw.reasoning as number,
    cacheRead: raw.cacheRead as number,
    cacheWrite: raw.cacheWrite as number,
  }
}

function viewCost(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

export function toView(run: Run, currentFingerprint?: string): RunView {
  const unattributed = new Set<string>()
  for (const order of run.orders) {
    for (const path of order.verify?.unattributed ?? []) unattributed.add(path)
  }
  return {
    id: run.id,
    rootSessionID: run.rootSessionID,
    revision: run.revision,
    updatedAt: run.updatedAt,
    ...(run.baseline ? { baselineAt: run.baseline.capturedAt } : {}),
    orders: run.orders.map((order) => {
      // A verified verdict is only current when we can read the tree and its fingerprint
      // matches. An unavailable current fingerprint is not a match, and a legacy verdict
      // with no stored fingerprint must fail closed rather than compare `undefined` to
      // `undefined` as equal.
      const stale =
        order.verify !== undefined &&
        (currentFingerprint === undefined ||
          order.verify.fingerprint === undefined ||
          order.verify.fingerprint !== currentFingerprint)
      const staleReason =
        currentFingerprint === undefined
          ? "current tree state unavailable"
          : "tree changed since verification"
      const actualModel =
        typeof order.sessionModel === "string" && order.sessionModel.trim() !== ""
          ? order.sessionModel
          : undefined
      const tokens =
        typeof order.tokens === "number" &&
        Number.isFinite(order.tokens) &&
        order.tokens >= 0
          ? order.tokens
          : undefined
      const usage = viewTokenBreakdown(order.usage)
      const cost = viewCost(order.cost)
      return {
        id: order.id,
        goal: order.goal,
        stage: order.stage,
        agent: order.agent,
        files: order.files,
        // Optional view fields are omitted, never present as `undefined`. The
        // host decodes RPC output with an Effect schema where an optional key
        // must be absent; a present `undefined` fails as `rpc.invalid_output`.
        ...(actualModel !== undefined ? { model: actualModel } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(cost !== undefined ? { cost } : {}),
        ...(order.childSessionID !== undefined
          ? { childSessionID: order.childSessionID }
          : {}),
        // `reviewed` is a report-only outcome, not a proof verdict. The RPC
        // contract for this view publishes only the three proof verdicts, so a
        // reviewed order is shown without a verdict; its `verify` evidence (and
        // status.ts's `recorded` marker) still carries the review.
        ...(!stale && order.verify !== undefined && order.verify.verdict !== "reviewed"
          ? { verdict: order.verify.verdict }
          : {}),
        ...(order.note !== undefined ? { note: order.note } : {}),
        checks: order.verify?.checks ?? order.report?.checks ?? [],
        reasons: [...(order.verify?.reasons ?? []), ...(stale ? [staleReason] : [])],
        changedFiles: order.verify?.attributed ?? [],
        ...(stale ? { stale } : {}),
        ...(order.returnedAt !== undefined ? { returnedAt: order.returnedAt } : {}),
      }
    }),
    decisions: run.decisions.map((decision) => ({
      id: decision.id,
      question: decision.question,
      options: decision.options,
      status: decision.status,
      ...(decision.recommendation !== undefined
        ? { recommendation: decision.recommendation }
        : {}),
      ...(decision.answer !== undefined ? { answer: decision.answer } : {}),
    })),
    unattributed: [...unattributed].sort(),
  }
}
