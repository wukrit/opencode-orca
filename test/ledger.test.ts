import { describe, expect, test } from "bun:test"
import { StorageLedger } from "../src/foreman/ledger.ts"
import type { Order, Run, StorageLike } from "../src/foreman/types.ts"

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

function order(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "foreman-general",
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
  storage.values.set(`foreman/run/${run.id}`, next)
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

    storage.values.set("foreman/run/run_broken", "{not json")
    expect(await ledger.get("run_broken")).toBeUndefined()

    storage.values.set("foreman/active/ses_root", "run_broken")
    expect(await ledger.active("ses_root")).toBeUndefined()

    storage.values.set("foreman/index/ses_root", "nope")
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

    storage.values.set("foreman/active/ses_root", runs[0]!.id)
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

    const index = storage.values.get("foreman/index/ses_root") as string[]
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

    const index = storage.values.get("foreman/index/ses_root") as string[]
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

    const index = storage.values.get("foreman/index/ses_root") as string[]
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
    expect(storage.values.get("foreman/child/ses_child_a")).toEqual({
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
    expect(storage.values.get("foreman/child/ses_child_one")).toEqual({
      runID: run.id,
      orderID: "W1",
    })

    await ledger.setStage(run.id, "W1", "running", {
      childSessionID: "ses_child_two",
    })
    expect(storage.values.has("foreman/child/ses_child_one")).toBe(false)
    expect(storage.values.get("foreman/child/ses_child_two")).toEqual({
      runID: run.id,
      orderID: "W1",
    })

    await ledger.setOrder(run.id, "W1", { childSessionID: "ses_child_three" })
    expect(storage.values.has("foreman/child/ses_child_two")).toBe(false)
    expect((await ledger.findByChild("ses_child_three"))?.order.id).toBe("W1")

    await ledger.setOrder(run.id, "W1", { childSessionID: undefined })
    expect(storage.values.has("foreman/child/ses_child_three")).toBe(false)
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

    expect(storage.values.has("foreman/child/ses_child_old")).toBe(true)
    await ledger.prune("ses_root")

    expect(await ledger.get(old.id)).toBeUndefined()
    expect(storage.values.has("foreman/child/ses_child_old")).toBe(false)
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
