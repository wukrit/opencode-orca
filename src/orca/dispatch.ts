/**
 * `orca_dispatch`: turn validated orders into a persisted run and spawn one native
 * `subagent` child per order. The pure pieces (`makeBaseline`, `validateDispatch`) stay
 * free of OpenCode imports so they can be unit-tested without a server.
 */

import { createHash } from "node:crypto"
import { Effect } from "effect"
import { DEFAULT_READ_ONLY_AGENT_IDS, readOnlyAgentIds } from "./agents.ts"
import type { MissionLookup } from "./authority.ts"
import { controlAuthorityError, resolveCaller } from "./authority.ts"
import type { OrcaContext, OrcaRegistration } from "./context.ts"
import { emitDiagnostic } from "./diagnostics.ts"
import { flushPendingReports } from "./track.ts"
import { orderId } from "./types.ts"
import { seedSessionUsage, USAGE_DISPATCH_TIMEOUT_MS } from "./usage.ts"
import type {
  Baseline,
  BaselineEntry,
  DispatchInput,
  DispatchOrderInput,
  DispatchOutput,
  OrcaOptions,
  LedgerStore,
  Order,
} from "./types.ts"

/** Shape of one `vcs.status()` entry we rely on. */
interface StatusEntry {
  file: string
  status: string
}

/** Shape of one `vcs.diff()` entry we rely on. */
interface DiffEntry {
  file: string
  patch: string
  additions: number
  deletions: number
  status: string
}

/** A malformed response or entry must never become a clean baseline. */
function malformedBaseline(kind: "status" | "diff", detail: string): never {
  throw new Error(`VCS ${kind} response is malformed: ${detail}`)
}

/**
 * Read a bare array or the host's `{ data: [...] }` envelope. An empty array is
 * real evidence (a clean tree); anything else is rejected instead of being
 * collapsed to an empty baseline.
 */
function baselineEnvelope(value: unknown, kind: "status" | "diff"): unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data
  }
  return malformedBaseline(kind, "expected an array or a { data: array } envelope")
}

function readStatusEntries(value: unknown): StatusEntry[] {
  const entries = baselineEnvelope(value, "status")
  const status: StatusEntry[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      malformedBaseline("status", `entry ${index} must be an object`)
    }
    const file = (entry as { file?: unknown }).file
    if (typeof file !== "string" || file.trim().length === 0) {
      malformedBaseline("status", `entry ${index}.file must be a non-empty string`)
    }
    const state = (entry as { status?: unknown }).status
    if (typeof state !== "string" || state.length === 0) {
      malformedBaseline("status", `entry ${index}.status must be a non-empty string`)
    }
    status.push({ file, status: state })
  }
  return status
}

function readDiffEntries(value: unknown): DiffEntry[] {
  const entries = baselineEnvelope(value, "diff")
  const diff: DiffEntry[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      malformedBaseline("diff", `entry ${index} must be an object`)
    }
    const raw = entry as {
      file?: unknown
      patch?: unknown
      additions?: unknown
      deletions?: unknown
      status?: unknown
    }
    if (typeof raw.file !== "string" || raw.file.trim().length === 0) {
      malformedBaseline("diff", `entry ${index}.file must be a non-empty string`)
    }
    if (typeof raw.patch !== "string") {
      malformedBaseline("diff", `entry ${index}.patch must be a string`)
    }
    if (!isCount(raw.additions)) {
      malformedBaseline("diff", `entry ${index}.additions must be a non-negative integer`)
    }
    if (!isCount(raw.deletions)) {
      malformedBaseline("diff", `entry ${index}.deletions must be a non-negative integer`)
    }
    if (typeof raw.status !== "string" || raw.status.length === 0) {
      malformedBaseline("diff", `entry ${index}.status must be a non-empty string`)
    }
    diff.push({
      file: raw.file,
      patch: raw.patch,
      additions: raw.additions,
      deletions: raw.deletions,
      status: raw.status,
    })
  }
  return diff
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

const TOOL_NAME = "orca_dispatch"
const DEFAULT_AGENT = "orca-general"
const DEFAULT_MAX_ORDERS = 8
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/**
 * Order ids are used in ledger lookups and in dedupe keys such as
 * `needs-input:W1`, so they must be short, separator-free tokens.
 */
const ORDER_ID_MAX_LENGTH = 64
const ORDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/

const DISPATCH_DESCRIPTION = [
  "Dispatch one parallel wave of Orca subagents as a single run; each order gets its own",
  "child session. Write orders must declare disjoint files; an order with no files is",
  "read-only, may overlap, and must use a read-only agent (orca-reviewer or orca-researcher).",
  "Roster: orca-builder (one- or two-file edits and their checks), orca-general (multi-step",
  "work and tests), orca-reviewer (read-only review), orca-researcher (long investigation).",
  "Returns the run id and each order's id, agent and stage once its child is spawned.",
  "Resume a returned child with subagent({ agent, description, prompt, sessionID: childSessionID }).",
].join(" ")

const dispatchInputSchema = {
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
          files: { type: "array", items: { type: "string" } },
          acceptance: { type: "array", items: { type: "string" } },
          agent: { type: "string" },
          model: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["goal", "prompt"],
        additionalProperties: false,
      },
    },
  },
  required: ["orders"],
  additionalProperties: false,
} as const

const dispatchOutputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
    orders: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          agent: { type: "string" },
          childSessionID: { type: "string" },
          stage: {
            type: "string",
            enum: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
          },
        },
        required: ["id", "agent", "stage"],
        additionalProperties: false,
      },
    },
  },
  required: ["runID", "orders"],
  additionalProperties: false,
} as const

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * A stable SHA-1 of the working-tree diff. Entries are sorted by file so that the hash does
 * not depend on the order the VCS returns them in.
 *
 * Accepts the raw host response (bare array or `{ data }` envelope) and fails closed:
 * a malformed envelope or entry throws before a run is created, while a real empty
 * array is a valid clean-tree baseline.
 */
export function makeBaseline(statusValue: unknown, diffValue: unknown): Baseline {
  const status = readStatusEntries(statusValue)
  const diff = readDiffEntries(diffValue)
  const paths = unique(status.map((entry) => entry.file))
  // `status: "added"` is the VCS's best-effort untracked marker. Phase 2 must verify
  // whether it truly means untracked before relying on it for attribution.
  const untracked = unique(
    status.filter((entry) => entry.status === "added").map((entry) => entry.file),
  )
  const sorted = [...diff].sort((left, right) =>
    left.file < right.file ? -1 : left.file > right.file ? 1 : 0,
  )
  const stable = JSON.stringify(
    sorted.map((entry) => ({
      file: entry.file,
      patch: entry.patch,
      additions: entry.additions,
      deletions: entry.deletions,
      status: entry.status,
    })),
  )
  const diffHash = createHash("sha1").update(stable).digest("hex")
  const entries: BaselineEntry[] = sorted.map((entry) => ({
    path: entry.file,
    hash: createHash("sha1").update(entry.patch).digest("hex"),
    additions: entry.additions,
    deletions: entry.deletions,
    status: entry.status,
  }))
  return { capturedAt: Date.now(), paths, untracked, diffHash, entries }
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Why an explicit order id is unsafe, or undefined when it is acceptable. */
function orderIdProblem(id: string): string | undefined {
  if (CONTROL_CHARACTER_PATTERN.test(id)) return "contains control characters"
  if (id.includes(":")) return 'contains ":"'
  if (id.includes("/") || id.includes("\\") || id.includes("..")) return "looks like a path"
  if (id.length > ORDER_ID_MAX_LENGTH) {
    return `is longer than ${ORDER_ID_MAX_LENGTH} characters`
  }
  if (!ORDER_ID_PATTERN.test(id)) {
    return 'must start with a letter or digit and contain only letters, digits, ".", "_", or "-"'
  }
  return undefined
}

/** Trimmed, forward-slashed, canonical project-relative path, or an error reason. */
function normalizePath(value: string): { path: string } | { error: string } {
  const text = value.trim()
  const slashed = text.replace(/\\/g, "/")

  if (/^[A-Za-z]:/.test(slashed)) {
    return { error: "drive-letter paths are not allowed" }
  }
  if (slashed.startsWith("/")) {
    return { error: "absolute paths are not allowed" }
  }
  if (slashed.startsWith("~")) {
    return { error: "home-relative (~) paths are not allowed" }
  }

  const segments: string[] = []
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") return { error: '".." segments are not allowed' }
    segments.push(segment)
  }

  if (segments.length === 0) return { error: "path is empty" }
  return { path: segments.join("/") }
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

function normalizePathList(value: unknown, label: string, errors: string[]): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array of paths.`)
    return []
  }
  const paths: string[] = []
  value.forEach((entry, index) => {
    if (typeof entry !== "string") {
      errors.push(`${label}[${index}] must be a string path.`)
      return
    }
    const result = normalizePath(entry)
    if ("error" in result) {
      errors.push(
        `${label}[${index}] "${entry.trim()}" is not a canonical project-relative path: ${result.error}.`,
      )
      return
    }
    if (!paths.includes(result.path)) paths.push(result.path)
  })
  return paths
}

function normalizeStringList(value: unknown, label: string, errors: string[]): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array of strings.`)
    return []
  }
  const strings: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const text = normalizeText(entry)
    if (text && !strings.includes(text)) strings.push(text)
  }
  return strings
}

/**
 * Validate and normalize a `orca_dispatch` payload. Pure: no clock beyond `Date.now()`
 * for `createdAt`, and no I/O. On any error the orders are dropped, so a caller that
 * ignores the error list cannot dispatch a half-valid plan.
 */
export function validateDispatch(
  input: DispatchInput,
  options: OrcaOptions,
  readOnlyAgents: ReadonlySet<string> = DEFAULT_READ_ONLY_AGENT_IDS,
): { orders: Order[]; errors: string[] } {
  const errors: string[] = []
  const rawOrders: readonly DispatchOrderInput[] = Array.isArray(input?.orders) ? input.orders : []

  if (rawOrders.length === 0) {
    return { orders: [], errors: ["Orca dispatch needs at least one order."] }
  }

  const maxOrders = options.maxOrders ?? DEFAULT_MAX_ORDERS
  if (rawOrders.length > maxOrders) {
    return {
      orders: [],
      errors: [
        `Too many orders: ${rawOrders.length} requested, the limit is ${maxOrders}. ` +
          "Split the work into smaller batches.",
      ],
    }
  }

  const defaultAgent = normalizeText(options.defaultAgent) ?? DEFAULT_AGENT
  const createdAt = Date.now()
  const usedIds = new Set<string>()
  const orders: Order[] = []

  rawOrders.forEach((raw, index) => {
    const label = `orders[${index}]`
    if (!raw || typeof raw !== "object") {
      errors.push(`${label} must be an object.`)
      return
    }

    let id: string
    if (raw.id === undefined || raw.id === null) {
      id = orderId(index)
    } else {
      const provided = normalizeText(raw.id)
      if (!provided) {
        errors.push(`${label}.id must be a non-empty string when provided.`)
        id = orderId(index)
      } else {
        id = provided
        const problem = orderIdProblem(provided)
        if (problem) {
          const shown =
            provided.length > 48 ? `${provided.slice(0, 48)}…` : provided
          errors.push(
            `${label}.id ${JSON.stringify(shown)} is not a valid order id: ${problem}.`,
          )
        }
      }
    }
    if (usedIds.has(id)) {
      errors.push(`Duplicate order id "${id}". Order ids must be unique.`)
    } else {
      usedIds.add(id)
    }

    const goal = normalizeText(raw.goal)
    if (!goal) errors.push(`${label}.goal must be a non-empty string.`)

    const prompt = normalizeText(raw.prompt)
    if (!prompt) errors.push(`${label}.prompt must be a non-empty string.`)

    let agent = defaultAgent
    if (raw.agent !== undefined && raw.agent !== null) {
      const provided = normalizeText(raw.agent)
      if (!provided) {
        errors.push(`${label}.agent must be a non-empty string when provided.`)
      } else if (!AGENT_ID_PATTERN.test(provided)) {
        errors.push(`${label}.agent "${provided}" is not a valid agent id.`)
      } else {
        agent = provided
      }
    }

    let model: string | undefined
    if (raw.model !== undefined && raw.model !== null) {
      const provided = normalizeText(raw.model)
      if (!provided) {
        errors.push(`${label}.model must be a non-empty string when provided.`)
      } else {
        model = provided
      }
    }

    const files = normalizePathList(raw.files, `${label}.files`, errors)
    const acceptance = normalizeStringList(raw.acceptance, `${label}.acceptance`, errors)

    // An empty scope is read-only in behaviour, so it must not run on a writing agent.
    if (files.length === 0 && !readOnlyAgents.has(agent)) {
      errors.push(
        `${label} (${id}): An order with no files is read-only; ` +
          "use a read-only agent or declare its files.",
      )
    }

    orders.push({
      id,
      goal: goal ?? "",
      files,
      acceptance,
      agent,
      ...(model ? { model } : {}),
      prompt: prompt ?? "",
      stage: "queued",
      createdAt,
    })
  })

  // Writers must not share a path. Read-only orders (no files) may overlap anything.
  for (let left = 0; left < orders.length; left += 1) {
    for (let right = left + 1; right < orders.length; right += 1) {
      const a = orders[left]!
      const b = orders[right]!
      if (a.files.length === 0 || b.files.length === 0) continue
      const clashes = new Set<string>()
      for (const leftPath of a.files) {
        for (const rightPath of b.files) {
          if (pathsOverlap(leftPath, rightPath)) {
            clashes.add(leftPath === rightPath ? leftPath : `${leftPath} and ${rightPath}`)
          }
        }
      }
      if (clashes.size > 0) {
        errors.push(
          `Orders ${a.id} and ${b.id} declare overlapping files: ${[...clashes].join(", ")}. ` +
            "Give each writer its own files, or make one of them read-only.",
        )
      }
    }
  }

  return errors.length === 0 ? { orders, errors } : { orders: [], errors }
}

/**
 * The child sees the order's routing facts as well as its prompt. The ledger
 * keeps the original fields untouched; this text is only what the worker reads.
 */
export function composeChildPrompt(order: Order): string {
  const lines = [`Goal: ${order.goal}`]
  if (order.files.length > 0) {
    lines.push("Write only these files:", ...order.files.map((file) => `- ${file}`))
  } else {
    lines.push("Read-only: do not write files.")
  }
  if (order.acceptance.length > 0) {
    lines.push("Acceptance:", ...order.acceptance.map((check) => `- ${check}`))
  }
  lines.push("", order.prompt)
  return lines.join("\n")
}

export function childSessionIDFrom(result: unknown): string | undefined {
  const value = result as
    | { metadata?: { sessionID?: unknown }; output?: { sessionID?: unknown } | string }
    | null
    | undefined
  const fromMetadata = value?.metadata?.sessionID
  if (typeof fromMetadata === "string" && fromMetadata.length > 0) return fromMetadata
  const output = value?.output
  if (output && typeof output === "object") {
    const fromOutput = output.sessionID
    if (typeof fromOutput === "string" && fromOutput.length > 0) return fromOutput
  }
  return undefined
}

/**
 * Register the `orca_dispatch` tool. It is direct-only (`codemode: false`) because it
 * has side effects: a run is created and children are spawned.
 *
 * Code Mode boundary: do not enable Code Mode on this tool. Batched reads of existing run
 * and child state belong to the separate `orca_status` Code Mode tool; starting or steering
 * a worker stays direct here, so every child stays attributable and verifiable.
 */
export async function registerDispatch(
  ctx: OrcaContext,
  store: LedgerStore,
  options: OrcaOptions,
  registrations: OrcaRegistration[] = [],
  missions?: MissionLookup,
): Promise<void> {
  const registration = await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      description: DISPATCH_DESCRIPTION,
      input: dispatchInputSchema as any,
      output: dispatchOutputSchema as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const rootSessionID = context.sessionID
        const requested = (raw as DispatchInput | null | undefined)?.orders
        const requestedCount = Array.isArray(requested) ? requested.length : 0
        let runID: string | undefined

        const emitError = (
          phase: "validate" | "create" | "spawn" | "bind",
          errorKind: "validation" | "storage" | "unavailable" | "unknown",
          errorCode: string,
        ): void => {
          emitDiagnostic(ctx, {
            event: "dispatch.error",
            ...(runID !== undefined ? { runID } : {}),
            rootSessionID,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: "error",
            errorKind,
            errorCode,
            data: { orders: requestedCount, phase },
          })
        }

        emitDiagnostic(ctx, {
          event: "dispatch.start",
          rootSessionID,
          data: { orders: requestedCount },
        })

        // Authority is the mission binding, not the absence of a parent session:
        // the coordinator is the run root, so worker reports land in its inbox.
        const authority = await resolveCaller(
          missions,
          context.agent === undefined ? undefined : String(context.agent),
          context.sessionID,
        )
        if (authority.role !== "coordinator") {
          emitError("validate", "validation", "agent")
          throw controlAuthorityError("orca_dispatch", authority)
        }
        if (authority.terminal) {
          emitError("validate", "validation", "terminal")
          throw controlAuthorityError("orca_dispatch", authority)
        }

        const { orders, errors } = validateDispatch(
          (raw ?? {}) as DispatchInput,
          options,
          readOnlyAgentIds(ctx),
        )
        if (errors.length > 0) {
          emitError("validate", "validation", "invalid_input")
          throw new Error(`orca_dispatch rejected:\n${errors.join("\n")}`)
        }

        const captureBaseline = async (): Promise<Baseline> => {
          const status = await ctx.vcs.status()
          const diff = await ctx.vcs.diff({ mode: "working", context: 3, untracked: "files" })
          return makeBaseline(status, diff)
        }
        const baseline = await captureBaseline().catch((error) => {
          emitError("create", "unavailable", "baseline")
          throw error
        })

        // Baseline capture can be slow. The mission may have been finalized or
        // failed while it ran, so re-check the binding immediately before the
        // side effect: a doomed dispatch must not create a run.
        const rechecked = await resolveCaller(
          missions,
          context.agent === undefined ? undefined : String(context.agent),
          context.sessionID,
        )
        if (rechecked.role !== "coordinator" || rechecked.terminal) {
          emitError("create", "validation", "authority_changed")
          throw controlAuthorityError("orca_dispatch", rechecked)
        }

        const run = await store
          .create({
            rootSessionID: context.sessionID,
            orders,
            baseline,
          })
          .catch((error) => {
            emitError("create", "storage", "create")
            throw error
          })
        runID = run.id
        // Real work exists now. Clear the mission's nudge state best-effort; a
        // mission-store hiccup must never fail an accepted dispatch.
        try {
          await missions?.noteProgress?.(context.sessionID)
        } catch {
          // Best effort only.
        }

        await Promise.allSettled(
          orders.map(async (order) => {
            const orderStartedAt = Date.now()
            let bound = false
            try {
              const result = await Effect.runPromise(
                context.tool.call("subagent", {
                  agent: order.agent,
                  description: order.goal.slice(0, 80),
                  prompt: composeChildPrompt(order),
                  ...(order.model ? { model: order.model } : {}),
                }) as any,
              )
              const childSessionID = childSessionIDFrom(result)
              if (!childSessionID) {
                emitDiagnostic(ctx, {
                  event: "order.stage",
                  runID: run.id,
                  orderID: order.id,
                  rootSessionID,
                  durationMs: Math.max(0, Date.now() - orderStartedAt),
                  outcome: "error",
                  errorKind: "unavailable",
                  errorCode: "no_session_id",
                  data: { stage: "failed" },
                })
                await store.setStage(run.id, order.id, "failed", {
                  note: "subagent returned no session id",
                })
                return
              }
              await store.setStage(run.id, order.id, "running", { childSessionID })
              bound = true
              emitDiagnostic(ctx, {
                event: "order.stage",
                runID: run.id,
                orderID: order.id,
                rootSessionID,
                childSessionID,
                durationMs: Math.max(0, Date.now() - orderStartedAt),
                outcome: "ok",
                data: { stage: "running" },
              })
              // A fast child can report before the ledger binds the id; replay any
              // report that arrived while the order had no child. Replay comes
              // first so optional metadata can never delay a real report.
              try {
                await flushPendingReports(childSessionID, store)
              } catch (error) {
                console.warn("[orca] failed to flush pending reports", error)
              }
              // Seed the actual model and totals once binding lands. This is
              // what catches the implicit default model and any usage event
              // that raced the bind. It is deadline-bound and cancelled on
              // timeout, so a hung metadata read cannot hold the dispatch open.
              await seedSessionUsage(
                ctx,
                store,
                run.id,
                order.id,
                childSessionID,
                USAGE_DISPATCH_TIMEOUT_MS,
              )
            } catch (error) {
              emitDiagnostic(ctx, {
                event: "order.stage",
                runID: run.id,
                orderID: order.id,
                rootSessionID,
                durationMs: Math.max(0, Date.now() - orderStartedAt),
                outcome: "error",
                errorKind: "unknown",
                errorCode: bound ? "bind_failed" : "spawn_failed",
                data: { stage: "failed" },
              })
              await store.setStage(run.id, order.id, "failed", {
                note: String(error).slice(0, 500),
              })
            }
          }),
        )

        const latest = await store.get(run.id).catch((error) => {
          emitError("bind", "unknown", "bind")
          throw error
        })
        const current = new Map((latest?.orders ?? []).map((order) => [order.id, order]))
        const spawned: DispatchOutput["orders"] = orders.map((order) => {
          const live = current.get(order.id) ?? order
          return {
            id: live.id,
            agent: live.agent,
            stage: live.stage,
            ...(live.childSessionID ? { childSessionID: live.childSessionID } : {}),
          }
        })

        emitDiagnostic(ctx, {
          event: "dispatch.ok",
          runID: run.id,
          rootSessionID,
          durationMs: Math.max(0, Date.now() - startedAt),
          outcome: "ok",
          data: {
            orders: orders.length,
            spawned: spawned.filter((order) => order.childSessionID !== undefined).length,
          },
        })

        const output: DispatchOutput = { runID: run.id, orders: spawned }
        return { output }
      },
    })
  })
  registrations.push(registration)
}
