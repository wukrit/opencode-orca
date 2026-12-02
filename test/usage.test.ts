import { describe, expect, test } from "bun:test"
import {
  applySessionUsage,
  formatModelRef,
  hydrateMissingUsage,
  seedSessionUsage,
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
  test("reads the actual model and a complete usage object", () => {
    expect(
      usageFromSession({
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        tokens: usage(1, 2, 3, 4, 5),
      }),
    ).toEqual({ model: "opencode-go/deepseek-v4.1-flash", tokens: 15 })
  })

  test("keeps unavailable fields absent, including a legacy session with no tokens", () => {
    expect(usageFromSession(undefined)).toEqual({})
    expect(usageFromSession({ id: "ses_child" })).toEqual({})
    expect(usageFromSession({ model: null, tokens: null })).toEqual({})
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

describe("applySessionUsage", () => {
  test("sets actual stats without touching the requested model", () => {
    const target = order()
    const changed = applySessionUsage(target, {
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      tokens: usage(1, 2, 3, 4, 5),
    })

    expect(changed).toBe(true)
    expect(target.model).toBe("requested/model")
    expect(target.sessionModel).toBe("opencode-go/deepseek-v4.1-flash")
    expect(target.tokens).toBe(15)
  })

  test("does not invent stats when the host value is unavailable", () => {
    const target = order()
    expect(applySessionUsage(target, { id: "ses_child" })).toBe(false)
    expect(target.sessionModel).toBeUndefined()
    expect(target.tokens).toBeUndefined()
  })

  test("a stale snapshot cannot regress totals or overwrite a newer selected model", () => {
    const target = order()
    target.sessionModel = "opencode-go/new-model"
    target.tokens = 500

    const changed = applySessionUsage(target, {
      model: { providerID: "opencode-go", id: "old-model" },
      tokens: usage(1, 2, 3, 4, 5),
    })

    expect(changed).toBe(false)
    expect(target.sessionModel).toBe("opencode-go/new-model")
    expect(target.tokens).toBe(500)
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
