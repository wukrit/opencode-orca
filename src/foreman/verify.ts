/**
 * `foreman_verify`: run-scoped verification.
 *
 * A child's "done" is a claim. This tool captures the working tree, subtracts the run's
 * baseline, attributes changed paths to the orders that declared them, runs the acceptance
 * checks, and returns an honest verdict. It fails closed: missing evidence is `unverified`,
 * a failed check or a failed child is `failed`, and only complete evidence is `verified`.
 */

import { createHash } from "node:crypto"
import { isAbsolute, relative } from "node:path"
import { Effect } from "effect"
import type { ForemanContext } from "./context.ts"
import type {
  CheckResult,
  LedgerStore,
  Order,
  Run,
  VerifyInput,
  VerifyOutput,
  VerifyResult,
  Verdict,
} from "./types.ts"
import type { ForemanOptions } from "./types.ts"

const TOOL_NAME = "foreman_verify"
const CHECK_TIMEOUT_MS = 120_000
const TAIL_CHARS = 1_000

const VERIFY_DESCRIPTION = [
  "Check a Foreman run against its baseline and acceptance checks.",
  "Captures the working tree, subtracts the run baseline, attributes changed paths to orders",
  "by their declared files, and runs the acceptance commands. Returns verified, unverified,",
  "or failed with reasons. Never call an order done without this.",
].join(" ")

const verdictSchema = {
  type: "string",
  enum: ["verified", "unverified", "failed"],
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
  verdict: Verdict
  reasons: string[]
  checks: CheckResult[]
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "")
}

function pathInScope(file: string, scope: string): boolean {
  return file === scope || file.startsWith(`${scope}/`)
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

async function readTree(ctx: ForemanContext): Promise<TreeEvidence | undefined> {
  try {
    const [statusValue, diffValue] = await Promise.all([
      ctx.vcs.status(),
      ctx.vcs.diff({ mode: "working", context: 3, untracked: "files" } as any),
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
export async function currentTreeFingerprint(ctx: ForemanContext): Promise<string | undefined> {
  const tree = await readTree(ctx)
  return tree?.fingerprint
}

/**
 * A repository-relative prefix for the session directory, or undefined when the session
 * lives outside the project root. Orders declare paths relative to their session, while VCS
 * reports paths relative to the repository root, so attribution must translate between them.
 */
function scopePrefix(ctx: ForemanContext): string | undefined {
  const location = (ctx as { location?: any }).location
  if (!location) return ""
  const directory = location?.directory
  const canonical = location?.project?.canonical
  if (
    typeof directory !== "string" ||
    directory.length === 0 ||
    typeof canonical !== "string" ||
    canonical.length === 0
  ) {
    return ""
  }
  const rel = relative(canonical, directory)
  if (rel === "" || rel === ".") return ""
  const normalized = normalizePath(rel)
  if (isAbsolute(rel) || normalized === ".." || normalized.startsWith("../")) return undefined
  return normalized
}

function orderScope(scope: string, prefix: string): string {
  const path = normalizePath(scope)
  if (prefix.length === 0) return path
  return path.length === 0 ? prefix : `${prefix}/${path}`
}

async function hasVcsProvider(ctx: ForemanContext): Promise<boolean> {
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
      order.files.some((scope) => pathInScope(path, orderScope(scope, prefix))),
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

function verdictFor(
  order: Order,
  checks: readonly CheckResult[],
  attributed: readonly Attribution[],
  unattributed: readonly string[],
  defaults: readonly string[],
  prefix: string,
): OrderOutcome {
  const reasons: string[] = []
  const ownChecks = orderChecks(order, checks, defaults)

  if (order.stage === "failed") reasons.push("order failed")
  if (order.stage === "needs-input") reasons.push("order needs input")
  if (order.stage === "running" || order.stage === "queued" || order.stage === "verifying") {
    reasons.push("order is still running")
  }

  const ambiguous = attributed.filter((entry) => entry.order?.id === order.id && entry.ambiguous)
  for (const entry of ambiguous) reasons.push(`${entry.path}: ${entry.ambiguous}`)

  const outOfScope = attributed.filter(
    (entry) =>
      entry.order?.id === order.id &&
      !order.files.some((scope) => pathInScope(entry.path, orderScope(scope, prefix))),
  )
  for (const entry of outOfScope) reasons.push(`${entry.path}: outside the order's scope`)

  if (ownChecks.length === 0) reasons.push("no acceptance checks")
  for (const check of ownChecks) {
    if (check.incomplete) reasons.push(`check did not finish: ${check.name}`)
    else if (!check.passed) reasons.push(`check failed: ${check.name}`)
  }
  if (unattributed.length > 0) reasons.push("run has unattributed changes")

  // Only a completed non-zero exit is a failure. An incomplete check is missing evidence.
  const failed =
    order.stage === "failed" || ownChecks.some((check) => !check.incomplete && !check.passed)
  if (failed) return { verdict: "failed", reasons: unique(reasons), checks: ownChecks }
  if (reasons.length > 0) return { verdict: "unverified", reasons: unique(reasons), checks: ownChecks }
  return { verdict: "verified", reasons: [], checks: ownChecks }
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
  const failed = orders.some((order) => order.verdict === "failed")
  const verified =
    !failed && orders.every((order) => order.verdict === "verified") && unattributed.length === 0
  const verdict: Verdict = failed ? "failed" : verified ? "verified" : "unverified"
  return { runID: run.id, verdict, orders, unattributed, checks }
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

/** One revision of evidence: each order gets its verdict, checks, attribution and fingerprint. */
async function persistVerdicts(
  store: LedgerStore,
  runID: string,
  perOrder: Map<string, OrderOutcome>,
  attributed: readonly Attribution[],
  unattributed: readonly string[],
  fingerprint: string | undefined,
): Promise<void> {
  await store.update(runID, (next) => {
    for (const order of next.orders) {
      const outcome = perOrder.get(order.id)
      if (!outcome) continue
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
      else if (order.stage !== "needs-input" && !isOpenStage(order.stage)) order.stage = "returned"
      if (outcome.reasons.length > 0) order.note = tail(outcome.reasons.join(" · "))
    }
  })
}

export async function registerVerify(
  ctx: ForemanContext,
  store: LedgerStore,
  options: ForemanOptions = {},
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
    await persistVerdicts(store, run.id, perOrder, [], [], fingerprint)
    return resultFor(run, perOrder, [], checks)
  }

  await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      description: VERIFY_DESCRIPTION,
      input: verifyInputSchema as any,
      output: verifyOutputSchema as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        if (String(context.agent) !== "foreman") {
          throw new Error("foreman_verify is only available to the Foreman agent.")
        }

        const input = (raw ?? {}) as VerifyInput
        const requested =
          typeof input.runID === "string" && input.runID.trim().length > 0
            ? input.runID.trim()
            : undefined
        const run = requested ? await store.get(requested) : await store.active(context.sessionID)
        if (!run) {
          throw new Error(
            requested
              ? `Foreman run not found: ${requested}`
              : "No active Foreman run to verify for this session.",
          )
        }
        if (run.rootSessionID !== context.sessionID) {
          throw new Error("Foreman run belongs to another session.")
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
          return { output }
        }

        // Orders name paths relative to the session, VCS names them relative to the repo.
        const prefix = scopePrefix(ctx)
        if (prefix === undefined) {
          return { output: await failClosed(run, "unsupported session location") }
        }

        // OpenCode reports an empty diff when no VCS provider exists; that is not evidence.
        if (!(await hasVcsProvider(ctx))) {
          return { output: await failClosed(run, "no VCS evidence") }
        }

        if (
          !run.baseline ||
          !Array.isArray(run.baseline.entries) ||
          !Array.isArray(run.baseline.paths)
        ) {
          return { output: await failClosed(run, "no baseline evidence") }
        }

        const pre = await readTree(ctx)
        if (!pre) {
          return { output: await failClosed(run, "no VCS evidence") }
        }

        const commands = unique(
          run.orders.flatMap((order) =>
            order.acceptance.length > 0 ? order.acceptance : defaults,
          ),
        )
        const checks: CheckResult[] = []
        for (const command of commands) {
          checks.push(await runCheck(context as any, command))
        }

        // A child can resume during a long check. Re-read the run before trusting anything.
        const latest = await store.get(run.id)
        if (!latest) {
          return { output: await failClosed(run, "run is no longer available", checks, pre.fingerprint) }
        }
        if (latest.orders.some((order) => isOpenStage(order.stage))) {
          return {
            output: await failClosed(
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
          return { output: await failClosed(latest, "no VCS evidence", checks) }
        }
        if (post.fingerprint !== pre.fingerprint) {
          return {
            output: await failClosed(
              latest,
              "acceptance checks changed the working tree",
              checks,
              post.fingerprint,
            ),
          }
        }

        const { attributed, unattributed } = attribute(latest, post.diff, post.status, prefix)

        const perOrder = new Map<string, OrderOutcome>()
        for (const order of latest.orders) {
          perOrder.set(
            order.id,
            verdictFor(order, checks, attributed, unattributed, defaults, prefix),
          )
        }

        const result = resultFor(latest, perOrder, unattributed, checks)

        // Persist evidence once, in one revision, with the fingerprint it was computed from.
        await persistVerdicts(
          store,
          latest.id,
          perOrder,
          attributed,
          unattributed,
          post.fingerprint,
        )

        return { output: result }
      },
    })
  })
}
