/**
 * `orca_fanout`: the coordinator-only, read-only Code Mode fan-out surface.
 *
 * A coordinator can start a bounded wave of researcher/reviewer workers from one
 * Code Mode script and later collect their reports without opening write scope.
 * Every child is created through the same `runWave` path as `orca_dispatch`, so
 * it is bound, tracked, costed, reconciled and shown in the timeline exactly like
 * a dispatched child.
 *
 * Unlike `orca_dispatch`, this tool cannot declare files or acceptance checks,
 * cannot use a writable agent, and cannot verify. A run it creates is marked
 * `fanout: true` in the ledger: it is never verification evidence for a
 * mission's verified final and never blocks one.
 *
 * Collection is a read: the installed SDK runs a subagent as background work
 * (the idle hook lists it as `{ kind: "subagent", childSessionID }`), so a tool
 * call gets the child id at spawn and must not assume it has the child's final
 * report yet. The start call therefore returns immediately, and
 * `tools.orca.fanout({ collect: runID })` reads the reports already written to
 * the ledger, optionally waiting a bounded time for unfinished children. A
 * collect also records a small per-order marker (in the existing `notified`
 * map) so a later restart can tell a collected report from one that returned
 * and was never collected. It writes no stage or report content.
 */

import { Effect } from "effect"
import { readOnlyAgentIds } from "./agents.ts"
import type { MissionLookup } from "./authority.ts"
import { controlAuthorityError, resolveCaller } from "./authority.ts"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import { DEFAULT_MAX_ORDERS, runWave, validateDispatch } from "./dispatch.ts"
import { fanoutCollectedKey } from "./mission/delivery.ts"
import { reportStatusFromNote } from "./track.ts"
import type {
  DispatchOrderInput,
  LedgerStore,
  OrcaOptions,
  Order,
  Run,
  Stage,
} from "./types.ts"

export const FANOUT_TOOL_NAME = "fanout"
export const FANOUT_TOOL_NAMESPACE = "orca"
/** Effective registry id: namespace `orca` + tool `fanout`. */
export const FANOUT_EFFECTIVE_NAME = `${FANOUT_TOOL_NAMESPACE}_${FANOUT_TOOL_NAME}`
/** Exact Code Mode path the host exposes for this tool. */
export const FANOUT_CODEMODE_PATH = `tools.${FANOUT_TOOL_NAMESPACE}.${FANOUT_TOOL_NAME}`

/** The dispatch option is honoured, but a fan-out wave has its own hard ceiling. */
export const FANOUT_HARD_MAX_ORDERS = 16
export const FANOUT_MAX_SUMMARY_CHARS = 1200
/** JSON-character budget for the whole tool result. */
export const FANOUT_MAX_OUTPUT_CHARS = 30_000
/** A collect call never waits longer than this, however it is configured. */
export const FANOUT_MAX_WAIT_MS = 120_000
/** Default collect wait: read once and return, so the call can never hang. */
export const FANOUT_DEFAULT_WAIT_MS = 0
/** One ledger read in a collect call is bounded even with a zero wait. */
export const FANOUT_READ_TIMEOUT_MS = 1_000
export const FANOUT_MAX_STATUS_CHARS = 64
export const FANOUT_MAX_SESSION_ID_CHARS = 128

const FANOUT_ORDER_KEYS = new Set(["id", "goal", "agent", "prompt"])
const FANOUT_INPUT_KEYS = new Set(["orders", "collect", "waitMs"])
const ORDER_ID_MAX_LENGTH = 64
const RUN_ID_MAX_LENGTH = 128
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
/** Ledger-generated ids are `run_` plus lowercase hex; this also allows safe fixtures. */
const RUN_ID_PATTERN = /^run_[A-Za-z0-9_-]+$/

const FANOUT_DESCRIPTION = [
  "`orca_fanout` is coordinator-only and read-only. Start reviewer/researcher workers",
  "with `tools.orca.fanout({ orders })`; it returns a run id and child ids. Read bounded",
  "reports with `tools.orca.fanout({ collect: runID, waitMs? })`. Orders accept only id,",
  "goal, agent and prompt, and must use a trusted read-only agent. Never use it for writes;",
  "fan-out runs are not verification evidence.",
].join(" ")

export interface FanoutOrderInput {
  id?: string
  goal: string
  agent: string
  prompt: string
}

export interface ValidatedFanoutInput {
  mode: "start" | "collect"
  orders: Order[]
  runID?: string
  /** Clamped to `FANOUT_MAX_WAIT_MS`. */
  waitMs: number
  errors: string[]
}

export interface FanoutOrderReport {
  id: string
  agent: string
  childSessionID: string | null
  status: string
  summary: string
  timedOut: boolean
}

export interface FanoutOutput {
  runID: string
  mode: "start" | "collect"
  orders: FanoutOrderReport[]
  /** True when at least one order was still unfinished when this call returned. */
  timedOut: boolean
  /** True when the caller's abort signal ended a collect wait early. */
  aborted: boolean
  /** True when the output budget clipped one or more summaries. */
  truncated: boolean
  /**
   * What to do about late children. They report later as normal worker
   * reports, so a collect that timed out must be repeated instead of assumed
   * complete.
   */
  hint?: string
}

const FANOUT_LATE_HINT =
  "Unfinished children report later as normal worker reports. Collect this run again (tools.orca.fanout({ collect: runID })) before treating the wave as complete."
const FANOUT_START_HINT =
  "Children report later as normal worker reports. Collect this run again to read them; a collect that times out is not complete."

const TERMINAL_STAGES: ReadonlySet<Stage> = new Set([
  "returned",
  "verifying",
  "verified",
  "failed",
  "needs-input",
])

function isTerminalStage(stage: Stage): boolean {
  return TERMINAL_STAGES.has(stage)
}

function clip(value: unknown, max: number): string {
  if (typeof value !== "string") return ""
  const clean = value.trim().replace(/\s+/g, " ")
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text.length > 0 ? text : undefined
}

/** The effective order ceiling: the dispatch option, clamped by the hard cap. */
export function fanoutOrderLimit(options: OrcaOptions): number {
  const configured = options.maxOrders
  const requested =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.floor(configured)
      : DEFAULT_MAX_ORDERS
  return Math.max(1, Math.min(FANOUT_HARD_MAX_ORDERS, requested))
}

/** The effective collect wait: caller value, then option, clamped to the hard max. */
export function fanoutWaitMs(value: unknown, options: OrcaOptions): number {
  const requested =
    typeof value === "number"
      ? value
      : typeof options.fanoutWaitMs === "number"
        ? options.fanoutWaitMs
        : FANOUT_DEFAULT_WAIT_MS
  if (!Number.isFinite(requested) || requested <= 0) return 0
  return Math.min(FANOUT_MAX_WAIT_MS, Math.floor(requested))
}

/**
 * Validate a fan-out payload. Pure and fail-closed: unknown fields (notably
 * `files`, `acceptance` and `model`) are rejected rather than ignored, and an
 * empty read-only trust set rejects every order.
 */
export function validateFanoutInput(
  raw: unknown,
  options: OrcaOptions,
  readOnlyAgents: ReadonlySet<string>,
): ValidatedFanoutInput {
  const errors: string[] = []
  const result: ValidatedFanoutInput = { mode: "start", orders: [], waitMs: 0, errors }
  if (raw === undefined || raw === null) {
    errors.push("orca_fanout needs either `orders` or `collect`.")
    return result
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("orca_fanout input must be an object.")
    return result
  }

  const input = raw as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!FANOUT_INPUT_KEYS.has(key)) {
      errors.push(`Unexpected input field "${key}". orca_fanout accepts orders, collect or waitMs.`)
    }
  }
  const hasOrders = input.orders !== undefined && input.orders !== null
  const hasCollect = input.collect !== undefined && input.collect !== null
  if (hasOrders === hasCollect) {
    errors.push("orca_fanout needs exactly one of `orders` or `collect`.")
    return result
  }

  result.waitMs = fanoutWaitMs(input.waitMs, options)

  if (hasCollect) {
    result.mode = "collect"
    const runID = cleanString(input.collect)
    if (runID === undefined) {
      errors.push("collect must be a non-empty run id.")
    } else if (
      runID.length > RUN_ID_MAX_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(runID) ||
      !RUN_ID_PATTERN.test(runID)
    ) {
      errors.push("collect must be a ledger run id of the form run_<token>.")
    } else {
      result.runID = runID
    }
    return result
  }

  result.mode = "start"
  if (!Array.isArray(input.orders)) {
    errors.push("orders must be an array.")
    return result
  }
  const raws = input.orders
  const limit = fanoutOrderLimit(options)
  if (raws.length === 0) {
    errors.push("orca_fanout needs at least one order.")
    return result
  }
  if (raws.length > limit) {
    errors.push(
      `Too many orders: ${raws.length} requested, the limit is ${limit}. Split the work into smaller batches.`,
    )
    return result
  }
  if (readOnlyAgents.size === 0) {
    errors.push(
      "Read-only agent trust is unavailable, so orca_fanout refuses to start a worker.",
    )
    return result
  }

  const sanitized: DispatchOrderInput[] = []
  raws.forEach((value, index) => {
    const label = `orders[${index}]`
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${label} must be an object.`)
      return
    }
    const order = value as Record<string, unknown>
    for (const key of Object.keys(order)) {
      if (!FANOUT_ORDER_KEYS.has(key)) {
        errors.push(
          `${label}.${key} is not allowed; fan-out orders accept only id, goal, agent and prompt. ` +
            "Use orca_dispatch for files, acceptance checks, model overrides or shell work.",
        )
      }
    }
    const agent = cleanString(order.agent)
    if (agent === undefined) {
      errors.push(`${label}.agent must name a trusted read-only agent.`)
      return
    }
    if (!readOnlyAgents.has(agent)) {
      errors.push(
        `${label}.agent "${agent}" is not a trusted read-only agent. ` +
          "Use orca-reviewer or orca-researcher, or orca_dispatch for writing work.",
      )
      return
    }
    sanitized.push({
      ...(order.id === undefined ? {} : { id: order.id as string }),
      goal: order.goal as string,
      agent,
      prompt: order.prompt as string,
    })
  })
  if (errors.length > 0) return result

  // Reuse the dispatch validator for ids, duplicates, goal/prompt text and the
  // read-only rule. It receives sanitized orders, so no write scope can slip in.
  const validated = validateDispatch(
    { orders: sanitized },
    { ...options, maxOrders: limit },
    readOnlyAgents,
  )
  if (validated.errors.length > 0) {
    errors.push(...validated.errors)
    return result
  }
  result.orders = validated.orders
  return result
}

/** Shape ledger orders into the bounded report view. */
export function buildFanoutOutput(
  runID: string,
  mode: "start" | "collect",
  run: Run | undefined,
  spawned: readonly { id: string; agent?: string; stage: Stage; childSessionID?: string }[],
  aborted = false,
): FanoutOutput {
  const live = new Map((run?.orders ?? []).map((order) => [order.id, order] as const))
  const bounded = spawned.slice(0, FANOUT_HARD_MAX_ORDERS)
  let truncated = spawned.length > bounded.length
  const reports: FanoutOrderReport[] = bounded.map((entry) => {
    const order = live.get(entry.id)
    const stage = order?.stage ?? entry.stage
    // The tracker stores the child body in `note`, not `Order.report`; parse the
    // footer status from it and fall back to the durable stage.
    const status =
      order?.report?.status ?? reportStatusFromNote(order?.note) ?? stage
    const childSessionID = order?.childSessionID ?? entry.childSessionID
    return {
      id: entry.id,
      agent: order?.agent ?? entry.agent ?? "",
      childSessionID:
        childSessionID === undefined
          ? null
          : clip(childSessionID, FANOUT_MAX_SESSION_ID_CHARS),
      status: clip(status, FANOUT_MAX_STATUS_CHARS),
      summary: clip(
        order?.report?.summary ?? order?.note,
        FANOUT_MAX_SUMMARY_CHARS,
      ),
      // A start call returns immediately by design, so a still-running child is
      // not a timeout. Only a collect wait can time an order out.
      timedOut: mode === "collect" && !isTerminalStage(stage),
    }
  })

  const timedOut = reports.some((report) => report.timedOut)
  let output: FanoutOutput = {
    runID,
    mode,
    orders: reports,
    timedOut,
    aborted,
    truncated,
    ...((mode === "start" || timedOut)
      ? { hint: mode === "start" ? FANOUT_START_HINT : FANOUT_LATE_HINT }
      : {}),
  }
  if (JSON.stringify(output).length > FANOUT_MAX_OUTPUT_CHARS) {
    truncated = true
    output = {
      ...output,
      orders: reports.map((report) => ({ ...report, summary: "" })),
      truncated,
    }
  }
  // Clearing summaries is usually enough. If clipped ids or statuses still
  // exceed the budget, drop trailing orders rather than return an oversized
  // result; `truncated` says the view is partial.
  while (
    JSON.stringify(output).length > FANOUT_MAX_OUTPUT_CHARS &&
    output.orders.length > 0
  ) {
    truncated = true
    output = {
      ...output,
      orders: output.orders.slice(0, -1),
      truncated,
    }
  }
  return output
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve()
    }
    const onAbort = (): void => finish()
    timer = setTimeout(finish, Math.max(1, ms))
    signal.addEventListener("abort", onAbort, { once: true })
    // A listener added after the signal aborted never fires.
    if (signal.aborted) finish()
  })
}

interface BoundedRead {
  run?: Run
  settled: boolean
}

/**
 * One ledger read raced against the remaining deadline and the abort signal.
 * A storage call that never settles cannot hold a collect call open.
 */
function readRunWithin(
  store: LedgerStore,
  runID: string,
  deadlineAt: number,
  signal: AbortSignal,
): Promise<BoundedRead> {
  const remaining = deadlineAt - Date.now()
  if (signal.aborted || remaining <= 0) {
    return Promise.resolve({ settled: false })
  }
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (run: Run | undefined, ok: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(ok ? { run, settled: true } : { settled: false })
    }
    const onAbort = (): void => finish(undefined, false)
    timer = setTimeout(() => finish(undefined, false), Math.max(1, remaining))
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) {
      finish(undefined, false)
      return
    }
    // A late rejection is consumed here rather than escaping as unhandled.
    void store.get(runID).then(
      (run) => finish(run, true),
      () => finish(undefined, true),
    )
  })
}

/** Wait, bounded by the caller's deadline and abort signal, for every order to settle. */
async function waitForRun(
  store: LedgerStore,
  runID: string,
  rootSessionID: string,
  initial: Run,
  deadlineAt: number,
  signal: AbortSignal,
): Promise<{ run: Run | undefined; timedOut: boolean }> {
  let run: Run | undefined = initial
  let timedOut = false
  while (
    run !== undefined &&
    run.rootSessionID === rootSessionID &&
    !run.orders.every((order) => isTerminalStage(order.stage))
  ) {
    if (signal.aborted || Date.now() >= deadlineAt) {
      timedOut = true
      break
    }
    await sleep(Math.min(100, Math.max(1, deadlineAt - Date.now())), signal)
    if (signal.aborted || Date.now() >= deadlineAt) {
      timedOut = true
      break
    }
    const read = await readRunWithin(store, runID, deadlineAt, signal)
    if (!read.settled) {
      timedOut = true
      break
    }
    run = read.run
  }
  return { run, timedOut }
}

const fanoutInputSchema = {
  type: "object",
  properties: {
    orders: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          id: {
            type: "string",
            minLength: 1,
            maxLength: ORDER_ID_MAX_LENGTH,
            pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
          },
          goal: { type: "string" },
          agent: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["goal", "agent", "prompt"],
        additionalProperties: false,
      },
    },
    collect: { type: "string", minLength: 1, maxLength: RUN_ID_MAX_LENGTH },
    waitMs: { type: "number", minimum: 0 },
  },
  additionalProperties: false,
} as const

const fanoutOrderSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    agent: { type: "string" },
    childSessionID: { type: ["string", "null"] },
    status: { type: "string" },
    summary: { type: "string" },
    timedOut: { type: "boolean" },
  },
  required: ["id", "agent", "childSessionID", "status", "summary", "timedOut"],
  additionalProperties: false,
} as const

const fanoutOutputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
    mode: { type: "string", enum: ["start", "collect"] },
    orders: { type: "array", items: fanoutOrderSchema },
    timedOut: { type: "boolean" },
    aborted: { type: "boolean" },
    truncated: { type: "boolean" },
    hint: { type: "string" },
  },
  required: ["runID", "mode", "orders", "timedOut", "aborted", "truncated"],
  additionalProperties: false,
} as const

/**
 * Register the second (and final) Code Mode tool. Namespace `orca` + name
 * `fanout` produces the effective id `orca_fanout`, discovered in Code Mode as
 * `tools.orca.fanout`.
 */
export async function registerFanout(
  ctx: OrcaContext,
  store: LedgerStore,
  options: OrcaOptions,
  registrations: OrcaRegistration[] = [],
  missions?: MissionLookup,
): Promise<void> {
  const registration = await ctx.tool.transform((editor) => {
    editor.namespace({
      name: FANOUT_TOOL_NAMESPACE,
      description: "Orca read-only fan-out: researcher and reviewer waves in Code Mode",
    })
    editor.add({
      name: FANOUT_TOOL_NAME,
      description: FANOUT_DESCRIPTION,
      input: fanoutInputSchema as any,
      output: fanoutOutputSchema as any,
      options: {
        namespace: FANOUT_TOOL_NAMESPACE,
        codemode: true,
      },
      execute: async (raw, context) => {
        const agent =
          context.agent === undefined ? undefined : String(context.agent)
        // Authority is the live mission binding, exactly as dispatch and verify
        // use it. The caller-supplied payload never selects a session or run
        // root: a collect id is checked against the coordinator's own root.
        const authority = await resolveCaller(missions, agent, context.sessionID)
        if (authority.role !== "coordinator") {
          throw controlAuthorityError("orca_fanout", authority)
        }
        if (authority.terminal) {
          throw controlAuthorityError("orca_fanout", authority)
        }

        const validated = validateFanoutInput(raw, options, readOnlyAgentIds(ctx))
        if (validated.errors.length > 0) {
          throw new Error(`orca_fanout rejected:\n${validated.errors.join("\n")}`)
        }

        if (validated.mode === "start") {
          const wave = await runWave(ctx, store, missions, {
            rootSessionID: context.sessionID,
            agent,
            orders: validated.orders,
            fanout: true,
            toolName: "orca_fanout",
            callTool: (name, toolInput) =>
              Effect.runPromise(context.tool.call(name, toolInput) as any),
            // Re-read trust at each spawn, so a registration that was disposed
            // or replaced after validation cannot still launch a worker.
            trustedAgent: (candidate) => readOnlyAgentIds(ctx).has(candidate),
          })
          const run = wave.run ?? (await store.get(wave.runID))
          return {
            output: buildFanoutOutput(wave.runID, "start", run, wave.orders),
          }
        }

        const runID = validated.runID as string
        const waitMs = validated.waitMs
        if (context.signal.aborted) {
          throw new Error("orca_fanout collect: aborted before reading the run.")
        }
        // Reads and the polling wait have separate budgets. The initial read
        // always gets the fixed read budget; `waitMs` only bounds how long we
        // poll for unfinished children. Total time is therefore at most
        // waitMs + two read budgets (initial and post-wait), plus the tiny
        // authority lookup.
        const first = await readRunWithin(
          store,
          runID,
          Date.now() + FANOUT_READ_TIMEOUT_MS,
          context.signal,
        )
        if (!first.settled) {
          throw new Error("orca_fanout collect: timed out reading the run.")
        }
        let run = first.run
        if (!run || run.rootSessionID !== context.sessionID) {
          throw new Error(
            "orca_fanout collect: no fan-out run with that id belongs to this coordinator.",
          )
        }
        if (run.fanout !== true) {
          throw new Error(
            "orca_fanout collect: that run was started by orca_dispatch; use orca_status to inspect write runs.",
          )
        }
        if (waitMs > 0) {
          const waited = await waitForRun(
            store,
            runID,
            context.sessionID,
            run,
            Date.now() + waitMs,
            context.signal,
          )
          run = waited.run
          // A short wait can elapse before the child reports. The final read
          // gets its own fixed budget so a healthy store is never mistaken for
          // a timeout; a failed read falls back to the last snapshot.
          const finalRead = await readRunWithin(
            store,
            runID,
            Date.now() + FANOUT_READ_TIMEOUT_MS,
            context.signal,
          )
          if (finalRead.settled && finalRead.run === undefined) {
            throw new Error(
              "orca_fanout collect: no fan-out run with that id belongs to this coordinator.",
            )
          }
          if (finalRead.run !== undefined) run = finalRead.run
        }
        if (!run || run.rootSessionID !== context.sessionID) {
          throw new Error(
            "orca_fanout collect: no fan-out run with that id belongs to this coordinator.",
          )
        }
        // The mission can finish or lose its binding while collect waits. A
        // report is only returned to a still-live coordinator, for its own
        // fan-out run.
        const after = await resolveCaller(missions, agent, context.sessionID)
        if (after.role !== "coordinator" || after.terminal) {
          throw controlAuthorityError("orca_fanout", after)
        }
        if (run.fanout !== true) {
          throw new Error(
            "orca_fanout collect: that run is no longer a fan-out run.",
          )
        }
        const spawned = run.orders.map((order) => ({
          id: order.id,
          agent: order.agent,
          stage: order.stage,
          ...(order.childSessionID ? { childSessionID: order.childSessionID } : {}),
        }))
        // Remember what this collect actually read. The marker is best-effort:
        // a storage failure must not fail an otherwise successful read, and
        // the next restart simply treats the report as uncollected again.
        await Promise.allSettled(
          run.orders
            .filter((order) => order.stage === "returned")
            .slice(0, FANOUT_HARD_MAX_ORDERS)
            .map((order) =>
              store.markNotified(
                runID,
                fanoutCollectedKey(order.id, order.returnedAt),
              ),
            ),
        )
        return {
          output: buildFanoutOutput(
            runID,
            "collect",
            run,
            spawned,
            context.signal.aborted,
          ),
        }
      },
    })
  })
  registrations.push(registration)
}
