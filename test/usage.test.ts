import { describe, expect, test } from "bun:test"
import {
  applySessionUsage,
  formatModelRef,
  hydrateMissingUsage,
  mergeSessionUsage,
  seedSessionUsage,
  sessionCost,
  tokenBreakdown,
  tokenTotal,
  usageFromSession,
} from "../src/orca/usage.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import type { LedgerStore, Order, Run } from "../src/orca/types.ts"

const usage = (input: number, output: number, reasoning: number, read: number, write: number) => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

const breakdown = (input: number, output: number, reasoning: number, read: number, write: number) => ({
  input,
  output,
  reasoning,
  cacheRead: read,
  cacheWrite: write,
})

function order(): Order {
  return {
    id: "W1",
    goal: "do it",
    files: [],
    acceptance: [],
    agent: "orca-general",
    model: "requested/model",
    prompt: "do it",
    stage: "running",
    createdAt: 1,
  }
}

describe("tokenTotal", () => {
  test("sums the host's non-overlapping fields, including cached reads and writes", () => {
    expect(tokenTotal(usage(10, 20, 30, 40, 50))).toBe(150)
  })

  test("keeps a real zero and treats incomplete or invalid usage as unavailable", () => {
    expect(tokenTotal(usage(0, 0, 0, 0, 0))).toBe(0)

    expect(tokenTotal(undefined)).toBeUndefined()
    expect(tokenTotal(null)).toBeUndefined()
    expect(tokenTotal({})).toBeUndefined()
    expect(tokenTotal({ input: 1, output: 2, reasoning: 3 })).toBeUndefined()
    expect(tokenTotal({ ...usage(1, 2, 3, 4, 5), cache: { read: 4 } })).toBeUndefined()
    expect(tokenTotal({ ...usage(1, 2, 3, 4, 5), input: Number.NaN })).toBeUndefined()
    expect(tokenTotal(usage(-1, 2, 3, 4, 5))).toBeUndefined()
  })
})

describe("tokenBreakdown and sessionCost", () => {
  test("validates all five parts and keeps a complete zero object", () => {
    expect(tokenBreakdown(usage(1, 2, 3, 4, 5))).toEqual(breakdown(1, 2, 3, 4, 5))
    expect(tokenBreakdown(usage(0, 0, 0, 0, 0))).toEqual(breakdown(0, 0, 0, 0, 0))

    expect(tokenBreakdown(undefined)).toBeUndefined()
    expect(tokenBreakdown(null)).toBeUndefined()
    expect(tokenBreakdown({})).toBeUndefined()
    expect(tokenBreakdown({ input: 1, output: 2, reasoning: 3 })).toBeUndefined()
    expect(tokenBreakdown({ ...usage(1, 2, 3, 4, 5), cache: { read: 4 } })).toBeUndefined()
    expect(tokenBreakdown({ ...usage(1, 2, 3, 4, 5), output: Number.NaN })).toBeUndefined()
    expect(tokenBreakdown(usage(1, 2, 3, 4, -5))).toBeUndefined()
  })

  test("accepts a real zero cost and rejects malformed or negative values", () => {
    expect(sessionCost(0)).toBe(0)
    expect(sessionCost(0.25)).toBe(0.25)

    expect(sessionCost(undefined)).toBeUndefined()
    expect(sessionCost(null)).toBeUndefined()
    expect(sessionCost(-1)).toBeUndefined()
    expect(sessionCost(Number.NaN)).toBeUndefined()
    expect(sessionCost(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(sessionCost("0")).toBeUndefined()
  })
})

describe("formatModelRef", () => {
  test("formats the host model reference in the order input's provider/model#variant form", () => {
    expect(formatModelRef({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })).toBe(
      "opencode-go/deepseek-v4.1-flash",
    )
    expect(
      formatModelRef({
        providerID: "anthropic",
        id: "claude-haiku-4",
        variant: "low",
      }),
    ).toBe("anthropic/claude-haiku-4#low")
  })

  test("does not turn a malformed host value into a model name", () => {
    expect(formatModelRef(undefined)).toBeUndefined()
    expect(formatModelRef("opencode-go/model")).toBeUndefined()
    expect(formatModelRef({ id: "", providerID: "opencode-go" })).toBeUndefined()
    expect(formatModelRef({ id: "model", providerID: "  " })).toBeUndefined()
    expect(formatModelRef({ id: "model", providerID: "p", variant: "" })).toBeUndefined()
  })
})

describe("usageFromSession", () => {
  test("reads the actual model, the five-part breakdown, and the host cost", () => {
    expect(
      usageFromSession({
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        tokens: usage(1, 2, 3, 4, 5),
        cost: 0,
      }),
    ).toEqual({
      model: "opencode-go/deepseek-v4.1-flash",
      tokens: 15,
      usage: breakdown(1, 2, 3, 4, 5),
      cost: 0,
    })
  })

  test("keeps unavailable fields absent, including a legacy session with no tokens", () => {
    expect(usageFromSession(undefined)).toEqual({})
    expect(usageFromSession({ id: "ses_child" })).toEqual({})
    expect(usageFromSession({ model: null, tokens: null, cost: null })).toEqual({})
    expect(usageFromSession({ tokens: { input: 1 }, cost: -1 })).toEqual({})
  })
})

function childRun(count: number): Run {
  return {
    id: "run_usage",
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    orders: Array.from({ length: count }, (_, index): Order => ({
      id: `W${index + 1}`,
      goal: `goal ${index}`,
      files: [],
      acceptance: [],
      agent: "orca-general",
      prompt: "do it",
      stage: "returned",
      childSessionID: `ses_child_${index}`,
      createdAt: 1,
    })),
    decisions: [],
    notified: {},
  }
}

const unusedStore = { update: async () => undefined } as unknown as LedgerStore

function writableStore(runs: Run[]): LedgerStore {
  const byID = new Map(runs.map((run) => [run.id, run]))
  return {
    update: async (runID: string, mutate: (run: Run) => void) => {
      const run = byID.get(runID)
      if (!run) return undefined
      mutate(run)
      return run
    },
  } as unknown as LedgerStore
}

describe("applySessionUsage", () => {
  test("sets actual stats without touching the requested model", () => {
    const target = order()
    const changed = applySessionUsage(target, {
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      tokens: usage(1, 2, 3, 4, 5),
      cost: 0.5,
    })

    expect(changed).toBe(true)
    expect(target.model).toBe("requested/model")
    expect(target.sessionModel).toBe("opencode-go/deepseek-v4.1-flash")
    expect(target.tokens).toBe(15)
    expect(target.usage).toEqual(breakdown(1, 2, 3, 4, 5))
    expect(target.cost).toBe(0.5)
  })

  test("does not invent stats when the host value is unavailable", () => {
    const target = order()
    expect(applySessionUsage(target, { id: "ses_child" })).toBe(false)
    expect(target.sessionModel).toBeUndefined()
    expect(target.tokens).toBeUndefined()
    expect(target.usage).toBeUndefined()
    expect(target.cost).toBeUndefined()
  })

  test("a stale snapshot cannot regress totals or overwrite a newer selected model", () => {
    const target = order()
    target.sessionModel = "opencode-go/new-model"
    target.tokens = 500

    const changed = applySessionUsage(target, {
      model: { providerID: "opencode-go", id: "old-model" },
      tokens: usage(1, 2, 3, 4, 5),
    })

    // The snapshot cannot rewind the total or model, but it may supply the
    // breakdown the legacy record did not have yet.
    expect(changed).toBe(true)
    expect(target.sessionModel).toBe("opencode-go/new-model")
    expect(target.tokens).toBe(500)
    expect(target.usage).toEqual(breakdown(1, 2, 3, 4, 5))
  })

  test("merges each breakdown part forward when a snapshot has one part higher and another lower", () => {
    const target = order()
    target.usage = breakdown(100, 100, 100, 100, 100)
    target.tokens = 500

    const changed = applySessionUsage(target, {
      tokens: usage(150, 1, 1, 1, 1),
    })

    expect(changed).toBe(true)
    expect(target.usage).toEqual(breakdown(150, 100, 100, 100, 100))
    // The merged sum is now higher than the legacy total, so the total follows
    // the breakdown forward.
    expect(target.tokens).toBe(550)
  })

  test("a legacy total-only record stays valid and gains a breakdown without losing its total", () => {
    const target = order()
    target.tokens = 500

    // A report with no usable breakdown leaves the legacy record unknown.
    expect(applySessionUsage(target, { tokens: { input: 1 } })).toBe(false)
    expect(target.usage).toBeUndefined()
    expect(target.tokens).toBe(500)

    expect(applySessionUsage(target, { tokens: usage(1, 2, 3, 4, 5) })).toBe(true)
    expect(target.usage).toEqual(breakdown(1, 2, 3, 4, 5))
    expect(target.tokens).toBe(500)
  })

  test("cost only moves forward and an absent incoming cost never clears a stored one", () => {
    const target = order()
    target.cost = 0.5

    expect(applySessionUsage(target, { tokens: usage(1, 2, 3, 4, 5), cost: 2 })).toBe(
      true,
    )
    expect(target.cost).toBe(2)

    expect(applySessionUsage(target, { tokens: usage(2, 2, 3, 4, 5), cost: 0.25 })).toBe(
      true,
    )
    expect(target.cost).toBe(2)

    // A token/cost report without cost keeps the known cost.
    expect(applySessionUsage(target, { tokens: usage(3, 2, 3, 4, 5) })).toBe(true)
    expect(target.cost).toBe(2)
  })

  test("a real zero cost is stored while a malformed one stays unknown", () => {
    const zero = order()
    expect(mergeSessionUsage(zero, { cost: 0 })).toBe(true)
    expect(zero.cost).toBe(0)

    const unknown = order()
    expect(applySessionUsage(unknown, { cost: -1 })).toBe(false)
    expect(unknown.cost).toBeUndefined()
  })
})

describe("child usage sources", () => {
  test("the bind seed stores the five-part breakdown and reported cost", async () => {
    const run = childRun(1)
    const target = run.orders[0]!
    const ctx = {
      session: {
        get: async ({ sessionID }: { sessionID: string }) =>
          sessionID === target.childSessionID
            ? {
                id: sessionID,
                model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                tokens: usage(1, 2, 3, 4, 5),
                cost: 0,
              }
            : undefined,
      },
    } as unknown as OrcaContext
    const store = writableStore([run])

    const applied = await seedSessionUsage(
      ctx,
      store,
      run.id,
      target.id,
      target.childSessionID!,
      200,
    )

    expect(applied).toBe(true)
    expect(target.sessionModel).toBe("opencode-go/deepseek-v4.1-flash")
    expect(target.usage).toEqual(breakdown(1, 2, 3, 4, 5))
    expect(target.tokens).toBe(15)
    expect(target.cost).toBe(0)
  })

  test("hydration gives a legacy total-only order its breakdown without losing its total", async () => {
    const run = childRun(1)
    const target = run.orders[0]!
    target.sessionModel = "opencode-go/deepseek-v4.1-flash"
    target.tokens = 500
    const ctx = {
      session: {
        list: async () => ({
          data: [
            {
              id: target.childSessionID,
              tokens: usage(150, 1, 1, 1, 1),
              cost: 0.25,
            },
          ],
        }),
      },
    } as unknown as OrcaContext
    const store = writableStore([run])

    await hydrateMissingUsage(ctx, store, run.rootSessionID, [run], 500)

    expect(target.usage).toEqual(breakdown(150, 1, 1, 1, 1))
    expect(target.tokens).toBe(500)
    expect(target.cost).toBe(0.25)
  })

  test("hydration merges each part and cost forward against a stale snapshot", async () => {
    const run = childRun(1)
    const target = run.orders[0]!
    target.usage = breakdown(100, 100, 100, 100, 100)
    target.tokens = 500
    target.cost = 2
    const ctx = {
      session: {
        list: async () => ({
          data: [
            {
              id: target.childSessionID,
              // One part is newer, the rest are stale; the snapshot is not an
              // instruction to rewind any of them.
              tokens: usage(150, 1, 1, 1, 1),
              cost: 1,
            },
          ],
        }),
      },
    } as unknown as OrcaContext
    const store = writableStore([run])

    await hydrateMissingUsage(ctx, store, run.rootSessionID, [run], 500)

    expect(target.usage).toEqual(breakdown(150, 100, 100, 100, 100))
    expect(target.tokens).toBe(550)
    expect(target.cost).toBe(2)
  })

  test("hydration keeps a real zero and treats malformed values as unknown", async () => {
    const zeroRun = childRun(1)
    const zeroTarget = zeroRun.orders[0]!
    const zeroCtx = {
      session: {
        list: async () => ({
          data: [
            {
              id: zeroTarget.childSessionID,
              tokens: usage(0, 0, 0, 0, 0),
              cost: 0,
            },
          ],
        }),
      },
    } as unknown as OrcaContext

    await hydrateMissingUsage(
      zeroCtx,
      writableStore([zeroRun]),
      zeroRun.rootSessionID,
      [zeroRun],
      500,
    )

    expect(zeroTarget.usage).toEqual(breakdown(0, 0, 0, 0, 0))
    expect(zeroTarget.tokens).toBe(0)
    expect(zeroTarget.cost).toBe(0)

    const unknownRun = childRun(1)
    const unknownTarget = unknownRun.orders[0]!
    const unknownCtx = {
      session: {
        list: async () => ({
          data: [
            {
              id: unknownTarget.childSessionID,
              tokens: { input: 1, output: 2 },
              cost: -1,
            },
          ],
        }),
      },
    } as unknown as OrcaContext

    await hydrateMissingUsage(
      unknownCtx,
      writableStore([unknownRun]),
      unknownRun.rootSessionID,
      [unknownRun],
      500,
    )

    expect(unknownTarget.usage).toBeUndefined()
    expect(unknownTarget.tokens).toBeUndefined()
    expect(unknownTarget.cost).toBeUndefined()
  })
})

describe("bounded optional metadata", () => {
  test("a hung seed read returns at its dispatch deadline", async () => {
    const ctx = {
      session: {
        get: () => new Promise(() => {}),
      },
    } as unknown as OrcaContext

    const started = Date.now()
    const applied = await seedSessionUsage(
      ctx,
      unusedStore,
      "run_usage",
      "W1",
      "ses_hung",
      30,
    )

    expect(applied).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("hung state hydration returns within its budget", async () => {
    const ctx = {
      session: {
        list: () => new Promise(() => {}),
        get: () => new Promise(() => {}),
      },
    } as unknown as OrcaContext

    const started = Date.now()
    await hydrateMissingUsage(
      ctx,
      unusedStore,
      "ses_root",
      [childRun(1)],
      30,
    )

    expect(Date.now() - started).toBeLessThan(500)
  })

  test("the direct-read quota does not negative-cache unattempted children", async () => {
    const calls: string[] = []
    const ctx = {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          calls.push(sessionID)
          return undefined
        },
      },
    } as unknown as OrcaContext
    const run = childRun(40)

    await hydrateMissingUsage(ctx, unusedStore, "ses_root", [run], 200)
    expect(calls).toHaveLength(32)
    expect(calls[31]).toBe("ses_child_31")

    // The untouched tail is still eligible, so the next pass reaches it rather
    // than retrying the same capped prefix forever.
    await hydrateMissingUsage(ctx, unusedStore, "ses_root", [run], 200)
    expect(calls).toHaveLength(40)
    expect(calls.slice(32)).toEqual(
      Array.from({ length: 8 }, (_, index) => `ses_child_${index + 32}`),
    )
  })
})
