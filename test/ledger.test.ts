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
})
