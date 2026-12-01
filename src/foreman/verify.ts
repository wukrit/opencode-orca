/**
 * `foreman_verify`: run-scoped verification.
 *
 * A child's "done" is a claim. This tool captures the working tree, subtracts the run's
 * baseline, attributes changed paths to the orders that declared them, runs the acceptance
 * checks, and returns an honest verdict. It fails closed: missing evidence is `unverified`,
 * a failed check or a failed child is `failed`, and only complete evidence is `verified`.
 */

import { createHash } from "node:crypto"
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

function collectEntries<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  const data = (value as { data?: unknown } | null | undefined)?.data
  return Array.isArray(data) ? (data as T[]) : []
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

function checkResult(result: any, command: string): CheckResult {
  const exitCode = result?.output?.exitCode
  const running = typeof result?.output?.shellID === "string"
  const passed = !running && exitCode === 0
  const output = messageText(result)
  return {
    name: command,
    passed,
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
      order.files.some((scope) => pathInScope(path, normalizePath(scope))),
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
      outputTail: tail(`check failed to run: ${String(error)}`),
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
): { verdict: Verdict; reasons: string[]; checks: CheckResult[] } {
  const reasons: string[] = []
  const ownChecks = orderChecks(order, checks, defaults)

  if (order.stage === "failed") reasons.push("order failed")
  if (order.stage === "needs-input") reasons.push("order needs input")
  if (order.stage === "running" || order.stage === "queued") reasons.push("order is still running")

  const ambiguous = attributed.filter((entry) => entry.order?.id === order.id && entry.ambiguous)
  for (const entry of ambiguous) reasons.push(`${entry.path}: ${entry.ambiguous}`)

  const outOfScope = attributed.filter(
    (entry) =>
      entry.order?.id === order.id &&
      !order.files.some((scope) => pathInScope(entry.path, normalizePath(scope))),
  )
  for (const entry of outOfScope) reasons.push(`${entry.path}: outside the order's scope`)

  if (ownChecks.length === 0) reasons.push("no acceptance checks")
  for (const check of ownChecks) {
    if (!check.passed) reasons.push(`check failed: ${check.name}`)
  }
  if (unattributed.length > 0) reasons.push("run has unattributed changes")

  const failed = order.stage === "failed" || ownChecks.some((check) => !check.passed)
  if (failed) return { verdict: "failed", reasons: unique(reasons), checks: ownChecks }
  if (reasons.length > 0) return { verdict: "unverified", reasons: unique(reasons), checks: ownChecks }
  return { verdict: "verified", reasons: [], checks: ownChecks }
}

function resultFor(run: Run, perOrder: Map<string, { verdict: Verdict; reasons: string[]; checks: CheckResult[] }>, unattributed: string[], checks: CheckResult[]): VerifyOutput {
  const orders = run.orders.map((order) => ({
    id: order.id,
    verdict: perOrder.get(order.id)?.verdict ?? "unverified",
    reasons: perOrder.get(order.id)?.reasons ?? ["not evaluated"],
  }))
  const failed = orders.some((order) => order.verdict === "failed")
  const verified = !failed && orders.every((order) => order.verdict === "verified") && unattributed.length === 0
  const verdict: Verdict = failed ? "failed" : verified ? "verified" : "unverified"
  return { runID: run.id, verdict, orders, unattributed, checks }
}

export async function registerVerify(
  ctx: ForemanContext,
  store: LedgerStore,
  options: ForemanOptions = {},
): Promise<void> {
  const defaults = (options.defaultChecks ?? []).filter((command) => command.trim().length > 0)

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
        const openOrders = run.orders.filter(
          (order) => order.stage === "queued" || order.stage === "running" || order.stage === "verifying",
        )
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

        const status = collectEntries<StatusEntry>(await ctx.vcs.status())
        const diff = collectEntries<DiffEntry>(
          await ctx.vcs.diff({ mode: "working", context: 3 } as any),
        )
        const { attributed, unattributed } = attribute(run, diff, status)

        const commands = unique(
          run.orders.flatMap((order) =>
            order.acceptance.length > 0 ? order.acceptance : defaults,
          ),
        )
        const checks: CheckResult[] = []
        for (const command of commands) {
          checks.push(await runCheck(context as any, command))
        }

        const perOrder = new Map<string, { verdict: Verdict; reasons: string[]; checks: CheckResult[] }>()
        for (const order of run.orders) {
          perOrder.set(order.id, verdictFor(order, checks, attributed, unattributed, defaults))
        }

        const result = resultFor(run, perOrder, unattributed, checks)

        // Persist evidence once, in one revision. A verified order is done; failed fails;
        // unverified stays returned so nothing can mistake it for accepted work.
        await store.update(run.id, (next) => {
          for (const order of next.orders) {
            const verdict = perOrder.get(order.id)
            if (!verdict) continue
            const attributedPaths = attributed
              .filter((entry) => entry.order?.id === order.id)
              .map((entry) => entry.path)
            const verify: VerifyResult = {
              verdict: verdict.verdict,
              reasons: verdict.reasons,
              checks: verdict.checks,
              attributed: unique(attributedPaths),
              unattributed,
              at: Date.now(),
            }
            order.verify = verify
            if (verdict.verdict === "verified") order.stage = "verified"
            else if (verdict.verdict === "failed") order.stage = "failed"
            else if (order.stage !== "needs-input") order.stage = "returned"
            if (verdict.reasons.length > 0) order.note = tail(verdict.reasons.join(" · "))
          }
        })

        return { output: result }
      },
    })
  })
}
