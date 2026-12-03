/**
 * End-to-end acceptance tests for the Orca lifecycle.
 *
 * These use the real `StorageLedger`, the real dispatch/tracking/verify
 * registration functions, and a fake OpenCode host. The host fakes only the
 * seams the plugin touches (tool registration, session lookups, VCS, the shell
 * used by acceptance checks and the subagent tool) so no process, network or
 * model is involved. Assertions check both the durable ledger and the
 * `toView` output the RPC/GUI consume.
 */

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { MissionLookup } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import { registerDispatch } from "../src/orca/dispatch.ts"
import { StorageLedger } from "../src/orca/ledger.ts"
import { flushPendingReports, reconcileRuns, trackSessions } from "../src/orca/track.ts"
import { currentTreeFingerprint, registerVerify } from "../src/orca/verify.ts"
import { runViewSchema } from "../src/rpc.ts"
import { toView } from "../src/orca/types.ts"
import type {
  DispatchOrderInput,
  LedgerStore,
  Order,
  OrcaOptions,
  Run,
  RunView,
  Stage,
  StorageLike,
} from "../src/orca/types.ts"

/** Dispatch and verify are coordinator-only; this fake binds every session. */
const LIVE_MISSIONS: MissionLookup = {
  findByCoordinator: async (sessionID: string) => ({
    id: "mission_test",
    mainSessionID: "ses_main",
    coordinatorSessionID: sessionID,
    state: "running",
    goal: "integration mission",
    updatedAt: 0,
  }),
  listByMain: async () => [],
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** A plain in-memory stand-in for ctx.storage, including the optional scan. */
class MemoryStorage implements StorageLike {
  readonly values = new Map<string, unknown>()

  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value)
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: { key: string; value: unknown }[]
    next?: string
  }> {
    const limit = options.limit ?? 200
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(options.prefix))
      .filter((key) => options.after === undefined || key > options.after)
      .sort()
    const page = keys.slice(0, limit)
    const last = page[page.length - 1]
    const next = keys.length > page.length && last !== undefined ? last : undefined
    return {
      entries: page.map((key) => ({ key, value: this.values.get(key) })),
      ...(next !== undefined ? { next } : {}),
    }
  }
}

// ---------------------------------------------------------------------------
// Fake OpenCode host
// ---------------------------------------------------------------------------

interface StatusEntry {
  file: string
  status: string
}

interface DiffEntry {
  file: string
  patch: string
  additions: number
  deletions: number
  status: string
}

interface ShellResult {
  output: { exitCode?: number; output: string; shellID?: string }
}

function diffEntry(file: string, patch: string): DiffEntry {
  return { file, patch, additions: 1, deletions: 0, status: "modified" }
}

function synthetic(childID: string, text: string): any {
  return {
    type: "session.synthetic",
    data: {
      sessionID: "ses_root",
      text,
      metadata: { source: "subagent", childID, state: "completed" },
    },
  }
}

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  label: string,
  attempts = 400,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeFeed() {
  const queue: any[] = []
  let resolveNext: ((result: IteratorResult<any>) => void) | undefined
  let done = false

  const iterator: AsyncIterator<any> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (done) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    return() {
      done = true
      const resolve = resolveNext
      resolveNext = undefined
      resolve?.({ value: undefined, done: true })
      return Promise.resolve({ value: undefined, done: true })
    },
  }

  return {
    iterable: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<any>,
    push(event: any) {
      if (done) return
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    end() {
      void iterator.return?.()
    },
  }
}

class FakeHost {
  readonly rootSessionID: string
  status: StatusEntry[] = []
  diff: DiffEntry[] = []
  vcsAvailable = true
  /** Child sessions reconciler may inspect, keyed by session id. */
  readonly sessions = new Map<string, any>()
  /** Assistant context for succeeded child sessions, keyed by session id. */
  readonly contexts = new Map<string, any[]>()
  subagent: (input: any) => unknown = () => ({ metadata: { sessionID: "ses_child" } })
  shell: (command: string) => ShellResult = () => ({ output: { exitCode: 0, output: "ok" } })

  readonly tools = new Map<string, any>()
  readonly spawns: any[] = []
  readonly shellCalls: string[] = []
  readonly feed = makeFeed()

  constructor(rootSessionID = "ses_root") {
    this.rootSessionID = rootSessionID
  }

  ctx(): OrcaContext {
    return {
      tool: {
        transform: async (
          callback: (editor: { add: (value: unknown) => void }) => void,
        ) => {
          callback({
            add: (value) => {
              const tool = value as { name: string }
              this.tools.set(tool.name, tool)
            },
          })
          return { dispose: async () => {} }
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          if (sessionID === this.rootSessionID) return { id: this.rootSessionID }
          return this.sessions.get(sessionID)
        },
        context: async ({ sessionID }: { sessionID: string }) =>
          this.contexts.get(sessionID) ?? [],
      },
      vcs: {
        get: async () => (this.vcsAvailable ? { provider: "git", branch: {} } : { branch: {} }),
        status: async () => {
          if (!this.vcsAvailable) throw new Error("vcs unavailable")
          return { data: this.status }
        },
        diff: async () => {
          if (!this.vcsAvailable) throw new Error("vcs unavailable")
          return { data: this.diff }
        },
      },
      worktree: {
        list: async () => ({ data: [{ directory: "/repo" }] }),
      },
      location: {
        directory: "/repo",
        project: { id: "project", canonical: "/repo", directory: "/repo" },
      },
      event: {
        subscribe: (options: any) => {
          options?.signal?.addEventListener("abort", () => this.feed.end())
          return this.feed.iterable
        },
      },
    } as unknown as OrcaContext
  }

  /** The per-call context OpenCode hands to a tool's execute. */
  execution(): any {
    return {
      agent: "orca-coordinator",
      sessionID: this.rootSessionID,
      tool: {
        call: (name: string, input: any) =>
          Effect.tryPromise(async () => {
            if (name === "subagent") {
              this.spawns.push(input)
              return this.subagent(input)
            }
            if (name === "shell") {
              this.shellCalls.push(input.command)
              return this.shell(input.command)
            }
            throw new Error(`unexpected tool call: ${name}`)
          }),
      },
    }
  }
}

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

async function register(host: FakeHost, store: LedgerStore, options: OrcaOptions = {}) {
  const ctx = host.ctx()
  await registerDispatch(ctx, store, options, [], LIVE_MISSIONS)
  await registerVerify(ctx, store, options, [], LIVE_MISSIONS)
  const dispatch = host.tools.get("orca_dispatch")
  const verify = host.tools.get("orca_verify")
  if (!dispatch || !verify) throw new Error("orca tools were not registered")
  return { ctx, dispatch, verify }
}

async function runTool(tool: any, host: FakeHost, input: unknown): Promise<any> {
  const result = await tool.execute(input, host.execution())
  return result?.output ?? result
}

interface Started {
  ledger: StorageLedger
  runID: string
  verify: any
  output: { runID: string; orders: { id: string; agent: string; stage: Stage; childSessionID?: string }[] }
}

async function startRun(
  host: FakeHost,
  storage: StorageLike,
  orders: DispatchOrderInput[],
  options: OrcaOptions = {},
): Promise<Started> {
  const ledger = new StorageLedger(storage)
  const { dispatch, verify } = await register(host, ledger, options)
  const output = await runTool(dispatch, host, { orders })

  // A child that has not reported yet: the reconciler must leave it running.
  for (const order of output.orders as Started["output"]["orders"]) {
    if (order.childSessionID) {
      host.sessions.set(order.childSessionID, {
        id: order.childSessionID,
        outcome: undefined,
        time: { busy: 1, idle: 2 },
      })
    }
  }

  return { ledger, runID: output.runID, verify, output }
}

/** Replace the fake working tree with the given changed files. */
function setTree(host: FakeHost, files: { file: string; patch: string }[]): void {
  host.status = files.map((entry) => ({ file: entry.file, status: "modified" }))
  host.diff = files.map((entry) => diffEntry(entry.file, entry.patch))
}

/** Deliver child reports through the real session event tracker. */
async function deliverReports(
  host: FakeHost,
  ledger: LedgerStore,
  runID: string,
  reports: { child: string; text: string }[],
): Promise<void> {
  const stop = await trackSessions(host.ctx(), ledger)
  try {
    for (const report of reports) host.feed.push(synthetic(report.child, report.text))
    await waitFor(async () => {
      const run = await ledger.get(runID)
      return (
        run !== undefined &&
        run.orders.every((order) => order.stage === "returned" || order.stage === "needs-input")
      )
    }, "child reports to land")
  } finally {
    stop()
  }
}

// ---------------------------------------------------------------------------
// RPC shape validation
// ---------------------------------------------------------------------------

function validate(schema: any, value: any, path: string, errors: string[]): void {
  if (schema.enum !== undefined) {
    if (!schema.enum.includes(value)) errors.push(`${path} is not one of ${schema.enum.join(", ")}`)
    return
  }
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${path} is not an object`)
      return
    }
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}.${key} is required`)
    }
    for (const key of Object.keys(value)) {
      if (!(key in (schema.properties ?? {}))) errors.push(`${path}.${key} is not in the schema`)
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) validate(child, (value as any)[key], `${path}.${key}`, errors)
    }
    return
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path} is not an array`)
      return
    }
    value.forEach((entry, index) => validate(schema.items, entry, `${path}[${index}]`, errors))
    return
  }
  if (schema.type === "string" && typeof value !== "string") {
    errors.push(`${path} is not a string`)
  }
  if (schema.type === "number" && typeof value !== "number") {
    errors.push(`${path} is not a number`)
  }
  if (schema.type === "boolean" && typeof value !== "boolean") {
    errors.push(`${path} is not a boolean`)
  }
}

/** The RPC/GUI must be able to render this view without hitting an unknown field. */
function expectRpcView(view: RunView): void {
  // The RPC boundary is JSON: optional `undefined` fields are dropped by
  // serialization, so validate exactly what crosses the wire.
  const wire = JSON.parse(JSON.stringify(view)) as unknown
  const errors: string[] = []
  validate(runViewSchema, wire, "view", errors)
  expect(errors).toEqual([])
}

function orderOf(run: Run, id: string): Order {
  const order = run.orders.find((candidate) => candidate.id === id)
  if (!order) throw new Error(`order ${id} is missing`)
  return order
}

// ---------------------------------------------------------------------------
// (1) Two-order lifecycle
// ---------------------------------------------------------------------------

describe("two-order lifecycle", () => {
  test("binds children, delivers reports, and verifies one failure without losing the other's evidence", async () => {
    const storage = new MemoryStorage()
    const host = new FakeHost()
    const children = new Map([
      ["do api", "ses_api"],
      ["do ui", "ses_ui"],
    ])
    host.subagent = (input: any) => ({
      metadata: {
        sessionID: children.get(String(input.prompt).split("\n").at(-1) ?? ""),
      },
    })

    const started = await startRun(host, storage, [
      {
        id: "api",
        goal: "API work",
        prompt: "do api",
        files: ["src/api.ts"],
        acceptance: ["check:api"],
      },
      {
        id: "ui",
        goal: "UI work",
        prompt: "do ui",
        files: ["src/ui.ts"],
        acceptance: ["check:ui"],
      },
    ])

    expect(started.output.orders).toEqual([
      { id: "api", agent: "orca-general", stage: "running", childSessionID: "ses_api" },
      { id: "ui", agent: "orca-general", stage: "running", childSessionID: "ses_ui" },
    ])

    const selected = (await started.ledger.get(started.runID))!
    expect(selected.orders.map((order) => [order.id, order.stage, order.childSessionID])).toEqual([
      ["api", "running", "ses_api"],
      ["ui", "running", "ses_ui"],
    ])

    // The children write their files.
    setTree(host, [
      { file: "src/api.ts", patch: "@@ api @@" },
      { file: "src/ui.ts", patch: "@@ ui @@" },
    ])

    // Everyone reports; the UI acceptance check fails.
    host.shell = (command) =>
      command === "check:api"
        ? { output: { exitCode: 0, output: "api ok" } }
        : { output: { exitCode: 1, output: "ui failed" } }

    await deliverReports(host, started.ledger, started.runID, [
      { child: "ses_api", text: "API report\n\nstatus: done" },
      { child: "ses_ui", text: "UI report\n\nstatus: done" },
    ])

    const returned = (await started.ledger.get(started.runID))!
    expect(returned.orders.map((order) => order.stage)).toEqual(["returned", "returned"])

    const result = await runTool(started.verify, host, {})
    expect(result.runID).toBe(started.runID)
    expect(result.verdict).toBe("failed")
    expect(result.orders).toEqual([
      { id: "api", verdict: "verified", reasons: [] },
      { id: "ui", verdict: "failed", reasons: ["check failed: check:ui"] },
    ])
    expect(result.unattributed).toEqual([])
    expect(result.checks).toHaveLength(2)

    // The durable ledger keeps the passing order's evidence intact while the
    // failing order fails.
    const persisted = (await started.ledger.get(started.runID))!
    const api = orderOf(persisted, "api")
    const ui = orderOf(persisted, "ui")

    expect(api.stage).toBe("verified")
    expect(api.verify?.verdict).toBe("verified")
    expect(api.verify?.attributed).toEqual(["src/api.ts"])
    expect(api.verify?.checks).toEqual([
      { name: "check:api", passed: true, incomplete: false, outputTail: "api ok" },
    ])
    expect(api.verify?.unattributed).toEqual([])

    expect(ui.stage).toBe("failed")
    expect(ui.verify?.verdict).toBe("failed")
    expect(ui.verify?.attributed).toEqual(["src/ui.ts"])
    expect(ui.verify?.checks).toEqual([
      { name: "check:ui", passed: false, incomplete: false, outputTail: "ui failed" },
    ])

    // The same evidence reaches the RPC/GUI shape.
    const fingerprint = await currentTreeFingerprint(host.ctx())
    expect(fingerprint).toBeDefined()
    const view = toView(persisted, fingerprint)
    expectRpcView(view)
    expect(view.orders.map((order) => order.id)).toEqual(["api", "ui"])
    expect(view.orders[0]).toMatchObject({
      stage: "verified",
      verdict: "verified",
      changedFiles: ["src/api.ts"],
      checks: api.verify?.checks,
    })
    expect(view.orders[0]?.stale).toBeUndefined()
    expect(view.orders[1]).toMatchObject({
      stage: "failed",
      verdict: "failed",
      changedFiles: ["src/ui.ts"],
    })
    expect(view.orders[1]?.reasons).toContain("check failed: check:ui")
    expect(view.unattributed).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// (2) Freshness after a tree change
// ---------------------------------------------------------------------------

describe("verified view freshness", () => {
  test("goes stale after a fingerprint change and only a complete re-verify clears it", async () => {
    const storage = new MemoryStorage()
    const host = new FakeHost()
    host.subagent = () => ({ metadata: { sessionID: "ses_child" } })
    host.shell = () => ({ output: { exitCode: 0, output: "a ok" } })

    const started = await startRun(host, storage, [
      {
        id: "W1",
        goal: "change a",
        prompt: "do a",
        files: ["src/a.ts"],
        acceptance: ["check:a"],
      },
    ])

    setTree(host, [{ file: "src/a.ts", patch: "@@ v1 @@" }])
    await deliverReports(host, started.ledger, started.runID, [
      { child: "ses_child", text: "Done\n\nstatus: done" },
    ])

    const first = await runTool(started.verify, host, {})
    expect(first.verdict).toBe("verified")

    const verified = (await started.ledger.get(started.runID))!
    const firstFingerprint = orderOf(verified, "W1").verify?.fingerprint
    expect(firstFingerprint).toBeDefined()

    const sameFingerprint = await currentTreeFingerprint(host.ctx())
    const fresh = toView(verified, sameFingerprint)
    expect(fresh.orders[0]?.verdict).toBe("verified")
    expect(fresh.orders[0]?.stale).toBeUndefined()

    // Another write changes the tree after verification.
    setTree(host, [{ file: "src/a.ts", patch: "@@ v2 @@" }])
    const changedFingerprint = await currentTreeFingerprint(host.ctx())
    expect(changedFingerprint).not.toBe(firstFingerprint)

    const stale = toView(verified, changedFingerprint)
    expect(stale.orders[0]?.verdict).toBeUndefined()
    expect(stale.orders[0]?.stale).toBe(true)
    expect(stale.orders[0]?.reasons).toContain("tree changed since verification")
    // Reading the view never rewrites the durable evidence.
    expect(orderOf((await started.ledger.get(started.runID))!, "W1").verify?.fingerprint).toBe(
      firstFingerprint,
    )

    // Incomplete evidence: no VCS provider, so verification must fail closed
    // without recording a new fingerprint. The view stays stale.
    host.vcsAvailable = false
    const incomplete = await runTool(started.verify, host, {})
    expect(incomplete.verdict).toBe("unverified")
    expect(incomplete.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["no VCS evidence"] },
    ])

    const afterIncomplete = (await started.ledger.get(started.runID))!
    expect(afterIncomplete.orders[0]?.stage).toBe("returned")
    expect(afterIncomplete.orders[0]?.verify?.verdict).toBe("unverified")
    expect(afterIncomplete.orders[0]?.verify?.fingerprint).toBeUndefined()

    host.vcsAvailable = true
    const stillStale = toView(afterIncomplete, changedFingerprint)
    expect(stillStale.orders[0]?.stale).toBe(true)
    expect(stillStale.orders[0]?.verdict).toBeUndefined()

    // Complete evidence clears stale and gets a new verdict.
    const complete = await runTool(started.verify, host, {})
    expect(complete.verdict).toBe("verified")
    expect(complete.orders).toEqual([{ id: "W1", verdict: "verified", reasons: [] }])

    const afterComplete = (await started.ledger.get(started.runID))!
    expect(afterComplete.orders[0]?.stage).toBe("verified")
    expect(afterComplete.orders[0]?.verify?.fingerprint).toBe(changedFingerprint)
    expect(afterComplete.orders[0]?.verify?.attributed).toEqual(["src/a.ts"])

    const freshAgain = toView(afterComplete, changedFingerprint)
    expectRpcView(freshAgain)
    expect(freshAgain.orders[0]?.stale).toBeUndefined()
    expect(freshAgain.orders[0]?.verdict).toBe("verified")
  })
})

// ---------------------------------------------------------------------------
// (3) Restart and startup reconciliation
// ---------------------------------------------------------------------------

describe("restart reconciliation", () => {
  test("recovers queued, succeeded, missing, and busy orders from the same storage", async () => {
    const storage = new MemoryStorage()
    const host = new FakeHost()

    const baseline = {
      capturedAt: 1,
      paths: [] as string[],
      untracked: [] as string[],
      diffHash: "baseline",
      entries: [] as { path: string; hash: string; additions: number; deletions: number; status: string }[],
    }

    const baseOrder = (id: string, childSessionID?: string): Order => ({
      id,
      goal: `Goal ${id}`,
      files: [`src/${id}.ts`],
      acceptance: [],
      agent: "orca-general",
      prompt: `Do ${id}`,
      stage: "queued",
      createdAt: 1,
      ...(childSessionID ? { childSessionID } : {}),
    })

    const before = new StorageLedger(storage)
    const created = await before.create({
      rootSessionID: host.rootSessionID,
      baseline,
      orders: [
        baseOrder("queued"),
        baseOrder("ok", "ses_ok"),
        baseOrder("missing", "ses_missing"),
        baseOrder("busy", "ses_busy"),
      ],
    })

    // The crash left these durable stages behind.
    await before.setStage(created.id, "ok", "running")
    await before.setStage(created.id, "missing", "running")
    await before.setStage(created.id, "busy", "returned", {
      note: "stale report",
      returnedAt: 50,
    })

    host.sessions.set("ses_ok", {
      id: "ses_ok",
      outcome: "succeeded",
      time: { busy: 5, idle: 10 },
    })
    host.contexts.set("ses_ok", [
      { type: "user", text: "do it" },
      { type: "assistant", content: [{ type: "text", text: "Finished ok" }] },
    ])
    host.sessions.set("ses_busy", {
      id: "ses_busy",
      outcome: "succeeded",
      time: { busy: 20, idle: 10 },
    })
    // ses_missing intentionally has no session.

    // Discard the old ledger instance and rebuild over the same storage.
    let changes = 0
    const restarted = new StorageLedger(storage, () => {
      changes += 1
    })

    expect(await reconcileRuns(host.ctx(), restarted)).toBe(4)
    expect(changes).toBe(4)

    const run = (await restarted.get(created.id))!
    expect(orderOf(run, "queued").stage).toBe("needs-input")
    expect(orderOf(run, "queued").note).toBe("dispatch interrupted; retry")
    expect(orderOf(run, "ok").stage).toBe("returned")
    expect(orderOf(run, "ok").note).toBe("Finished ok")
    expect(typeof orderOf(run, "ok").returnedAt).toBe("number")
    expect(orderOf(run, "missing").stage).toBe("failed")
    expect(orderOf(run, "missing").note).toBe("child session missing")
    expect(orderOf(run, "busy").stage).toBe("running")
    expect(orderOf(run, "busy").note).toBe("resumed")

    // The reconciled state is renderable by the RPC/GUI.
    const fingerprint = await currentTreeFingerprint(host.ctx())
    const view = toView(run, fingerprint)
    expectRpcView(view)
    expect(view.orders.map((order) => order.stage)).toEqual([
      "needs-input",
      "returned",
      "failed",
      "running",
    ])

    // A second restart must not reapply the same report or bump the revision.
    const okReturnedAt = orderOf(run, "ok").returnedAt
    let changesAgain = 0
    const again = new StorageLedger(storage, () => {
      changesAgain += 1
    })

    expect(await reconcileRuns(host.ctx(), again)).toBe(2)
    expect(changesAgain).toBe(0)

    const repeated = (await again.get(created.id))!
    expect(repeated.revision).toBe(run.revision)
    expect(orderOf(repeated, "ok").returnedAt).toBe(okReturnedAt)
    expect(orderOf(repeated, "ok").note).toBe("Finished ok")
    expect(orderOf(repeated, "queued").stage).toBe("needs-input")

    const repeatedView = toView(repeated, fingerprint)
    expectRpcView(repeatedView)
    expect(repeatedView.orders.map((order) => order.stage)).toEqual([
      "needs-input",
      "returned",
      "failed",
      "running",
    ])

    // Calling it once more on the same instance is inert too.
    expect(await reconcileRuns(host.ctx(), again)).toBe(2)
    expect(changesAgain).toBe(0)
    expect((await again.get(created.id))!.revision).toBe(run.revision)
  })

  test("leaves the ledger untouched when storage.scan is unavailable", async () => {
    const storage = new MemoryStorage()
    const host = new FakeHost()

    const before = new StorageLedger(storage)
    const created = await before.create({
      rootSessionID: host.rootSessionID,
      orders: [
        {
          id: "queued",
          goal: "queued",
          files: ["src/queued.ts"],
          acceptance: [],
          agent: "orca-general",
          prompt: "Do it",
          stage: "queued",
          createdAt: 1,
        },
      ],
    })

    // A backend without scan has no durable enumeration.
    ;(storage as { scan?: unknown }).scan = undefined

    let changes = 0
    const restarted = new StorageLedger(storage, () => {
      changes += 1
    })

    expect(await reconcileRuns(host.ctx(), restarted)).toBe(0)
    expect(changes).toBe(0)

    const run = (await restarted.get(created.id))!
    expect(run.revision).toBe(created.revision)
    expect(orderOf(run, "queued").stage).toBe("queued")

    const view = toView(run, undefined)
    expectRpcView(view)
    expect(view.orders[0]?.stage).toBe("queued")
  })
})

// ---------------------------------------------------------------------------
// (5) Terminal evidence
// ---------------------------------------------------------------------------

describe("terminal evidence", () => {
  test("a no-message failure keeps its completion time and a buffered report cannot resurrect it", async () => {
    const storage = new MemoryStorage()
    const host = new FakeHost()
    const ledger = new StorageLedger(storage)

    const created = await ledger.create({
      rootSessionID: host.rootSessionID,
      orders: [
        {
          id: "W1",
          goal: "work",
          files: ["src/work.ts"],
          acceptance: [],
          agent: "orca-general",
          prompt: "Do it",
          stage: "running",
          createdAt: 1,
        },
      ],
    })
    // `create` normalizes new orders to queued; this order was already dispatched.
    await ledger.setStage(created.id, "W1", "running")

    const stop = await trackSessions(host.ctx(), ledger)
    try {
      // The child finishes before the ledger binds its session, so the report
      // is only buffered.
      host.feed.push(synthetic("ses_late", "status: done\nFinished early"))
      await sleep(10)

      await ledger.setStage(created.id, "W1", "running", { childSessionID: "ses_late" })

      // The execution then fails with no error message at all.
      host.feed.push({ type: "session.execution.failed", data: { sessionID: "ses_late" } })
      await waitFor(async () => {
        const order = orderOf((await ledger.get(created.id))!, "W1")
        return order.stage === "failed"
      }, "failed execution")

      const failed = orderOf((await ledger.get(created.id))!, "W1")
      const failedAt = failed.returnedAt
      expect(failed.note).toBeUndefined()
      expect(typeof failedAt).toBe("number")
      const revisionBeforeFlush = (await ledger.get(created.id))!.revision

      // The older buffered report must not turn the failure back into returned,
      // and the skipped flush must not bump the revision.
      expect(await flushPendingReports("ses_late", ledger)).toBe(false)

      const after = (await ledger.get(created.id))!
      const order = orderOf(after, "W1")
      expect(order.stage).toBe("failed")
      expect(order.note).toBeUndefined()
      expect(order.returnedAt).toBe(failedAt)
      expect(after.revision).toBe(revisionBeforeFlush)
    } finally {
      stop()
    }
  })
})
