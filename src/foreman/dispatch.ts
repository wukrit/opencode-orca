/**
 * `foreman_dispatch`: turn validated orders into a persisted run and spawn one native
 * `subagent` child per order. The pure pieces (`makeBaseline`, `validateDispatch`) stay
 * free of OpenCode imports so they can be unit-tested without a server.
 */

import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { ForemanContext } from "./context.ts"
import { flushPendingReports } from "./track.ts"
import { orderId } from "./types.ts"
import type {
  Baseline,
  BaselineEntry,
  DispatchInput,
  DispatchOrderInput,
  DispatchOutput,
  ForemanOptions,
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

const TOOL_NAME = "foreman_dispatch"
const DEFAULT_AGENT = "foreman-general"
const DEFAULT_MAX_ORDERS = 8
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const DISPATCH_DESCRIPTION = [
  "Dispatch work to Foreman subagents. Each order runs in its own child session, in parallel.",
  "Write orders must declare disjoint files; an order with no files is read-only, may overlap,",
  "and must use a read-only agent (foreman-reviewer or foreman-researcher).",
  "Roster agents: foreman-builder (small mechanical edits), foreman-general (multi-step work and tests),",
  "foreman-reviewer (read-only review), foreman-researcher (long investigation).",
  "Returns the run id and the per-order stage once every child has been spawned.",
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
          id: { type: "string" },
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
          childSessionID: { type: "string" },
          stage: {
            type: "string",
            enum: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
          },
        },
        required: ["id", "stage"],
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
 */
export function makeBaseline(
  status: readonly { file: string; status: string }[],
  diff: readonly { file: string; patch: string; additions: number; deletions: number; status: string }[],
): Baseline {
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
 * Validate and normalize a `foreman_dispatch` payload. Pure: no clock beyond `Date.now()`
 * for `createdAt`, and no I/O. On any error the orders are dropped, so a caller that
 * ignores the error list cannot dispatch a half-valid plan.
 */
export function validateDispatch(
  input: DispatchInput,
  options: ForemanOptions,
): { orders: Order[]; errors: string[] } {
  const errors: string[] = []
  const rawOrders: readonly DispatchOrderInput[] = Array.isArray(input?.orders) ? input.orders : []

  if (rawOrders.length === 0) {
    return { orders: [], errors: ["Foreman dispatch needs at least one order."] }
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
  const reviewerAgent = normalizeText(options.reviewerAgent) ?? "foreman-reviewer"
  const readOnlyAgents = new Set(["foreman-reviewer", "foreman-researcher", reviewerAgent])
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

/** `vcs.status()`/`vcs.diff()` answer with `{ data }`; accept a bare array too. */
function collectEntries<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  const data = (value as { data?: unknown } | null | undefined)?.data
  return Array.isArray(data) ? (data as T[]) : []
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
 * Register the `foreman_dispatch` tool. It is direct-only (`codemode: false`) because it
 * has side effects: a run is created and children are spawned.
 */
export async function registerDispatch(
  ctx: ForemanContext,
  store: LedgerStore,
  options: ForemanOptions,
): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      description: DISPATCH_DESCRIPTION,
      input: dispatchInputSchema as any,
      output: dispatchOutputSchema as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        if (String(context.agent) !== "foreman") {
          throw new Error("foreman_dispatch is only available to the Foreman agent.")
        }

        const { orders, errors } = validateDispatch((raw ?? {}) as DispatchInput, options)
        if (errors.length > 0) {
          throw new Error(`foreman_dispatch rejected:\n${errors.join("\n")}`)
        }

        const root = await ctx.session.get({ sessionID: context.sessionID })
        if (root?.parentID) {
          throw new Error("foreman_dispatch is only available to the Foreman agent.")
        }

        const status = await ctx.vcs.status()
        const diff = await ctx.vcs.diff({ mode: "working", context: 3, untracked: "files" })
        const baseline = makeBaseline(
          collectEntries<StatusEntry>(status),
          collectEntries<DiffEntry>(diff),
        )

        const run = await store.create({
          rootSessionID: context.sessionID,
          orders,
          baseline,
        })

        await Promise.allSettled(
          orders.map(async (order) => {
            try {
              const result = await Effect.runPromise(
                context.tool.call("subagent", {
                  agent: order.agent,
                  description: order.goal.slice(0, 80),
                  prompt: order.prompt,
                  ...(order.model ? { model: order.model } : {}),
                }) as any,
              )
              const childSessionID = childSessionIDFrom(result)
              if (!childSessionID) {
                await store.setStage(run.id, order.id, "failed", {
                  note: "subagent returned no session id",
                })
                return
              }
              await store.setStage(run.id, order.id, "running", { childSessionID })
              // A fast child can report before the ledger binds the id; replay any
              // report that arrived while the order had no child.
              try {
                await flushPendingReports(childSessionID, store)
              } catch (error) {
                console.warn("[foreman] failed to flush pending reports", error)
              }
            } catch (error) {
              await store.setStage(run.id, order.id, "failed", {
                note: String(error).slice(0, 500),
              })
            }
          }),
        )

        const latest = await store.get(run.id)
        const current = new Map((latest?.orders ?? []).map((order) => [order.id, order]))
        const spawned: DispatchOutput["orders"] = orders.map((order) => {
          const live = current.get(order.id) ?? order
          return {
            id: live.id,
            stage: live.stage,
            ...(live.childSessionID ? { childSessionID: live.childSessionID } : {}),
          }
        })

        const output: DispatchOutput = { runID: run.id, orders: spawned }
        return { output }
      },
    })
  })
}
