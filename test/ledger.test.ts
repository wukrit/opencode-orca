import { describe, expect, test } from "bun:test"
import {
  PANEL_HISTORY_LIMIT,
  STATUS_RUN_HARD_CAP,
  STATUS_RUN_LIMIT,
  StorageLedger,
} from "../src/orca/ledger.ts"
import type { Order, Run, StorageLike } from "../src/orca/types.ts"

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
}

/** Counts writes so a test can prove an unchanged mutation never reached storage. */
class CountingStorage extends MemoryStorage {
  writes = 0

  override async set(key: string, value: unknown): Promise<void> {
    this.writes += 1
    return super.set(key, value)
  }
}

/** Counts run-body reads, not index/metadata reads, for panel-refresh tests. */
class ReadCountingStorage extends MemoryStorage {
  runReads = 0

  override async get(key: string): Promise<unknown> {
    if (key.startsWith("orca/run/")) this.runReads += 1
    return super.get(key)
  }

  resetRunReads(): void {
    this.runReads = 0
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Storage with artificial latency. A small `set` delay makes two creates
 * interleave between reading and writing the root index; a `get` delay makes
 * prune's index read slow enough for a concurrent create to land in between.
 */
class SlowStorage extends MemoryStorage {
  constructor(
    private readonly setDelayMs = 0,
    private readonly getDelayMs = 0,
  ) {
    super()
  }

  override async get(key: string): Promise<unknown> {
    if (this.getDelayMs > 0) await delay(this.getDelayMs)
    return super.get(key)
  }

  override async set(key: string, value: unknown): Promise<void> {
    if (this.setDelayMs > 0) await delay(this.setDelayMs)
    return super.set(key, value)
  }
}

/**
 * Storage implementing the optional `scan`, with a tiny page size so paging is
 * exercised without creating hundreds of runs.
 */
class ScanStorage extends MemoryStorage {
  scans = 0

  constructor(private readonly pageSize = 2) {
    super()
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: { key: string; value: unknown }[]
    next?: string
  }> {
    this.scans += 1
    const limit = Math.min(this.pageSize, options.limit ?? this.pageSize)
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

type StorageOperation = "get" | "set" | "remove"

interface FaultOptions {
  message?: string
  /** How many matching calls fail before the rule is exhausted. */
  count?: number
  /** Apply the operation and then throw, modelling an ambiguous write. */
  afterWrite?: boolean
}

interface FaultRule {
  operation: StorageOperation
  prefix: string
  message: string
  remaining: number
  afterWrite: boolean
}

/**
 * Storage that can fail chosen operations on matching keys, once or repeatedly.
 * Several independent rules may be active at once so a test can reproduce
 * combined faults (for example, a failed write whose cleanup also fails).
 */
class FaultStorage extends ScanStorage {
  private rules: FaultRule[] = []

  fail(operation: StorageOperation, prefix: string, options: FaultOptions = {}): void {
    this.rules.push({
      operation,
      prefix,
      message: options.message ?? "storage down",
      remaining: options.count ?? 1,
      afterWrite: options.afterWrite ?? false,
    })
  }

  clearFault(): void {
    this.rules = []
  }

  private fault(operation: StorageOperation, key: string): FaultRule | undefined {
    for (const rule of this.rules) {
      if (rule.operation !== operation || !key.startsWith(rule.prefix)) continue
      if (rule.remaining <= 0) continue
      rule.remaining -= 1
      return rule
    }
    return undefined
  }

  override async get(key: string): Promise<unknown> {
    const rule = this.fault("get", key)
    if (rule) throw new Error(rule.message)
    return super.get(key)
  }

  override async set(key: string, value: unknown): Promise<void> {
    const rule = this.fault("set", key)
    if (rule) {
      if (rule.afterWrite) await super.set(key, value)
      throw new Error(rule.message)
    }
    return super.set(key, value)
  }

  override async remove(key: string): Promise<void> {
    const rule = this.fault("remove", key)
    if (rule) {
      if (rule.afterWrite) await super.remove(key)
      throw new Error(rule.message)
    }
    return super.remove(key)
  }
}

/** The process is gone: no further storage call can observe or change state. */
class CrashError extends Error {
  constructor() {
    super("process stopped")
  }
}

/**
 * Storage that dies after a chosen number of writes, deterministically, so a
 * test can stop at every crash prefix instead of injecting a rejecting write.
 *
 * A crash happens *after* the selected write lands: that write is kept, and
 * every later `get`/`set`/`remove` throws. This means the ledger's compensating
 * writes (which run when a must-not-happen error escapes) cannot change state
 * either, exactly as if the process had died before compensation. `reopen`
 * then models a fresh process reading the same durable state: reads work, and
 * writes stay refused so recovery cannot be mistaken for repair.
 */
class CrashStorage extends ScanStorage {
  private crashAt: number | undefined
  private count = 0
  private stopped = false
  private readOnly = false

  /** Start counting writes; the process dies after `crashAt` of them land. */
  arm(crashAt: number): void {
    this.crashAt = crashAt
    this.count = 0
    this.stopped = false
    this.readOnly = false
  }

  /** Open the frozen state read-only, as a fresh process would. */
  reopenForReads(): void {
    this.stopped = false
    this.readOnly = true
  }

  get writesApplied(): number {
    return this.count
  }

  private ensureAlive(): void {
    if (this.stopped) throw new CrashError()
  }

  override async get(key: string): Promise<unknown> {
    this.ensureAlive()
    return super.get(key)
  }

  override async set(key: string, value: unknown): Promise<void> {
    this.ensureAlive()
    if (this.readOnly) throw new CrashError()
    this.beforeWrite()
    await super.set(key, value)
    this.afterWrite()
  }

  override async remove(key: string): Promise<void> {
    this.ensureAlive()
    if (this.readOnly) throw new CrashError()
    this.beforeWrite()
    await super.remove(key)
    this.afterWrite()
  }

  private beforeWrite(): void {
    if (this.crashAt === undefined || this.count < this.crashAt) return
    this.stopped = true
    throw new CrashError()
  }

  private afterWrite(): void {
    this.count += 1
    if (this.crashAt !== undefined && this.count >= this.crashAt) this.stopped = true
  }
}

function runKeys(storage: MemoryStorage): string[] {
  return [...storage.values.keys()].filter((key) => key.startsWith("orca/run/"))
}

function runIDs(storage: MemoryStorage): string[] {
  return runKeys(storage).map((key) => key.slice("orca/run/".length))
}

async function seededStorage(previous: boolean): Promise<{
  storage: CrashStorage
  previous?: Run
}> {
  const storage = new CrashStorage(2)
  if (!previous) return { storage }

  const ledger = new StorageLedger(storage)
  const run = await ledger.create(input("ses_root"))
  return { storage, previous: run }
}

/** The ledger logs expected rollback/cleanup failures; keep test output quiet. */
async function withoutWarnings<T>(run: () => Promise<T>): Promise<T> {
  const original = console.warn
  console.warn = () => {}
  try {
    return await run()
  } finally {
    console.warn = original
  }
}

function order(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: `Do ${id}`,
    stage: "queued",
    createdAt: 1,
    ...overrides,
  }
}

function input(rootSessionID: string, orders: Order[] = [order("W1")]) {
  return { rootSessionID, orders }
}

function verifiedResult(): Order["verify"] {
  return {
    verdict: "verified",
    reasons: [],
    checks: [],
    attributed: [],
    unattributed: [],
    at: 1,
  }
}

function runAt(storage: MemoryStorage, run: Run, updatedAt: number, stage?: Order["stage"]): void {
  const next: Run = {
    ...run,
    updatedAt,
    orders: run.orders.map((candidate) => ({
      ...candidate,
      stage: stage ?? candidate.stage,
    })),
  }
  storage.values.set(`orca/run/${run.id}`, next)
}

describe("StorageLedger", () => {
  test("creates a run, reads it back, and makes it active and listed", async () => {
    const storage = new MemoryStorage()
    const changes: Run[] = []
    const ledger = new StorageLedger(storage, (run) => changes.push(run))

    const run = await ledger.create(input("ses_root"))

    expect(run.id).toMatch(/^run_[0-9a-z]+$/)
    expect(run.revision).toBe(0)
    expect(run.decisions).toEqual([])
    expect(run.notified).toEqual({})
    expect(run.orders[0]!.stage).toBe("queued")
    expect(run.orders[0]!.createdAt).toBe(run.createdAt)
    expect(changes).toHaveLength(1)

    const fetched = await ledger.get(run.id)
    expect(fetched?.id).toBe(run.id)

    const active = await ledger.active("ses_root")
    expect(active?.id).toBe(run.id)

    const listed = await ledger.list("ses_root")
    expect(listed.map((candidate) => candidate.id)).toEqual([run.id])
  })

  test("update bumps revision, persists, and emits", async () => {
    const storage = new MemoryStorage()
    const changes: Run[] = []
    const ledger = new StorageLedger(storage, (run) => changes.push(run))
    const run = await ledger.create(input("ses_root"))

    const updated = await ledger.update(run.id, (draft) => {
      draft.orders[0]!.goal = "Rewritten"
    })

    expect(updated?.revision).toBe(1)
    expect(updated?.orders[0]!.goal).toBe("Rewritten")
    expect(updated?.updatedAt).toBeGreaterThanOrEqual(run.updatedAt)
    expect(changes).toHaveLength(2)

    const fetched = await ledger.get(run.id)
    expect(fetched?.revision).toBe(1)
    expect(fetched?.orders[0]!.goal).toBe("Rewritten")

    expect(await ledger.update("run_missing", () => {})).toBeUndefined()
  })

  test("an unchanged update writes nothing, keeps the revision, and does not emit", async () => {
    const storage = new CountingStorage()
    const changes: Run[] = []
    const ledger = new StorageLedger(storage, (run) => changes.push(run))
    const run = await ledger.create(input("ses_root"))
    const writesAfterCreate = storage.writes
    const eventsAfterCreate = changes.length

    const untouched = await ledger.update(run.id, () => {})
    expect(untouched?.revision).toBe(run.revision)
    expect(untouched?.updatedAt).toBe(run.updatedAt)

    // A mutation that rewrites the same values is also unchanged.
    const reverted = await ledger.update(run.id, (draft) => {
      const goal = draft.orders[0]!.goal
      draft.orders[0]!.goal = "temporary"
      draft.orders[0]!.goal = goal
    })
    expect(reverted?.revision).toBe(run.revision)

    expect(storage.writes).toBe(writesAfterCreate)
    expect(changes).toHaveLength(eventsAfterCreate)
    expect((await ledger.get(run.id))?.revision).toBe(run.revision)
  })

  test("reapplying stored values is a no-op while a real mutation still writes", async () => {
    const storage = new CountingStorage()
    const changes: Run[] = []
    const ledger = new StorageLedger(storage, (run) => changes.push(run))
    const run = await ledger.create(input("ses_root"))

    const running = await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child",
    })
    expect(running?.revision).toBe(1)
    let writes = storage.writes
    let events = changes.length

    const sameStage = await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child",
    })
    expect(sameStage?.revision).toBe(1)
    expect(storage.writes).toBe(writes)
    expect(changes).toHaveLength(events)

    const sameOrder = await ledger.setOrder(run.id, "W1", {
      goal: "Goal W1",
      childSessionID: "ses_child",
    })
    expect(sameOrder?.revision).toBe(1)
    expect(storage.writes).toBe(writes)
    expect(changes).toHaveLength(events)

    const returned = await ledger.setStage(run.id, "W1", "returned", { note: "done" })
    expect(returned?.revision).toBe(2)
    expect(storage.writes).toBeGreaterThan(writes)
    expect(changes).toHaveLength(events + 1)

    writes = storage.writes
    events = changes.length
    const sameTerminal = await ledger.setStage(run.id, "W1", "returned", { note: "done" })
    expect(sameTerminal?.revision).toBe(2)
    expect(storage.writes).toBe(writes)
    expect(changes).toHaveLength(events)
  })

  test("a repeated decision answer is unchanged and a new answer writes", async () => {
    const storage = new CountingStorage()
    const changes: Run[] = []
    const ledger = new StorageLedger(storage, (run) => changes.push(run))
    const run = await ledger.create(input("ses_root"))
    const decided = await ledger.addDecision(run.id, {
      question: "Ship?",
      options: ["yes", "no"],
    })
    const decisionID = decided!.decisions[0]!.id

    const answered = await ledger.answerDecision(run.id, decisionID, "yes")
    expect(answered?.revision).toBe(2)
    const writes = storage.writes
    const events = changes.length

    const repeated = await ledger.answerDecision(run.id, decisionID, "yes")
    expect(repeated?.revision).toBe(2)
    expect(storage.writes).toBe(writes)
    expect(changes).toHaveLength(events)

    const changed = await ledger.answerDecision(run.id, decisionID, "no")
    expect(changed?.revision).toBe(3)
    expect(storage.writes).toBeGreaterThan(writes)
  })

  test("concurrent identical mutations serialize into one write and one revision", async () => {
    const storage = new SlowStorage(1)
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root", [order("W1")]))

    const [first, second] = await Promise.all([
      ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child" }),
      ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child" }),
    ])

    expect(first?.revision).toBe(1)
    expect(second?.revision).toBe(1)
    const stored = await ledger.get(run.id)
    expect(stored?.revision).toBe(1)
    expect(stored?.orders[0]!.stage).toBe("running")
    expect(stored?.orders[0]!.childSessionID).toBe("ses_child")
  })

  test("listForPanel bounds settled history without hiding open work or deleting data", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const open = await ledger.create(input("ses_root", [order("W1")]))
    runAt(storage, open, 0, "running")

    const settled: Run[] = []
    for (let i = 0; i < PANEL_HISTORY_LIMIT + 3; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
      settled.push(run)
    }

    const all = await ledger.list("ses_root")
    expect(all).toHaveLength(PANEL_HISTORY_LIMIT + 4)

    const panel = await ledger.listForPanel("ses_root")
    expect(panel.map((run) => run.id)).toContain(open.id)
    // The newest settled run is active and already inside the bounded slice.
    expect(panel.filter((run) => run.id !== open.id)).toHaveLength(PANEL_HISTORY_LIMIT)
    expect(panel.map((run) => run.id)).toContain(settled.at(-1)!.id)
    expect(panel.map((run) => run.id)).not.toContain(settled[0]!.id)

    // Still newest first, and nothing was removed from storage or the index.
    expect(panel.map((run) => run.updatedAt)).toEqual(
      [...panel.map((run) => run.updatedAt)].sort((a, b) => b - a),
    )
    expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual(
      all.map((run) => run.id),
    )
    expect(storage.values.has(`orca/run/${settled[0]!.id}`)).toBe(true)
    expect(storage.values.get("orca/index/ses_root")).toEqual(
      expect.arrayContaining(all.map((run) => run.id)),
    )
  })

  test("listForPanel keeps an old active run and an open decision beyond the bound", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const decided = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.addDecision(decided.id, { question: "Ship?", options: ["yes", "no"] })
    runAt(storage, (await ledger.get(decided.id))!, 0, "verified")

    const active = await ledger.create(input("ses_root", [order("W1")]))
    runAt(storage, active, 1, "verified")

    for (let i = 0; i < PANEL_HISTORY_LIMIT + 3; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 10) * 1_000, "verified")
    }
    storage.values.set("orca/active/ses_root", active.id)

    const panel = await ledger.listForPanel("ses_root")
    const ids = panel.map((run) => run.id)
    expect(ids).toContain(decided.id)
    expect(ids).toContain(active.id)
    expect(panel.filter((run) => run.id !== decided.id && run.id !== active.id)).toHaveLength(
      PANEL_HISTORY_LIMIT,
    )
  })

  test("listForPanel falls back once for legacy roots, then bounds run-body reads", async () => {
    const storage = new ReadCountingStorage()
    const ledger = new StorageLedger(storage)

    const open = await ledger.create(input("ses_root", [order("W1")]))
    runAt(storage, open, 0, "running")

    for (let i = 0; i < PANEL_HISTORY_LIMIT + 5; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
    }
    const total = PANEL_HISTORY_LIMIT + 6

    // Creates before any panel read leave legacy roots without metadata.
    expect(storage.values.has("orca/panel/ses_root")).toBe(false)

    storage.resetRunReads()
    const first = await ledger.listForPanel("ses_root")
    expect(storage.runReads).toBe(total)
    expect(first.map((run) => run.id)).toContain(open.id)
    expect(storage.values.has("orca/panel/ses_root")).toBe(true)
    // The metadata is bounded too: open work plus the settled slice, not history.
    const metadata = storage.values.get("orca/panel/ses_root") as {
      entries: unknown[]
      indexHash: unknown
    }
    expect(metadata.entries).toHaveLength(PANEL_HISTORY_LIMIT + 1)
    expect(typeof metadata.indexHash).toBe("string")

    storage.resetRunReads()
    const second = await ledger.listForPanel("ses_root")
    // One open run plus the newest settled slice; the other settled bodies stay unread.
    expect(storage.runReads).toBe(PANEL_HISTORY_LIMIT + 1)
    expect(storage.runReads).toBeLessThan(total)
    expect(second).toEqual(first)

    // The full history is still readable without deleting anything.
    expect(await ledger.list("ses_root")).toHaveLength(total)
  })

  test("a settled run reopened outside the slice enters metadata without a full rebuild", async () => {
    const storage = new ReadCountingStorage()
    const ledger = new StorageLedger(storage)
    const runs: Run[] = []

    for (let i = 0; i < PANEL_HISTORY_LIMIT + 4; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
      runs.push(run)
    }
    await ledger.listForPanel("ses_root")

    storage.resetRunReads()
    await ledger.setStage(runs[0]!.id, "W1", "running")
    storage.resetRunReads()

    const panel = await ledger.listForPanel("ses_root")
    expect(panel.map((run) => run.id)).toContain(runs[0]!.id)
    expect(storage.runReads).toBe(PANEL_HISTORY_LIMIT + 1)
    expect(storage.runReads).toBeLessThan(runs.length)
  })

  test("a corrupt panel index rebuilds once and subsequent reads stay bounded", async () => {
    const storage = new ReadCountingStorage()
    const ledger = new StorageLedger(storage)

    for (let i = 0; i < PANEL_HISTORY_LIMIT + 4; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
    }
    await ledger.listForPanel("ses_root")
    storage.values.set("orca/panel/ses_root", "{not json")

    storage.resetRunReads()
    await ledger.listForPanel("ses_root")
    expect(storage.runReads).toBe(PANEL_HISTORY_LIMIT + 4)

    storage.resetRunReads()
    await ledger.listForPanel("ses_root")
    expect(storage.runReads).toBe(PANEL_HISTORY_LIMIT)
  })

  test("concurrent panel reads share one rebuild and stay bounded afterwards", async () => {
    const storage = new ReadCountingStorage()
    const ledger = new StorageLedger(storage)

    for (let i = 0; i < PANEL_HISTORY_LIMIT + 4; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
    }

    storage.resetRunReads()
    const [first, second] = await Promise.all([
      ledger.listForPanel("ses_root"),
      ledger.listForPanel("ses_root"),
    ])
    expect(first).toEqual(second)
    // The first read rebuilds from every body; the queued second uses metadata.
    expect(storage.runReads).toBe(PANEL_HISTORY_LIMIT + 4 + PANEL_HISTORY_LIMIT)
  })

  test("reads legacy runs that predate decisions, notified, revision, and updatedAt", async () => {
    const storage = new ScanStorage(2)
    const legacyOrder = {
      id: "W1",
      goal: "legacy work",
      files: ["src/a.ts"],
      acceptance: ["bun test"],
      agent: "orca-general",
      prompt: "Do it",
      createdAt: 1,
    }
    storage.values.set("orca/index/ses_root", ["run_legacy_open", "run_legacy_done"])
    storage.values.set("orca/active/ses_root", "run_legacy_done")
    storage.values.set("orca/run/run_legacy_open", {
      id: "run_legacy_open",
      rootSessionID: "ses_root",
      createdAt: 1,
      orders: [{ ...legacyOrder, stage: "running" }],
    })
    storage.values.set("orca/run/run_legacy_done", {
      id: "run_legacy_done",
      rootSessionID: "ses_root",
      createdAt: 2,
      updatedAt: 5,
      revision: 3,
      orders: [{ ...legacyOrder, stage: "verified" }],
      decisions: [],
      // Additive run-level verdict fields written by a newer build, plus
      // malformed legacy values that must be dropped rather than reported.
      verdict: "not-a-verdict",
      verifiedAt: "yesterday",
    })

    const ledger = new StorageLedger(storage)
    const open = await ledger.get("run_legacy_open")
    expect(open?.decisions).toEqual([])
    expect(open?.notified).toEqual({})
    expect(open?.revision).toBe(0)
    expect(open?.updatedAt).toBe(1)
    expect(open?.orders[0]!.files).toEqual(["src/a.ts"])
    expect("verdict" in (open as object)).toBe(false)
    expect("verifiedAt" in (open as object)).toBe(false)

    // Legacy open work is discoverable by both the bounded panel view and the
    // startup scan, even though the stored run has none of the newer fields.
    expect((await ledger.listForPanel("ses_root")).map((run) => run.id)).toContain(
      "run_legacy_open",
    )
    expect((await ledger.listOpen()).map((run) => run.id)).toContain("run_legacy_open")

    // A no-op mutation on legacy data normalizes it in memory without a write.
    const same = await ledger.setStage("run_legacy_done", "W1", "verified")
    expect(same?.revision).toBe(3)
    expect((await ledger.get("run_legacy_done"))?.revision).toBe(3)
  })

  test("setStage sets startedAt and returnedAt exactly once", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root"))

    const running = await ledger.setStage(run.id, "W1", "running")
    const startedAt = running?.orders[0]!.startedAt
    expect(typeof startedAt).toBe("number")

    const again = await ledger.setStage(run.id, "W1", "running")
    expect(again?.orders[0]!.startedAt).toBe(startedAt as number)

    const returned = await ledger.setStage(run.id, "W1", "returned", { note: "done" })
    expect(returned?.orders[0]!.stage).toBe("returned")
    expect(returned?.orders[0]!.note).toBe("done")
    expect(typeof returned?.orders[0]!.returnedAt).toBe("number")

    const needsInput = await ledger.setStage(run.id, "W1", "needs-input")
    expect(needsInput?.orders[0]!.stage).toBe("needs-input")
    expect(typeof needsInput?.orders[0]!.returnedAt).toBe("number")
  })

  test("setStage completes failed orders and keeps an exact supplied time", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root", [order("W1"), order("W2")]))
    await ledger.setStage(run.id, "W1", "running")
    await ledger.setStage(run.id, "W2", "running")

    const noteAt = 1_700_000_000_000
    const noted = await ledger.setStage(run.id, "W1", "failed", {
      note: "boom",
      returnedAt: noteAt,
    })
    expect(noted?.orders[0]!.stage).toBe("failed")
    expect(noted?.orders[0]!.note).toBe("boom")
    expect(noted?.orders[0]!.returnedAt).toBe(noteAt)

    // A later failure is a new terminal event, so an older completion time is
    // refreshed when the caller does not pass the exact event time.
    const beforeRefresh = Date.now()
    const refreshed = await ledger.setStage(run.id, "W1", "failed")
    expect(refreshed?.orders[0]!.returnedAt).toBeGreaterThanOrEqual(beforeRefresh)
    expect(refreshed?.orders[0]!.returnedAt).toBeGreaterThan(noteAt)

    // An explicit exact event time wins over the stored completion time.
    const exactAt = (refreshed?.orders[0]!.returnedAt as number) + 1000
    const replaced = await ledger.setStage(run.id, "W1", "failed", { returnedAt: exactAt })
    expect(replaced?.orders[0]!.returnedAt).toBe(exactAt)

    // A failure with no note is still a terminal event and needs a watermark.
    const beforeSilent = Date.now()
    const silent = await ledger.setStage(run.id, "W2", "failed")
    expect(silent?.orders[1]!.stage).toBe("failed")
    expect(silent?.orders[1]!.note).toBeUndefined()
    expect(silent?.orders[1]!.returnedAt).toBeGreaterThanOrEqual(beforeSilent)
  })

  test("setStage leaves running, queued and verified without a completion time", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root"))

    for (const stage of ["running", "queued", "verified"] as const) {
      const changed = await ledger.setStage(run.id, "W1", stage)
      expect(changed?.orders[0]!.returnedAt).toBeUndefined()
    }

    const returned = await ledger.setStage(run.id, "W1", "returned")
    const returnedAt = returned?.orders[0]!.returnedAt
    expect(typeof returnedAt).toBe("number")

    // A repeated completion keeps the stored time; only a new terminal event
    // (a failure) or an explicit timestamp replaces it.
    const again = await ledger.setStage(run.id, "W1", "returned")
    expect(again?.orders[0]!.returnedAt).toBe(returnedAt as number)
    const needsInput = await ledger.setStage(run.id, "W1", "needs-input")
    expect(needsInput?.orders[0]!.returnedAt).toBe(returnedAt as number)
  })

  test("setStage clears verify on later work and keeps it on verified", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root"))

    const laterStages: Order["stage"][] = [
      "queued",
      "running",
      "returned",
      "needs-input",
      "verifying",
      "failed",
    ]

    for (const stage of laterStages) {
      const verified = await ledger.setStage(run.id, "W1", "verified", {
        verify: verifiedResult(),
      })
      expect(verified?.orders[0]!.verify?.verdict).toBe("verified")

      const moved = await ledger.setStage(run.id, "W1", stage)
      expect(moved?.orders[0]!.stage).toBe(stage)
      expect(moved?.orders[0]!.verify).toBeUndefined()
    }

    // Staying verified, with or without a fresh result, leaves verify alone.
    const kept = await ledger.setStage(run.id, "W1", "verified", {
      verify: verifiedResult(),
    })
    expect(kept?.orders[0]!.verify?.verdict).toBe("verified")

    const again = await ledger.setStage(run.id, "W1", "verified")
    expect(again?.orders[0]!.verify?.verdict).toBe("verified")
  })

  test("setOrder clears verify on a new child or a non-verified stage", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(
      input("ses_root", [
        order("W1", {
          stage: "verified",
          childSessionID: "ses_child_a",
          verify: verifiedResult(),
        }),
      ]),
    )

    // Rebinding to the same child is not a change.
    const same = await ledger.setOrder(run.id, "W1", { childSessionID: "ses_child_a" })
    expect(same?.orders[0]!.verify?.verdict).toBe("verified")

    const rebound = await ledger.setOrder(run.id, "W1", { childSessionID: "ses_child_b" })
    expect(rebound?.orders[0]!.verify).toBeUndefined()

    await ledger.setStage(run.id, "W1", "verified", { verify: verifiedResult() })
    const left = await ledger.setOrder(run.id, "W1", { stage: "running" })
    expect(left?.orders[0]!.verify).toBeUndefined()

    // An explicit verify in the patch wins over the invalidation guard.
    await ledger.setStage(run.id, "W1", "verified", { verify: verifiedResult() })
    const explicit = await ledger.setOrder(run.id, "W1", {
      childSessionID: "ses_child_c",
      verify: verifiedResult(),
    })
    expect(explicit?.orders[0]!.verify?.verdict).toBe("verified")

    // A patch that merely restates `verified` keeps the result.
    await ledger.setStage(run.id, "W1", "verified", { verify: verifiedResult() })
    const stillVerified = await ledger.setOrder(run.id, "W1", { stage: "verified" })
    expect(stillVerified?.orders[0]!.verify?.verdict).toBe("verified")
  })

  test("a rebind clears usage and cost unless the patch sets them", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(
      input("ses_root", [
        order("W1", {
          childSessionID: "ses_child_a",
          tokens: 150,
          usage: {
            input: 10,
            output: 20,
            reasoning: 30,
            cacheRead: 40,
            cacheWrite: 50,
          },
          cost: 0.25,
        }),
      ]),
    )

    const rebound = await ledger.setOrder(run.id, "W1", { childSessionID: "ses_child_b" })
    expect(rebound?.orders[0]!.tokens).toBeUndefined()
    expect(rebound?.orders[0]!.usage).toBeUndefined()
    expect(rebound?.orders[0]!.cost).toBeUndefined()

    await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child_c",
      usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
      cost: 0,
    })
    const staged = await ledger.get(run.id)
    expect(staged?.orders[0]!.childSessionID).toBe("ses_child_c")
    expect(staged?.orders[0]!.usage).toEqual({
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    })
    expect(staged?.orders[0]!.cost).toBe(0)
  })

  test("drops malformed persisted usage and cost but keeps the rest of the order", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(
      input("ses_root", [
        order("W1", {
          childSessionID: "ses_child",
          tokens: 150,
          usage: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
          cost: 0.25,
        }),
      ]),
    )

    const valid = await ledger.get(run.id)
    expect(valid?.orders[0]!.usage).toEqual({
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    })
    expect(valid?.orders[0]!.cost).toBe(0.25)

    const raw = storage.values.get(`orca/run/${run.id}`) as Run
    raw.orders[0]!.usage = {
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: Number.NaN,
      cacheWrite: 5,
    }
    raw.orders[0]!.cost = -1
    await storage.set(`orca/run/${run.id}`, raw)

    const loaded = await ledger.get(run.id)
    expect(loaded?.orders[0]!.usage).toBeUndefined()
    expect(loaded?.orders[0]!.cost).toBeUndefined()
    // The rest of the record, including its total, stays valid.
    expect(loaded?.orders[0]!.tokens).toBe(150)
    expect(loaded?.orders[0]!.childSessionID).toBe("ses_child")
  })

  test("adds and answers decisions", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root"))

    const withDecision = await ledger.addDecision(run.id, {
      question: "Ship it?",
      options: ["yes", "no"],
      recommendation: "yes",
    })

    expect(withDecision?.decisions).toHaveLength(1)
    const decision = withDecision!.decisions[0]!
    expect(decision.id).toMatch(/^d_[0-9a-z]+$/)
    expect(decision.status).toBe("open")
    expect(decision.at).toBeNumber()
    expect(decision.question).toBe("Ship it?")

    const answered = await ledger.answerDecision(run.id, decision.id, "yes")
    expect(answered?.decisions[0]!.status).toBe("answered")
    expect(answered?.decisions[0]!.answer).toBe("yes")
  })

  test("markNotified is true only the first time", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(input("ses_root"))

    expect(await ledger.markNotified(run.id, "needs-input:W1")).toBe(true)
    expect(await ledger.markNotified(run.id, "needs-input:W1")).toBe(false)

    const fetched = await ledger.get(run.id)
    expect(fetched?.notified["needs-input:W1"]).toBe(true)
  })

  test("returns undefined for corrupt or missing storage", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    expect(await ledger.get("run_missing")).toBeUndefined()

    storage.values.set("orca/run/run_broken", "{not json")
    expect(await ledger.get("run_broken")).toBeUndefined()

    storage.values.set("orca/active/ses_root", "run_broken")
    expect(await ledger.active("ses_root")).toBeUndefined()

    storage.values.set("orca/index/ses_root", "nope")
    expect(await ledger.list("ses_root")).toEqual([])
  })

  test("a throwing onChange never breaks a write", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage, () => {
      throw new Error("boom")
    })

    const original = console.error
    console.error = () => {}
    try {
      const run = await ledger.create(input("ses_root"))
      expect(await ledger.get(run.id)).toBeDefined()

      const updated = await ledger.update(run.id, (draft) => {
        draft.orders[0]!.goal = "Still written"
      })
      expect(updated?.revision).toBe(1)
      expect((await ledger.get(run.id))?.orders[0]!.goal).toBe("Still written")
    } finally {
      console.error = original
    }
  })

  test("prune keeps the active run and the ten most recently updated runs", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const runs: Run[] = []
    for (let i = 0; i < 14; i += 1) {
      const run = await ledger.create(input("ses_root", [order(`W${i + 1}`)]))
      runAt(storage, run, i * 1_000, "verified")
      runs.push(run)
    }

    storage.values.set("orca/active/ses_root", runs[0]!.id)
    await ledger.prune("ses_root")

    const activeRun = runs[0]!
    const listed = await ledger.list("ses_root")
    const ids = listed.map((run) => run.id)

    expect(ids).toContain(activeRun.id)
    expect(ids).toHaveLength(11)
    expect(ids).not.toContain(runs[1]!.id)
    expect(ids).not.toContain(runs[2]!.id)
    expect(ids).not.toContain(runs[3]!.id)
    expect(await ledger.get(runs[1]!.id)).toBeUndefined()

    const index = storage.values.get("orca/index/ses_root") as string[]
    expect(index).toHaveLength(11)
    expect(new Set(index).size).toBe(11)
  })

  test("prune never removes a run with open work", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const open = await ledger.create(input("ses_root", [order("W1")]))
    runAt(storage, open, 0, "running")

    for (let i = 0; i < 14; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 10_000, "verified")
    }

    await ledger.prune("ses_root")

    expect(await ledger.get(open.id)).toBeDefined()
    expect((await ledger.list("ses_root")).map((run) => run.id)).toContain(open.id)
  })

  test("concurrent creates for one root keep both runs in the index", async () => {
    const storage = new SlowStorage(4)
    const ledger = new StorageLedger(storage)

    const [first, second] = await Promise.all([
      ledger.create(input("ses_root", [order("W1")])),
      ledger.create(input("ses_root", [order("W1")])),
    ])

    const listed = await ledger.list("ses_root")
    expect(listed).toHaveLength(2)
    expect(listed.map((run) => run.id).sort()).toEqual([first.id, second.id].sort())

    const index = storage.values.get("orca/index/ses_root") as string[]
    expect([...new Set(index)].sort()).toEqual([first.id, second.id].sort())

    // The later create (second in call order) is the newest and wins active.
    expect(second.createdAt).toBeGreaterThanOrEqual(first.createdAt)
    expect((await ledger.active("ses_root"))?.id).toBe(second.id)
  })

  test("create racing prune does not lose the new run", async () => {
    const storage = new SlowStorage(1, 3)
    const ledger = new StorageLedger(storage)

    for (let i = 0; i < 14; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, i * 1_000, "verified")
    }

    const [created] = await Promise.all([
      ledger.create(input("ses_root", [order("Wnew")])),
      ledger.prune("ses_root"),
    ])

    expect(await ledger.get(created.id)).toBeDefined()
    expect((await ledger.list("ses_root")).map((run) => run.id)).toContain(created.id)
    expect((await ledger.active("ses_root"))?.id).toBe(created.id)

    const index = storage.values.get("orca/index/ses_root") as string[]
    expect(index).toContain(created.id)
  })

  test("findByChild resolves across runs and misses unknown children", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const first = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.setStage(first.id, "W1", "running", {
      childSessionID: "ses_child_a",
    })

    const second = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.setStage(second.id, "W1", "running", {
      childSessionID: "ses_child_b",
    })

    // The second run is active, but the first run's child still resolves.
    expect((await ledger.active("ses_root"))?.id).toBe(second.id)

    const a = await ledger.findByChild("ses_child_a")
    expect(a?.run.id).toBe(first.id)
    expect(a?.order.id).toBe("W1")

    const b = await ledger.findByChild("ses_child_b")
    expect(b?.run.id).toBe(second.id)
    expect(b?.order.id).toBe("W1")

    expect(await ledger.findByChild("ses_unknown")).toBeUndefined()
    expect(storage.values.get("orca/child/ses_child_a")).toEqual({
      runID: first.id,
      orderID: "W1",
    })
  })

  test("setStage and setOrder keep the child index pointing at the live child", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root", [order("W1")]))

    await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child_one",
    })
    expect(storage.values.get("orca/child/ses_child_one")).toEqual({
      runID: run.id,
      orderID: "W1",
    })

    await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child_two",
    })
    expect(storage.values.has("orca/child/ses_child_one")).toBe(false)
    expect(storage.values.get("orca/child/ses_child_two")).toEqual({
      runID: run.id,
      orderID: "W1",
    })

    await ledger.setOrder(run.id, "W1", { childSessionID: "ses_child_three" })
    expect(storage.values.has("orca/child/ses_child_two")).toBe(false)
    expect((await ledger.findByChild("ses_child_three"))?.order.id).toBe("W1")

    await ledger.setOrder(run.id, "W1", { childSessionID: undefined })
    expect(storage.values.has("orca/child/ses_child_three")).toBe(false)
    expect(await ledger.findByChild("ses_child_three")).toBeUndefined()
  })

  test("prune removes child index keys for dropped runs", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const old = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.setStage(old.id, "W1", "running", {
      childSessionID: "ses_child_old",
    })
    runAt(storage, (await ledger.get(old.id))!, 0, "verified")

    for (let i = 0; i < 14; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
    }

    expect(storage.values.has("orca/child/ses_child_old")).toBe(true)
    await ledger.prune("ses_root")

    expect(await ledger.get(old.id)).toBeUndefined()
    expect(storage.values.has("orca/child/ses_child_old")).toBe(false)
  })

  test("an open decision protects a run from prune", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)

    const decided = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.addDecision(decided.id, { question: "Proceed?", options: ["yes", "no"] })
    // Every order is finished; only the open decision keeps the run alive.
    runAt(storage, (await ledger.get(decided.id))!, 0, "verified")

    for (let i = 0; i < 14; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 10_000, "verified")
    }

    await ledger.prune("ses_root")

    const kept = await ledger.get(decided.id)
    expect(kept).toBeDefined()
    expect(kept?.decisions[0]?.status).toBe("open")
    expect((await ledger.list("ses_root")).map((run) => run.id)).toContain(decided.id)
  })

  test("listOpen pages through scan and returns only open runs, newest first", async () => {
    const storage = new ScanStorage(2)
    const ledger = new StorageLedger(storage)

    const running = await ledger.create(input("ses_root", [order("W1")]))
    runAt(storage, running, 100, "running")

    const decided = await ledger.create(input("ses_root", [order("W1")]))
    await ledger.addDecision(decided.id, { question: "Ship?", options: ["yes", "no"] })
    runAt(storage, (await ledger.get(decided.id))!, 900, "verified")

    for (let i = 0; i < 3; i += 1) {
      const run = await ledger.create(input("ses_root", [order("W1")]))
      runAt(storage, run, (i + 1) * 1_000, "verified")
    }

    const open = await ledger.listOpen()
    expect(open.map((run) => run.id)).toEqual([decided.id, running.id])
    // Five run keys at two per page means more than one scan call.
    expect(storage.scans).toBeGreaterThan(1)
  })

  test("listOpen is empty when storage cannot scan", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    await ledger.create(input("ses_root", [order("W1")]))

    expect(await ledger.listOpen()).toEqual([])
  })
})

describe("StorageLedger report-only evidence", () => {
  test("keeps a reviewed run verdict and reviewed order evidence", async () => {
    const ledger = new StorageLedger(new MemoryStorage())
    const run = await ledger.create(
      input("ses_root", [
        order("R1", {
          files: [],
          agent: "orca-reviewer",
          stage: "returned",
          reportOnly: true,
          note: "reviewed\nstatus: done",
        }),
      ]),
    )

    await ledger.update(run.id, (next) => {
      const order = next.orders[0]!
      order.stage = "returned"
      order.verify = {
        verdict: "reviewed",
        reasons: [],
        checks: [],
        attributed: [],
        unattributed: [],
        at: 1,
      }
      next.verdict = "reviewed"
      next.verifiedAt = 1
    })

    const fetched = await ledger.get(run.id)
    expect(fetched?.verdict).toBe("reviewed")
    expect(fetched?.orders[0]!.stage).toBe("returned")
    expect(fetched?.orders[0]!.verify?.verdict).toBe("reviewed")
  })

  test("drops a malformed run verdict but keeps reviewed", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    storage.values.set(`orca/run/${run.id}`, { ...run, verdict: "not-a-verdict" })
    expect((await ledger.get(run.id))?.verdict).toBeUndefined()

    storage.values.set(`orca/run/${run.id}`, { ...run, verdict: "reviewed" })
    expect((await ledger.get(run.id))?.verdict).toBe("reviewed")
  })
})

describe("StorageLedger fault injection", () => {
  test("a failed create leaves no visible or orphaned run and can be retried", async () => {
    const failures: { operation: StorageOperation; prefix: string }[] = [
      { operation: "set", prefix: "orca/index/" },
      { operation: "set", prefix: "orca/active/" },
      { operation: "set", prefix: "orca/run/" },
    ]

    for (const failure of failures) {
      const storage = new FaultStorage()
      const ledger = new StorageLedger(storage)
      storage.fail(failure.operation, failure.prefix)

      await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")

      // A rejected create must not leave a run that only a scan (or nothing)
      // can find: it is either fully gone or listed/active.
      expect(runKeys(storage)).toEqual([])
      expect(await ledger.get("run_unknown")).toBeUndefined()
      expect(await ledger.list("ses_root")).toEqual([])
      expect(await ledger.active("ses_root")).toBeUndefined()
      expect(await ledger.listOpen()).toEqual([])
      expect(storage.values.has("orca/active/ses_root")).toBe(false)

      storage.clearFault()
      const retried = await ledger.create(input("ses_root"))
      expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
      expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual([retried.id])
      expect((await ledger.listOpen()).map((run) => run.id)).toEqual([retried.id])
    }
  })

  test("a create whose run write lands and then throws is rolled back", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    // The run exists in storage even though `set` rejected: compensation has
    // to remove it rather than assume the failed write never landed.
    storage.fail("set", "orca/run/", { afterWrite: true })

    await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")

    expect(runKeys(storage)).toEqual([])
    expect(await ledger.list("ses_root")).toEqual([])
    expect(await ledger.active("ses_root")).toBeUndefined()
    expect(await ledger.listOpen()).toEqual([])

    storage.clearFault()
    const retried = await ledger.create(input("ses_root"))
    expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
  })

  test("a create that fails before landing and cannot remove its key restores the previous active run", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const previous = await ledger.create(input("ses_root"))
    expect((await ledger.active("ses_root"))?.id).toBe(previous.id)

    // The run write fails before it lands and compensation cannot remove the
    // key either. Without a readback, the old code published a phantom run as
    // both active and indexed and lost the previous pointer.
    storage.fail("set", "orca/run/")
    storage.fail("remove", "orca/run/")

    await withoutWarnings(async () => {
      await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")
    })

    expect(runKeys(storage)).toEqual([`orca/run/${previous.id}`])
    expect((await ledger.active("ses_root"))?.id).toBe(previous.id)
    expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual([previous.id])
    expect((await ledger.listOpen()).map((run) => run.id)).toEqual([previous.id])
    expect(storage.values.get("orca/index/ses_root")).toEqual([previous.id])

    storage.clearFault()
    const retried = await ledger.create(input("ses_root"))
    expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
    expect((await ledger.list("ses_root")).map((run) => run.id).sort()).toEqual(
      [previous.id, retried.id].sort(),
    )
  })

  test("a create that fails before landing with no previous active leaves no phantom pointer", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)

    storage.fail("set", "orca/run/")
    storage.fail("remove", "orca/run/")

    await withoutWarnings(async () => {
      await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")
    })

    expect(runKeys(storage)).toEqual([])
    expect(storage.values.has("orca/active/ses_root")).toBe(false)
    expect(await ledger.active("ses_root")).toBeUndefined()
    expect(await ledger.list("ses_root")).toEqual([])
    expect(await ledger.listOpen()).toEqual([])
    expect(storage.values.get("orca/index/ses_root")).toEqual([])

    storage.clearFault()
    const retried = await ledger.create(input("ses_root"))
    expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
    expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual([retried.id])
  })

  test("a landed run that cannot be removed stays listed without stealing active", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const previous = await ledger.create(input("ses_root"))

    // The run write lands and then rejects, and the compensating remove fails.
    // Its existence can be read back, so it may stay listed for reconciliation,
    // but the create failed and must not take over `active`.
    storage.fail("set", "orca/run/", { afterWrite: true })
    storage.fail("remove", "orca/run/")

    await withoutWarnings(async () => {
      await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")
    })

    const ids = runKeys(storage).map((key) => key.slice("orca/run/".length))
    expect(ids).toHaveLength(2)
    const landed = ids.find((id) => id !== previous.id)
    expect(landed).toBeDefined()

    expect((await ledger.active("ses_root"))?.id).toBe(previous.id)
    const listed = (await ledger.list("ses_root")).map((run) => run.id).sort()
    expect(listed).toEqual([previous.id, landed!].sort())
    expect((await ledger.listOpen()).map((run) => run.id).sort()).toEqual(listed)
    const index = storage.values.get("orca/index/ses_root") as string[]
    expect([...index].sort()).toEqual(listed)

    storage.clearFault()
    const retried = await ledger.create(input("ses_root"))
    expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
  })

  test("a run whose existence cannot be read back is never published", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const previous = await ledger.create(input("ses_root"))

    // Failed write, failed removal, and the readback that would tell us whether
    // the run exists also fails. Existence stays unproven, so nothing new may be
    // indexed or made active; the previous run must remain reachable.
    storage.fail("set", "orca/run/")
    storage.fail("remove", "orca/run/")
    storage.fail("get", "orca/run/")

    await withoutWarnings(async () => {
      await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")
    })

    expect(runKeys(storage)).toEqual([`orca/run/${previous.id}`])
    expect((await ledger.active("ses_root"))?.id).toBe(previous.id)
    expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual([previous.id])
    expect(storage.values.get("orca/index/ses_root")).toEqual([previous.id])
  })

  test("a pre-bound child write failure during create leaves no run or child pointer", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    storage.fail("set", "orca/child/", { afterWrite: true })

    await expect(
      ledger.create(input("ses_root", [order("W1", { childSessionID: "ses_child" })])),
    ).rejects.toThrow("storage down")

    expect(runKeys(storage)).toEqual([])
    expect(storage.values.has("orca/child/ses_child")).toBe(false)
    expect(await ledger.list("ses_root")).toEqual([])
    expect(await ledger.active("ses_root")).toBeUndefined()
    expect(await ledger.listOpen()).toEqual([])

    storage.clearFault()
    const retried = await ledger.create(
      input("ses_root", [order("W1", { childSessionID: "ses_child" })]),
    )
    expect((await ledger.findByChild("ses_child"))?.run.id).toBe(retried.id)
    expect((await ledger.active("ses_root"))?.id).toBe(retried.id)
  })

  test("a storage read failure during create writes nothing", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    storage.fail("get", "orca/index/")

    await expect(ledger.create(input("ses_root"))).rejects.toThrow("storage down")

    expect(runKeys(storage)).toEqual([])
    expect(await ledger.list("ses_root")).toEqual([])
    expect(await ledger.active("ses_root")).toBeUndefined()

    storage.clearFault()
    const retried = await ledger.create(input("ses_root"))
    expect((await ledger.list("ses_root")).map((run) => run.id)).toEqual([retried.id])
  })

  test("a failed child-index write leaves the run unbound, not half-bound", async () => {
    for (const afterWrite of [false, true]) {
      const storage = new FaultStorage()
      const ledger = new StorageLedger(storage)
      const run = await ledger.create(input("ses_root"))
      storage.fail("set", "orca/child/", { afterWrite })

      await expect(
        ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child" }),
      ).rejects.toThrow("storage down")

      const stored = await ledger.get(run.id)
      expect(stored?.orders[0]!.stage).toBe("queued")
      expect(stored?.orders[0]!.childSessionID).toBeUndefined()
      expect(stored?.revision).toBe(0)
      expect(await ledger.findByChild("ses_child")).toBeUndefined()
      expect(storage.values.has("orca/child/ses_child")).toBe(false)

      storage.clearFault()
      const retried = await ledger.setStage(run.id, "W1", "running", {
        childSessionID: "ses_child",
      })
      expect(retried?.orders[0]!.stage).toBe("running")
      expect((await ledger.findByChild("ses_child"))?.order.stage).toBe("running")
    }
  })

  test("an ambiguous run write during an update restores the run and the child index", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    // The update's run write persists and then rejects. Without a compensating
    // restore the run would name a child that the child index cannot resolve.
    storage.fail("set", "orca/run/", { afterWrite: true })

    await expect(
      ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child" }),
    ).rejects.toThrow("storage down")

    const stored = await ledger.get(run.id)
    expect(stored?.orders[0]!.stage).toBe("queued")
    expect(stored?.orders[0]!.childSessionID).toBeUndefined()
    expect(stored?.revision).toBe(0)
    expect(await ledger.findByChild("ses_child")).toBeUndefined()
    expect(storage.values.has("orca/child/ses_child")).toBe(false)

    storage.clearFault()
    await ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child" })
    expect((await ledger.findByChild("ses_child"))?.order.childSessionID).toBe("ses_child")
  })

  test("a failed stale-child removal does not turn a rebind into a failure", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    await ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child_a" })
    storage.fail("remove", "orca/child/ses_child_a")

    const rebound = await withoutWarnings(() =>
      ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child_b" }),
    )

    expect(rebound?.orders[0]!.stage).toBe("running")
    expect(rebound?.orders[0]!.childSessionID).toBe("ses_child_b")
    expect((await ledger.findByChild("ses_child_b"))?.order.childSessionID).toBe("ses_child_b")

    // The stale entry is retained, but the run no longer owns that child, so
    // it must not resolve to the rebound order.
    expect(storage.values.has("orca/child/ses_child_a")).toBe(true)
    expect(await ledger.findByChild("ses_child_a")).toBeUndefined()
  })

  test("a failed child removal cannot resurrect a cleared binding", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    await ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child_a" })
    storage.fail("remove", "orca/child/ses_child_a")

    const cleared = await withoutWarnings(() =>
      ledger.setOrder(run.id, "W1", { childSessionID: undefined }),
    )

    expect(cleared?.orders[0]!.childSessionID).toBeUndefined()
    expect(storage.values.has("orca/child/ses_child_a")).toBe(true)
    expect(await ledger.findByChild("ses_child_a")).toBeUndefined()
  })

  test("a get failure during update changes nothing", async () => {
    const storage = new FaultStorage()
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    storage.fail("get", "orca/run/")

    await expect(
      ledger.setStage(run.id, "W1", "returned", { note: "lost" }),
    ).rejects.toThrow("storage down")

    storage.clearFault()
    const stored = await ledger.get(run.id)
    expect(stored?.revision).toBe(0)
    expect(stored?.orders[0]!.stage).toBe("queued")
    expect(stored?.orders[0]!.note).toBeUndefined()
  })

  test("a report and a rebind racing on one run stay serialized", async () => {
    const storage = new SlowStorage(1)
    const ledger = new StorageLedger(storage)
    const run = await ledger.create(input("ses_root"))
    await ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child_a" })

    const [reported, rebound] = await Promise.all([
      ledger.setStage(run.id, "W1", "returned", { note: "report from A" }),
      ledger.setStage(run.id, "W1", "running", { childSessionID: "ses_child_b" }),
    ])

    // Both updates applied in call order; neither was lost.
    expect(reported?.revision).toBe(2)
    expect(rebound?.revision).toBe(3)

    const stored = await ledger.get(run.id)
    expect(stored?.revision).toBe(3)
    expect(stored?.orders[0]!.stage).toBe("running")
    expect(stored?.orders[0]!.childSessionID).toBe("ses_child_b")
    expect(stored?.orders[0]!.note).toBe("report from A")

    expect(await ledger.findByChild("ses_child_a")).toBeUndefined()
    expect((await ledger.findByChild("ses_child_b"))?.order.childSessionID).toBe("ses_child_b")
  })

  test("a fresh ledger reads runs, active state, and child pointers from storage", async () => {
    const storage = new ScanStorage(2)
    const writer = new StorageLedger(storage)
    const run = await writer.create(input("ses_root"))
    await writer.setStage(run.id, "W1", "running", { childSessionID: "ses_child" })

    const reader = new StorageLedger(storage)
    expect((await reader.get(run.id))?.orders[0]!.childSessionID).toBe("ses_child")
    expect((await reader.active("ses_root"))?.id).toBe(run.id)
    expect((await reader.list("ses_root")).map((candidate) => candidate.id)).toEqual([run.id])
    expect((await reader.listOpen()).map((candidate) => candidate.id)).toEqual([run.id])
    expect((await reader.findByChild("ses_child"))?.run.id).toBe(run.id)

    // The fresh instance can mutate storage the first instance then reads.
    await reader.setStage(run.id, "W1", "returned", { note: "from reader" })
    const fetched = await writer.get(run.id)
    expect(fetched?.orders[0]!.stage).toBe("returned")
    expect(fetched?.orders[0]!.note).toBe("from reader")
    expect((await writer.findByChild("ses_child"))?.order.stage).toBe("returned")
  })
})

/**
 * Process death, not a rejected write. Each prefix stops after the Nth applied
 * write and never runs compensation, then a fresh ledger reads the frozen
 * state. A create with one pre-bound child writes: child ref, run, index,
 * active — so prefix 2 is the "run exists but is not yet public" window that
 * `listOpen` must recover.
 */
describe("StorageLedger crash prefixes", () => {
  const CREATE_WRITES_WITH_PREBOUND = 4

  function prebound() {
    return input("ses_root", [order("W1", { childSessionID: "ses_child" })])
  }

  async function crashCreate(
    storage: CrashStorage,
    crashAt: number,
  ): Promise<Run | undefined> {
    storage.arm(crashAt)
    const writer = new StorageLedger(storage)
    const result: { run?: Run } = {}
    await withoutWarnings(async () => {
      try {
        result.run = await writer.create(prebound())
      } catch (error) {
        expect(error).toBeInstanceOf(CrashError)
      }
    })
    expect(storage.writesApplied).toBe(crashAt)
    return result.run
  }

  test("every create crash prefix keeps the previous active and leaves the run recoverable", async () => {
    for (let crashAt = 0; crashAt <= CREATE_WRITES_WITH_PREBOUND; crashAt += 1) {
      const { storage, previous } = await seededStorage(true)
      expect(previous).toBeDefined()
      const created = await crashCreate(storage, crashAt)

      storage.reopenForReads()
      const reader = new StorageLedger(storage)
      const active = await reader.active("ses_root")
      const listed = await reader.list("ses_root")
      const open = await reader.listOpen()

      // The run that was active before the crashed create never disappears.
      expect(await reader.get(previous!.id)).toBeDefined()
      expect(listed.map((run) => run.id)).toContain(previous!.id)
      expect(open.map((run) => run.id)).toContain(previous!.id)

      if (created === undefined) {
        // `active` still names the previous run, never a run that is missing
        // or only half published.
        expect(active?.id).toBe(previous!.id)
        expect(storage.values.get("orca/active/ses_root")).toBe(previous!.id)

        if (crashAt <= 1) {
          // Only the child ref (or nothing) landed; no run exists for it.
          expect(runIDs(storage)).toEqual([previous!.id])
          expect(await reader.findByChild("ses_child")).toBeUndefined()
        } else {
          // The run landed before the index/active writes. It is not active,
          // and the index only sees it once the index write itself landed.
          const landed = runIDs(storage).filter((id) => id !== previous!.id)
          expect(landed).toHaveLength(1)
          expect(await reader.get(landed[0]!)).toBeDefined()
          expect(open.map((run) => run.id)).toContain(landed[0]!)
          if (crashAt === 2) {
            expect(listed.map((run) => run.id)).not.toContain(landed[0]!)
          } else {
            expect(listed.map((run) => run.id)).toContain(landed[0]!)
          }
          expect((await reader.findByChild("ses_child"))?.run.id).toBe(landed[0]!)
        }
      } else {
        // The whole sequence landed; the new run is active and listed.
        expect(crashAt).toBe(CREATE_WRITES_WITH_PREBOUND)
        expect(active?.id).toBe(created.id)
        expect(await reader.get(created.id)).toBeDefined()
        expect(listed.map((run) => run.id)).toContain(created.id)
        expect(open.map((run) => run.id)).toContain(created.id)
        expect((await reader.findByChild("ses_child"))?.run.id).toBe(created.id)
      }

      // No index entry may name a run that does not exist.
      const index = (storage.values.get("orca/index/ses_root") as string[] | undefined) ?? []
      for (const id of index) expect(await reader.get(id)).toBeDefined()

      // Every run key on disk is reachable: active, listed, or listOpen.
      const discoverable = new Set([
        ...(active ? [active.id] : []),
        ...listed.map((run) => run.id),
        ...open.map((run) => run.id),
      ])
      for (const id of runIDs(storage)) expect(discoverable.has(id)).toBe(true)
    }
  })

  test("every create crash prefix without a prior active never invents a pointer", async () => {
    for (let crashAt = 0; crashAt <= CREATE_WRITES_WITH_PREBOUND; crashAt += 1) {
      const { storage } = await seededStorage(false)
      const created = await crashCreate(storage, crashAt)

      storage.reopenForReads()
      const reader = new StorageLedger(storage)
      const active = await reader.active("ses_root")
      const listed = await reader.list("ses_root")
      const open = await reader.listOpen()
      const rawActive = storage.values.get("orca/active/ses_root")

      if (created) {
        expect(rawActive).toBe(created.id)
        expect(active?.id).toBe(created.id)
        expect(listed.map((run) => run.id)).toContain(created.id)
        expect(open.map((run) => run.id)).toContain(created.id)
      } else {
        // There was no previous pointer, so a crash must leave none rather
        // than publish a run whose publication is not durable yet.
        expect(rawActive).toBeUndefined()
        expect(active).toBeUndefined()
        for (const id of runIDs(storage)) {
          expect(await reader.get(id)).toBeDefined()
          expect(open.map((run) => run.id)).toContain(id)
        }
      }

      const index = (storage.values.get("orca/index/ses_root") as string[] | undefined) ?? []
      for (const id of index) expect(await reader.get(id)).toBeDefined()
    }
  })

  test("every update crash prefix leaves the child binding inert or resolvable", async () => {
    for (let crashAt = 0; crashAt <= 2; crashAt += 1) {
      const { storage, previous: run } = await seededStorage(true)
      expect(run).toBeDefined()

      storage.arm(crashAt)
      const writer = new StorageLedger(storage)
      const result: { run?: Run } = {}
      await withoutWarnings(async () => {
        try {
          result.run = await writer.setStage(run!.id, "W1", "running", {
            childSessionID: "ses_child",
          })
        } catch (error) {
          expect(error).toBeInstanceOf(CrashError)
        }
      })
      expect(storage.writesApplied).toBe(crashAt)

      storage.reopenForReads()
      const reader = new StorageLedger(storage)
      const stored = await reader.get(run!.id)
      expect(stored).toBeDefined()

      // Updates never touch the root-level active pointer or index.
      expect((await reader.active("ses_root"))?.id).toBe(run!.id)
      expect((await reader.list("ses_root")).map((candidate) => candidate.id)).toEqual([run!.id])
      expect((await reader.listOpen()).map((candidate) => candidate.id)).toEqual([run!.id])

      if (result.run) {
        expect(stored?.orders[0]!.stage).toBe("running")
        expect(stored?.orders[0]!.childSessionID).toBe("ses_child")
        expect((await reader.findByChild("ses_child"))?.order.id).toBe("W1")
      } else if (crashAt === 1) {
        // The child ref landed before the run that owns it: inert, because
        // the run is authoritative and does not name that child yet.
        expect(storage.values.has("orca/child/ses_child")).toBe(true)
        expect(stored?.orders[0]!.childSessionID).toBeUndefined()
        expect(await reader.findByChild("ses_child")).toBeUndefined()
      } else {
        expect(storage.values.has("orca/child/ses_child")).toBe(false)
        expect(await reader.findByChild("ses_child")).toBeUndefined()
      }
    }
  })
})

/** A minimal settled run for status-page tests; bodies are seeded directly. */
function statusRun(
  rootSessionID: string,
  id: string,
  updatedAt: number,
  stage: Order["stage"] = "verified",
): Run {
  return {
    id,
    rootSessionID,
    createdAt: 1,
    updatedAt,
    revision: 0,
    orders: [
      order("W1", {
        stage,
        ...(stage === "verified" ? { verify: verifiedResult() } : {}),
      }),
    ],
    decisions: [],
    notified: {},
  }
}

/** Seed a status root without going through ledger writes. */
function seedStatusRoot(
  storage: MemoryStorage,
  rootSessionID: string,
  runs: readonly Run[],
  options: {
    index?: readonly string[]
    activeID?: string
    open?: readonly string[]
  } = {},
): void {
  const ids = options.index === undefined ? runs.map((run) => run.id) : [...options.index]
  storage.values.set(`orca/index/${rootSessionID}`, ids)
  for (const run of runs) storage.values.set(`orca/run/${run.id}`, run)
  if (options.activeID !== undefined) {
    storage.values.set(`orca/active/${rootSessionID}`, options.activeID)
  }
  if (options.open !== undefined) {
    storage.values.set(`orca/panel/${rootSessionID}`, {
      version: 1,
      indexHash: "seeded",
      entries: options.open.map((id) => ({ id, updatedAt: 1, open: true })),
    })
  }
}

describe("StorageLedger status pages", () => {
  test("keeps the default clamp at 20 and hard-caps opt-in reads", async () => {
    const storage = new CountingStorage()
    const ledger = new StorageLedger(storage)
    const runs = Array.from({ length: 70 }, (_, index) =>
      statusRun("ses_root", `run_${String(index).padStart(2, "0")}`, 100 - index),
    )
    seedStatusRoot(storage, "ses_root", runs, { activeID: "run_00" })
    const writesBefore = storage.writes

    const defaults = await ledger.listForStatus("ses_root")
    expect(defaults.runs).toHaveLength(STATUS_RUN_LIMIT)
    expect(defaults.indexedRuns).toBe(70)
    expect(defaults.truncated).toBe(true)

    // Supplying an explicit limit without the opt-in still clamps.
    const explicit = await ledger.listForStatus("ses_root", 35)
    expect(explicit.runs).toHaveLength(STATUS_RUN_LIMIT)
    expect(explicit.truncated).toBe(true)

    const raised = await ledger.listForStatus("ses_root", 35, { maxLimit: 55 })
    expect(raised.runs).toHaveLength(35)
    expect(raised.truncated).toBe(true)

    const hard = await ledger.listForStatus("ses_root", 100, { maxLimit: 100 })
    expect(hard.runs).toHaveLength(STATUS_RUN_HARD_CAP)
    expect(hard.truncated).toBe(true)

    const belowCap = await ledger.listForStatus("ses_root", 100, { maxLimit: 40 })
    expect(belowCap.runs).toHaveLength(40)

    // A malformed opt-in falls back to the safe default rather than going wide.
    const invalid = await ledger.listForStatus("ses_root", 100, {
      maxLimit: Number.NaN,
    })
    expect(invalid.runs).toHaveLength(STATUS_RUN_LIMIT)

    expect(storage.writes).toBe(writesBefore)
  })

  test("pages the stable candidate order without gaps or duplicates", async () => {
    const storage = new ReadCountingStorage()
    const ledger = new StorageLedger(storage)
    const runs = Array.from({ length: 25 }, (_, index) =>
      statusRun("ses_root", `run_${String(index).padStart(2, "0")}`, 100 - index),
    )
    seedStatusRoot(storage, "ses_root", runs, {
      activeID: "run_10",
      open: ["run_05", "run_06"],
    })
    const expected = [
      "run_10",
      "run_05",
      "run_06",
      ...runs
        .map((run) => run.id)
        .filter((id) => id !== "run_10" && id !== "run_05" && id !== "run_06"),
    ]

    storage.resetRunReads()
    const first = await ledger.listForStatus("ses_root", 20, {
      maxLimit: STATUS_RUN_HARD_CAP,
    })
    expect(storage.runReads).toBe(20)
    expect(first.indexedRuns).toBe(25)
    expect(first.activeID).toBe("run_10")
    expect(first.truncated).toBe(true)
    expect(first.runs.map((run) => run.id)).toEqual(expected.slice(0, 20))

    storage.resetRunReads()
    const second = await ledger.listForStatus("ses_root", 20, {
      offset: 20,
      maxLimit: STATUS_RUN_HARD_CAP,
    })
    expect(storage.runReads).toBe(5)
    expect(second.indexedRuns).toBe(25)
    expect(second.activeID).toBe("run_10")
    expect(second.truncated).toBe(false)
    expect(second.runs.map((run) => run.id)).toEqual(expected.slice(20))

    const paged = [...first.runs, ...second.runs].map((run) => run.id)
    expect(paged).toEqual(expected)
    expect(new Set(paged).size).toBe(25)
  })

  test("counts missing and foreign candidates as unreadable on the page", async () => {
    const storage = new MemoryStorage()
    const ledger = new StorageLedger(storage)
    const firstRun = statusRun("ses_root", "run_a", 1)
    const secondRun = statusRun("ses_root", "run_b", 2)
    const foreignRun = statusRun("ses_other", "run_foreign", 3)
    seedStatusRoot(storage, "ses_root", [firstRun, secondRun], {
      index: ["run_missing_a", "run_a", "run_foreign", "run_b", "run_missing_z"],
      activeID: "run_active_missing",
      open: ["run_b"],
    })
    storage.values.set("orca/run/run_foreign", foreignRun)

    const first = await ledger.listForStatus("ses_root", 3, {
      maxLimit: STATUS_RUN_HARD_CAP,
    })
    expect(first.runs.map((run) => run.id)).toEqual(["run_b"])
    expect(first.unreadable).toBe(2)
    expect(first.indexedRuns).toBe(5)
    expect(first.truncated).toBe(true)

    const second = await ledger.listForStatus("ses_root", 3, {
      offset: 3,
      maxLimit: STATUS_RUN_HARD_CAP,
    })
    expect(second.runs.map((run) => run.id)).toEqual(["run_a"])
    expect(second.unreadable).toBe(2)
    expect(second.indexedRuns).toBe(5)
    expect(second.truncated).toBe(false)

    const paged = [...first.runs, ...second.runs].map((run) => run.id)
    expect(paged).toEqual(["run_b", "run_a"])
    expect(paged).not.toContain("run_foreign")
    expect(first.unreadable + second.unreadable).toBe(4)
  })
})
