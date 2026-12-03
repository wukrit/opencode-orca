import { describe, expect, setSystemTime, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  estimateCost,
  formatUSD,
  loadRates,
  RATES_FAILURE_TTL_MS,
  ratesFromCatalog,
  resolveCost,
} from "../src/orca/pricing.ts"
import type { Breakdown, CostOrder, ModelRates } from "../src/orca/pricing.ts"

const rates = (overrides: Partial<ModelRates> = {}): ModelRates => ({
  input: 0.15,
  output: 0.6,
  cacheRead: 0.003,
  cacheWrite: 1.2,
  ...overrides,
})

const usage = (overrides: Partial<Breakdown> = {}): Breakdown => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  ...overrides,
})

const catalogModel = (cost: unknown) => ({
  providerID: "opencode-go",
  id: "deepseek-v4.1-flash",
  cost,
})

function fakeContext(list: unknown): OrcaContext {
  return { model: { list } } as unknown as OrcaContext
}

describe("estimateCost", () => {
  test("prices every token part, with reasoning billed at the output rate", () => {
    const value = estimateCost(
      usage({
        input: 1_000_000,
        output: 2_000_000,
        reasoning: 1_000_000,
        cacheRead: 3_000_000,
        cacheWrite: 4_000_000,
      }),
      rates(),
    )
    // 0.15 + (2 + 1) * 0.6 + 3 * 0.003 + 4 * 1.2
    expect(value).toBeCloseTo(6.759, 10)
  })

  test("includes the cache-read rate on its own", () => {
    expect(estimateCost(usage({ cacheRead: 1_000_000 }), rates())).toBeCloseTo(0.003, 10)
  })

  test("returns undefined when the rates are unknown", () => {
    expect(estimateCost(usage({ input: 1 }), undefined)).toBeUndefined()
  })

  test("returns undefined when a rate the usage needs is missing or invalid", () => {
    const missingRead = rates({ cacheRead: undefined as unknown as number })
    expect(estimateCost(usage({ cacheRead: 1 }), missingRead)).toBeUndefined()

    const missingOutput = rates({ output: undefined as unknown as number })
    expect(estimateCost(usage({ reasoning: 1 }), missingOutput)).toBeUndefined()

    expect(
      estimateCost(usage({ input: 1 }), rates({ input: -1 })),
    ).toBeUndefined()
    expect(
      estimateCost(usage({ cacheWrite: 1 }), rates({ cacheWrite: Number.NaN })),
    ).toBeUndefined()
  })

  test("tolerates a missing rate that the usage does not need", () => {
    const partial = rates({
      cacheRead: undefined as unknown as number,
      cacheWrite: undefined as unknown as number,
    })
    expect(estimateCost(usage({ input: 1_000_000, output: 1_000_000 }), partial)).toBeCloseTo(
      0.75,
      10,
    )
  })

  test("treats incomplete usage as unavailable instead of zero-filling it", () => {
    expect(
      estimateCost(
        { input: 1, output: 1, reasoning: 1, cacheRead: 1 } as Breakdown,
        rates(),
      ),
    ).toBeUndefined()
  })

  test("a real all-zero breakdown costs zero when rates exist", () => {
    expect(estimateCost(usage(), rates())).toBe(0)
  })
})

describe("ratesFromCatalog", () => {
  test("indexes the untiered base entry by provider/model", () => {
    const parsed = ratesFromCatalog({
      location: {},
      data: [catalogModel([{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 1.2 } }])],
    })
    expect(parsed.get("opencode-go/deepseek-v4.1-flash")).toEqual({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 1.2,
    })
  })

  test("prefers the base entry over a tiered one", () => {
    const parsed = ratesFromCatalog([
      catalogModel([
        { tier: { type: "context", size: 200_000 }, input: 2, output: 4, cache: { read: 2, write: 2 } },
        { input: 1, output: 2, cache: { read: 0.1, write: 0.2 } },
      ]),
    ])
    expect(parsed.get("opencode-go/deepseek-v4.1-flash")).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0.2,
    })
  })

  test("picks the lowest tier when every entry is tiered", () => {
    const parsed = ratesFromCatalog([
      catalogModel([
        { tier: { type: "context", size: 200_000 }, input: 2, output: 4, cache: { read: 2, write: 2 } },
        { tier: { type: "context", size: 100_000 }, input: 1, output: 2, cache: { read: 0.1, write: 0.2 } },
      ]),
    ])
    expect(parsed.get("opencode-go/deepseek-v4.1-flash")?.input).toBe(1)
  })

  test("accepts a bare array and falls back to modelID", () => {
    const parsed = ratesFromCatalog([
      {
        providerID: "p",
        modelID: "m",
        cost: [{ input: 1, output: 1, cache: { read: 1, write: 1 } }],
      },
    ])
    expect(parsed.get("p/m")?.input).toBe(1)
  })

  test("keys by id when id and modelID both exist and differ", () => {
    const parsed = ratesFromCatalog([
      {
        id: "deepseek-v4.1-flash",
        modelID: "deepseek-v4-1-flash",
        providerID: "opencode-go",
        cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003 } }],
      },
    ])
    expect(parsed.has("opencode-go/deepseek-v4.1-flash")).toBe(true)
    expect(parsed.has("opencode-go/deepseek-v4-1-flash")).toBe(false)
  })

  test("keeps the available rates when cache.write is absent", () => {
    const parsed = ratesFromCatalog([
      catalogModel([{ input: 0.15, output: 0.6, cache: { read: 0.003 } }]),
    ])
    const model = parsed.get("opencode-go/deepseek-v4.1-flash")
    expect(model).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003 })
    expect(model?.cacheWrite).toBeUndefined()
  })

  test("tolerates a missing cache object and accepts flat raw cache names", () => {
    const parsed = ratesFromCatalog([
      catalogModel([{ input: 0.15, output: 0.6 }]),
      {
        providerID: "raw",
        id: "flat",
        cost: [{ input: 0.1, output: 0.2, cache_read: 0.01 }],
      },
    ])
    expect(parsed.get("opencode-go/deepseek-v4.1-flash")).toEqual({
      input: 0.15,
      output: 0.6,
    })
    expect(parsed.get("raw/flat")).toEqual({
      input: 0.1,
      output: 0.2,
      cacheRead: 0.01,
    })
  })

  test("estimates with zero cache write but stays unknown when cache write was spent", () => {
    const parsed = ratesFromCatalog([
      catalogModel([{ input: 0.15, output: 0.6, cache: { read: 0.003 } }]),
    ])
    const model = parsed.get("opencode-go/deepseek-v4.1-flash")
    expect(estimateCost(usage({ input: 1_000_000, output: 1_000_000 }), model)).toBeCloseTo(
      0.75,
      10,
    )
    expect(estimateCost(usage({ cacheWrite: 1 }), model)).toBeUndefined()
  })

  test("skips malformed models and cost entries with no usable rate at all", () => {
    const parsed = ratesFromCatalog({
      data: [
        null,
        {},
        { providerID: "p" },
        { id: "no-provider", cost: [{ input: 1, output: 1, cache: { read: 1, write: 1 } }] },
        { providerID: "p", id: "no-cost" },
        { providerID: "p", id: "empty-cost", cost: [] },
        {
          providerID: "p",
          id: "missing-write",
          cost: [{ input: 1, output: 1, cache: { read: 1 } }],
        },
        {
          providerID: "p",
          id: "all-invalid",
          cost: [{ input: -1, output: -1, cache: { read: -1, write: -1 } }],
        },
        {
          providerID: "p",
          id: "good",
          cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }],
        },
      ],
    })
    expect([...parsed.keys()]).toEqual(["p/missing-write", "p/good"])
    expect(parsed.get("p/missing-write")).toEqual({
      input: 1,
      output: 1,
      cacheRead: 1,
    })
  })
})

describe("loadRates", () => {
  test("reads the catalog once per context and reuses the parsed rates", async () => {
    let calls = 0
    const ctx = fakeContext(async () => {
      calls += 1
      return {
        data: [catalogModel([{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 1.2 } }])],
      }
    })

    const first = await loadRates(ctx)
    const second = await loadRates(ctx)
    expect(calls).toBe(1)
    expect(second).toBe(first)
    expect(second.get("opencode-go/deepseek-v4.1-flash")?.cacheRead).toBe(0.003)
  })

  test("passes an abort signal and is deadline-bound against a hung model.list", async () => {
    let signal: AbortSignal | undefined
    const ctx = fakeContext((_input: unknown, options?: { signal?: AbortSignal }) => {
      signal = options?.signal
      return new Promise<unknown>(() => undefined)
    })

    const started = Date.now()
    const parsed = await loadRates(ctx, 25)
    const elapsed = Date.now() - started
    expect(parsed.size).toBe(0)
    expect(elapsed).toBeLessThan(500)
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  test("negative-caches a failure so repeated reads do not retry", async () => {
    let calls = 0
    const ctx = fakeContext(async () => {
      calls += 1
      if (calls === 1) throw new Error("catalog down")
      return {
        data: [catalogModel([{ input: 1, output: 1, cache: { read: 1, write: 1 } }])],
      }
    })

    expect((await loadRates(ctx)).size).toBe(0)
    expect((await loadRates(ctx)).size).toBe(0)
    expect(calls).toBe(1)
  })

  test("retries after the failure TTL expires", async () => {
    let calls = 0
    const ctx = fakeContext(async () => {
      calls += 1
      if (calls === 1) throw new Error("catalog down")
      return {
        data: [catalogModel([{ input: 1, output: 1, cache: { read: 1, write: 1 } }])],
      }
    })

    const now = Date.now()
    try {
      expect((await loadRates(ctx)).size).toBe(0)
      expect(calls).toBe(1)
      setSystemTime(new Date(now + RATES_FAILURE_TTL_MS + 1))
      expect(
        (await loadRates(ctx)).get("opencode-go/deepseek-v4.1-flash")?.input,
      ).toBe(1)
      expect(calls).toBe(2)
    } finally {
      setSystemTime()
    }
  })

  test("never throws when model.list is unavailable, malformed, or the context is bad", async () => {
    const missing = { model: {} } as unknown as OrcaContext
    expect((await loadRates(missing)).size).toBe(0)

    const broken = fakeContext(() => {
      throw new Error("sync failure")
    })
    expect((await loadRates(broken)).size).toBe(0)

    expect(
      (await loadRates(undefined as unknown as OrcaContext)).size,
    ).toBe(0)
  })
})

describe("resolveCost", () => {
  const table = new Map([["opencode-go/deepseek-v4.1-flash", rates()]])

  test("uses a positive host cost", () => {
    expect(resolveCost({ cost: 0.42, usage: usage({ input: 1_000_000 }) }, table)).toEqual({
      cost: 0.42,
      source: "host",
    })
  })

  test("keeps a real host zero when nothing was spent", () => {
    expect(resolveCost({ cost: 0, usage: usage() }, table)).toEqual({
      cost: 0,
      source: "host",
    })
    expect(resolveCost({ cost: 0, tokens: 0 }, table)).toEqual({
      cost: 0,
      source: "host",
    })
    expect(resolveCost({ cost: 0, tokens: 0, usage: usage() }, table)).toEqual({
      cost: 0,
      source: "host",
    })
  })

  test("does not call an inconsistent legacy breakdown a real zero or estimate it", () => {
    const order: CostOrder = {
      cost: 0,
      tokens: 100,
      sessionModel: "opencode-go/deepseek-v4.1-flash#max",
      usage: usage(),
    }
    expect(resolveCost(order, table)).toEqual({ cost: null, source: null })
    expect(
      resolveCost({ ...order, usage: usage({ input: 1 }) }, table),
    ).toEqual({ cost: null, source: null })
    expect(
      resolveCost({ ...order, cost: undefined }, table),
    ).toEqual({ cost: null, source: null })
  })

  test("estimates when the stored token total agrees with the breakdown", () => {
    const resolved = resolveCost(
      {
        cost: 0,
        tokens: 2_000_000,
        sessionModel: "opencode-go/deepseek-v4.1-flash",
        usage: usage({ input: 1_000_000, output: 1_000_000 }),
      },
      table,
    )
    expect(resolved.source).toBe("estimated")
    expect(resolved.cost).toBeCloseTo(0.75, 10)
  })

  test("estimates when the host reports zero and tokens were spent", () => {
    const resolved = resolveCost(
      {
        cost: 0,
        sessionModel: "opencode-go/deepseek-v4.1-flash#max",
        usage: usage({ input: 1_000_000, output: 1_000_000 }),
      },
      table,
    )
    expect(resolved.source).toBe("estimated")
    expect(resolved.cost).toBeCloseTo(0.75, 10)
  })

  test("estimates when the host cost is absent but usage and a rate are known", () => {
    const resolved = resolveCost(
      {
        sessionModel: "opencode-go/deepseek-v4.1-flash",
        usage: usage({ cacheRead: 1_000_000 }),
      },
      table,
    )
    expect(resolved.source).toBe("estimated")
    expect(resolved.cost).toBeCloseTo(0.003, 10)
  })

  test("estimates for opencode-go even though its catalog has no cache-write rate", () => {
    const parsed = ratesFromCatalog([
      catalogModel([{ input: 0.15, output: 0.6, cache: { read: 0.003 } }]),
    ])
    const resolved = resolveCost(
      {
        cost: 0,
        sessionModel: "opencode-go/deepseek-v4.1-flash#max",
        usage: usage({ input: 1_000_000, output: 1_000_000 }),
      },
      parsed,
    )
    expect(resolved).toEqual({ cost: 0.75, source: "estimated" })
  })

  test("stays unknown when tokens were spent but usage cannot be priced", () => {
    expect(resolveCost({ cost: 0, tokens: 12 }, table)).toEqual({
      cost: null,
      source: null,
    })
    expect(
      resolveCost(
        { cost: 0, sessionModel: "unknown/model", usage: usage({ input: 1 }) },
        table,
      ),
    ).toEqual({ cost: null, source: null })
  })

  test("everything unknown is null, never zero", () => {
    expect(resolveCost({}, table)).toEqual({ cost: null, source: null })
    expect(resolveCost({ cost: 0 }, table)).toEqual({ cost: null, source: null })
    expect(
      resolveCost({ sessionModel: "opencode-go/deepseek-v4.1-flash" }, table),
    ).toEqual({ cost: null, source: null })
  })
})

describe("formatUSD", () => {
  test("formats compact dollar figures", () => {
    expect(formatUSD(0)).toBe("$0.00")
    expect(formatUSD(0.42)).toBe("$0.42")
    expect(formatUSD(12.3)).toBe("$12.30")
    expect(formatUSD(0.004)).toBe("<$0.01")
    expect(formatUSD(Number.NaN)).toBe("$0.00")
  })
})
