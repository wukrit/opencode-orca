import { describe, expect, setSystemTime, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  CATALOG_SNAPSHOT_KEY,
  CATALOG_SNAPSHOT_MAX_MODELS,
  costLabel,
  estimateCost,
  formatUSD,
  loadRates,
  normalizeModelID,
  normalizeModelName,
  RATES_FAILURE_TTL_MS,
  RATES_NEGATIVE_TTL_MS,
  RATES_TTL_MS,
  RATES_TIMEOUT_MS,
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

interface MemoryStorage {
  data: Map<string, unknown>
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
  }
}

/** A minimal in-memory plugin storage, optionally seeded with a snapshot. */
function memoryStorage(seed?: unknown): MemoryStorage {
  const data = new Map<string, unknown>()
  if (seed !== undefined) data.set(CATALOG_SNAPSHOT_KEY, seed)
  return {
    data,
    storage: {
      get: async (key) => data.get(key),
      set: async (key, value) => {
        data.set(key, value)
      },
      remove: async (key) => {
        data.delete(key)
      },
    },
  }
}

function fakeContextWithStorage(list: unknown, storage: MemoryStorage): OrcaContext {
  return { model: { list }, storage: storage.storage } as unknown as OrcaContext
}

interface FixtureModel {
  providerID: string
  id: string
  name?: string
  cost: unknown
}

/** The trimmed real catalog entries this feature was designed against. */
function realCatalog(): FixtureModel[] {
  const cost = (input: number, output: number, read: number, write: number) => [
    { input, output, cache: { read, write } },
  ]
  return [
    { providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] },
    { providerID: "claude-agent", id: "opus", name: "Opus 5.5", cost: [] },
    { providerID: "claude-agent", id: "sonnet", name: "Sonnet 5.5", cost: [] },
    { providerID: "claude-agent", id: "haiku", name: "Haiku 5.5", cost: [] },
    {
      providerID: "claude-agent",
      id: "claude-fable-5-1",
      name: "Fable 5.1",
      cost: [],
    },
    {
      providerID: "claude-agent",
      id: "claude-haiku-4-5-20251001",
      name: "Haiku 4.5",
      cost: [],
    },
    { providerID: "claude-agent", id: "claude-opus-4-6", name: "Opus 4.6", cost: [] },
    {
      providerID: "amazon-bedrock",
      id: "global.anthropic.claude-fable-5-2",
      name: "Claude Fable 5.2 (Global)",
      cost: cost(8, 40, 0.2, 10),
    },
    {
      providerID: "amazon-bedrock",
      id: "us.anthropic.claude-fable-5-2",
      name: "Claude Fable 5.2 (US)",
      cost: cost(8.8, 44, 0.22, 11),
    },
    {
      providerID: "amazon-bedrock",
      id: "anthropic.claude-fable-5-2",
      name: "Claude Fable 5.2",
      cost: cost(8.8, 44, 0.22, 11),
    },
    {
      providerID: "amazon-bedrock",
      id: "global.anthropic.claude-haiku-4-5-20251001-v1:0",
      name: "Claude Haiku 4.5 (Global)",
      cost: cost(0.8, 4, 0.08, 1),
    },
    {
      providerID: "amazon-bedrock",
      id: "global.anthropic.claude-opus-4-6-v1",
      name: "Claude Opus 4.6 (Global)",
      cost: cost(15, 75, 1.5, 18.75),
    },
    { providerID: "openai", id: "gpt-6.2-astra", name: "GPT-6.2 Astra", cost: [] },
    {
      providerID: "amazon-bedrock",
      id: "global.openai.gpt-6.2-astra",
      name: "GPT-6.2 Astra (Global)",
      cost: [
        { input: 8, output: 40, cache: { read: 0.4, write: 10 } },
        {
          tier: { type: "context", size: 272_000 },
          input: 16,
          output: 80,
          cache: { read: 0.8, write: 20 },
        },
      ],
    },
    {
      providerID: "amazon-bedrock",
      id: "global.openai.gpt-6.2-astra-ultrafast",
      name: "GPT-6.2 Astra (Global) Ultrafast",
      cost: cost(20, 100, 1, 25),
    },
  ]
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

describe("ratesFromCatalog list-price fallback", () => {
  test("matches a subscription model by normalised id against another provider", () => {
    const parsed = ratesFromCatalog(realCatalog())
    expect(parsed.get("openai/gpt-6.2-astra")).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      listPriceFrom: "amazon-bedrock/global.openai.gpt-6.2-astra",
    })
    expect(parsed.get("claude-agent/claude-haiku-4-5-20251001")).toEqual({
      input: 0.8,
      output: 4,
      cacheRead: 0.08,
      cacheWrite: 1,
      listPriceFrom: "amazon-bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0",
    })
  })

  test("does not match an ultrafast variant to the plain model id", () => {
    const parsed = ratesFromCatalog([
      { providerID: "openai", id: "gpt-6.2-astra", name: "GPT-6.2 Astra", cost: [] },
      {
        providerID: "amazon-bedrock",
        id: "global.openai.gpt-6.2-astra-ultrafast",
        name: "GPT-6.2 Astra (Global) Ultrafast",
        cost: [{ input: 20, output: 100, cache: { read: 1, write: 25 } }],
      },
    ])
    expect(parsed.has("openai/gpt-6.2-astra")).toBe(false)
    expect(parsed.get("openai/gpt-6.2-astra-ultrafast")).toBeUndefined()
  })

  test("matches by display name with an optional leading vendor word, lowest rate first", () => {
    const models = realCatalog()
    const expected = {
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite: 10,
      listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
    }
    // Catalog order must not change the winner.
    for (const ordering of [models, [...models].reverse()]) {
      const parsed = ratesFromCatalog(ordering)
      expect(parsed.get("claude-agent/fable")).toEqual(expected)
    }
  })

  test("never replaces a model that has its own price", () => {
    const parsed = ratesFromCatalog(realCatalog())
    expect(parsed.get("amazon-bedrock/global.anthropic.claude-fable-5-2")).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite: 10,
    })
    expect(
      parsed.get("amazon-bedrock/global.anthropic.claude-fable-5-2")?.listPriceFrom,
    ).toBeUndefined()
  })

  test("keeps each priced provider's own rate, never a fallback", () => {
    const parsed = ratesFromCatalog([
      {
        providerID: "opencode",
        id: "glm-5.3",
        name: "GLM 5.3",
        cost: [{ input: 1, output: 4, cache: { read: 0.1, write: 1 } }],
      },
      {
        providerID: "opencode-go",
        id: "glm-5.3",
        name: "GLM 5.3",
        cost: [{ input: 2, output: 8, cache: { read: 0.2, write: 2 } }],
      },
    ])
    expect(parsed.get("opencode/glm-5.3")).toEqual({
      input: 1,
      output: 4,
      cacheRead: 0.1,
      cacheWrite: 1,
    })
    expect(parsed.get("opencode-go/glm-5.3")).toEqual({
      input: 2,
      output: 8,
      cacheRead: 0.2,
      cacheWrite: 2,
    })
  })

  test("leaves a model with no same-model price anywhere unknown", () => {
    const parsed = ratesFromCatalog(realCatalog())
    // "Opus 5.5" is not the bedrock "Opus 4.6" model.
    expect(parsed.has("claude-agent/opus")).toBe(false)
    expect(parsed.has("claude-agent/sonnet")).toBe(false)
  })

  test("never throws on malformed entries while looking for a fallback", () => {
    expect(() =>
      ratesFromCatalog([
        null,
        {},
        { providerID: 1, id: "x", cost: [] },
        { providerID: "p", id: 2, cost: [] },
        { providerID: "p", id: "unpriced", name: 5, cost: [] },
        { providerID: "p", id: "bad-cost", cost: "nope" },
        {
          providerID: "q",
          id: "priced",
          name: "Priced",
          cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }],
        },
      ]),
    ).not.toThrow()
  })
})

describe("resolveCost with list prices", () => {
  test("prices the real coordinator example at the borrowed list rate", () => {
    const parsed = ratesFromCatalog(realCatalog())
    const breakdown = usage({
      input: 70,
      output: 16_835,
      reasoning: 3_134,
      cacheRead: 1_788_558,
      cacheWrite: 97_652,
    })
    const resolved = resolveCost(
      {
        cost: 0,
        tokens: 70 + 16_835 + 3_134 + 1_788_558 + 97_652,
        sessionModel: "claude-agent/fable#medium",
        usage: breakdown,
      },
      parsed,
    )
    expect(resolved.cost).toBeCloseTo(2.1335516, 10)
    expect(resolved.source).toBe("estimated")
    expect(resolved.basis).toBe("list-price")
    expect(resolved.ratesFrom).toBe("amazon-bedrock/global.anthropic.claude-fable-5-2")
    expect(costLabel(resolved)).toBe("estimated (list price)")
  })

  test("labels an own-provider estimate without a basis", () => {
    const resolved = resolveCost(
      {
        cost: 0,
        sessionModel: "opencode-go/deepseek-v4.1-flash#max",
        usage: usage({ input: 1_000_000, output: 500_000 }),
      },
      new Map([["opencode-go/deepseek-v4.1-flash", rates()]]),
    )
    expect(resolved).toEqual({ cost: 0.45, source: "estimated" })
    expect(costLabel(resolved)).toBe("estimated")
  })

  test("gives host costs no label", () => {
    expect(costLabel({ source: "host" })).toBe("")
    expect(costLabel({ source: null })).toBe("")
  })
})

describe("resolveCost unknown reasons", () => {
  const table = new Map([["opencode-go/deepseek-v4.1-flash", rates()]])

  test("names a missing model", () => {
    expect(resolveCost({ usage: usage({ input: 1 }) }, table)).toEqual({
      cost: null,
      source: null,
      reason: "no model recorded for the session",
    })
  })

  test("names a total-only legacy record", () => {
    expect(resolveCost({ tokens: 1_000 }, table)).toEqual({
      cost: null,
      source: null,
      reason: "no token breakdown (total-only/legacy)",
    })
  })

  test("names an incomplete breakdown", () => {
    expect(
      resolveCost(
        { cost: 0, tokens: 2_000, sessionModel: "p/m", usage: usage({ input: 1_000 }) },
        table,
      ),
    ).toEqual({
      cost: null,
      source: null,
      reason: "incomplete breakdown (stored total larger than breakdown)",
    })
  })

  test("names an unavailable catalog", () => {
    expect(
      resolveCost(
        { sessionModel: "opencode-go/deepseek-v4.1-flash", usage: usage({ input: 1 }) },
        new Map(),
      ),
    ).toEqual({ cost: null, source: null, reason: "host catalog unavailable" })
  })

  test("names the model with no price", () => {
    expect(
      resolveCost({ sessionModel: "claude-agent/opus", usage: usage({ input: 1 }) }, table),
    ).toEqual({
      cost: null,
      source: null,
      reason: "no price for claude-agent/opus in the host catalog",
    })
  })

  test("names the missing rate the breakdown needs", () => {
    const partial = new Map([
      ["opencode-go/deepseek-v4.1-flash", rates({ cacheWrite: undefined as unknown as number })],
    ])
    expect(
      resolveCost(
        {
          sessionModel: "opencode-go/deepseek-v4.1-flash",
          usage: usage({ cacheWrite: 1 }),
        },
        partial,
      ),
    ).toEqual({
      cost: null,
      source: null,
      reason: "no cache-write rate for opencode-go/deepseek-v4.1-flash",
    })
  })

  test("never returns a zero for an unknown reason", () => {
    for (const resolved of [
      resolveCost({ usage: usage({ input: 1 }) }, table),
      resolveCost({ tokens: 1_000 }, table),
      resolveCost({ sessionModel: "claude-agent/opus", usage: usage({ input: 1 }) }, table),
    ]) {
      expect(resolved.cost).not.toBe(0)
      expect(resolved.cost).toBeNull()
      expect(resolved.reason).toBeTruthy()
    }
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
    const incompleteReason = "incomplete breakdown (stored total larger than breakdown)"
    expect(resolveCost(order, table)).toEqual({
      cost: null,
      source: null,
      reason: incompleteReason,
    })
    expect(
      resolveCost({ ...order, usage: usage({ input: 1 }) }, table),
    ).toEqual({ cost: null, source: null, reason: incompleteReason })
    expect(
      resolveCost({ ...order, cost: undefined }, table),
    ).toEqual({ cost: null, source: null, reason: incompleteReason })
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
      reason: "no token breakdown (total-only/legacy)",
    })
    expect(
      resolveCost(
        { cost: 0, sessionModel: "unknown/model", usage: usage({ input: 1 }) },
        table,
      ),
    ).toEqual({
      cost: null,
      source: null,
      reason: "no price for unknown/model in the host catalog",
    })
  })

  test("everything unknown is null with a reason, never zero", () => {
    expect(resolveCost({}, table)).toEqual({
      cost: null,
      source: null,
      reason: "no token breakdown",
    })
    expect(resolveCost({ cost: 0 }, table)).toEqual({
      cost: null,
      source: null,
      reason: "no token breakdown",
    })
    expect(
      resolveCost({ sessionModel: "opencode-go/deepseek-v4.1-flash" }, table),
    ).toEqual({
      cost: null,
      source: null,
      reason: "no token breakdown",
    })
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

describe("normalised model identity", () => {
  test("matches across provider prefixes, case, date and version decoration", () => {
    const parsed = ratesFromCatalog([
      {
        providerID: "claude-agent",
        id: "CLAUDE-HAIKU-4-5-20251001",
        name: "Haiku 4.5",
        cost: [],
      },
      {
        providerID: "amazon-bedrock",
        id: "global.anthropic.claude-haiku-4-5-v1:0",
        name: "Claude Haiku 4.5 (Global)",
        cost: [{ input: 0.8, output: 4, cache: { read: 0.08, write: 1 } }],
      },
    ])
    expect(parsed.get("claude-agent/CLAUDE-HAIKU-4-5-20251001")?.listPriceFrom).toBe(
      "amazon-bedrock/global.anthropic.claude-haiku-4-5-v1:0",
    )
  })

  test("treats an id and its display name as the same identity", () => {
    const parsed = ratesFromCatalog([
      { providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] },
      {
        providerID: "amazon-bedrock",
        id: "azure.anthropic.claude-fable-5-2@default",
        name: "Claude Fable 5.2 (Global)",
        cost: [{ input: 8, output: 40, cache: { read: 0.2, write: 10 } }],
      },
    ])
    expect(parsed.get("claude-agent/fable")?.listPriceFrom).toBe(
      "amazon-bedrock/azure.anthropic.claude-fable-5-2@default",
    )
  })

  test("normalises ids and names to one stable key", () => {
    expect(normalizeModelID("global.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(
      "haiku 4 5",
    )
    expect(normalizeModelName("Claude Haiku 4.5 (Global)")).toBe("haiku 4 5")
    expect(normalizeModelID("moonshotai/kimi-k3.1-pro")).toBe("kimi k3 1 pro")
    expect(normalizeModelName("Kimi K3.1 Pro")).toBe("kimi k3 1 pro")
    expect(normalizeModelID("openai/gpt-4o-2024-08-06")).toBe("gpt 4o")
    expect(normalizeModelID("azure.anthropic.claude-fable-5-2@default")).toBe(
      "fable 5 2",
    )
  })

  test("never matches different versions, tiers or families", () => {
    const parsed = ratesFromCatalog([
      { providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] },
      {
        providerID: "inference-net",
        id: "claude-fable-5",
        name: "claude-fable-5",
        cost: [{ input: 10, output: 50 }],
      },
      { providerID: "p", id: "gpt-6.2-astra", name: "GPT-6.2 Astra", cost: [] },
      {
        providerID: "q",
        id: "gpt-6.2-astra-ultrafast",
        name: "GPT-6.2 Astra Ultrafast",
        cost: [{ input: 20, output: 100 }],
      },
      { providerID: "claude-agent", id: "opus", name: "Opus 5.5", cost: [] },
      {
        providerID: "r",
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        cost: [{ input: 15, output: 75 }],
      },
      { providerID: "p", id: "deepseek-v4.1-flash", cost: [] },
      {
        providerID: "q",
        id: "deepseek-v4.1-flash-1017",
        name: "DeepSeek V4.1 Flash 1017",
        cost: [{ input: 0.08, output: 0.635 }],
      },
    ])
    expect(parsed.has("claude-agent/fable")).toBe(false)
    expect(parsed.has("p/gpt-6.2-astra")).toBe(false)
    expect(parsed.has("claude-agent/opus")).toBe(false)
    expect(parsed.has("p/deepseek-v4.1-flash")).toBe(false)
  })
})

describe("loadRates saved catalog snapshot", () => {
  const budgetCatalog = [
    { providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] },
    {
      providerID: "amazon-bedrock",
      id: "global.anthropic.claude-fable-5-2",
      name: "Claude Fable 5.2 (Global)",
      cost: [{ input: 8, output: 40, cache: { read: 0.2, write: 10 } }],
    },
  ]

  test("a read-only load reads the snapshot but never writes one", async () => {
    const storage = memoryStorage()
    const ctx = fakeContextWithStorage(async () => ({ data: budgetCatalog }), storage)
    const parsed = await loadRates(ctx)
    expect(parsed.has("claude-agent/fable")).toBe(true)
    expect(storage.data.has(CATALOG_SNAPSHOT_KEY)).toBe(false)
  })

  test("persists a snapshot, falls back to it, and labels the estimate saved", async () => {
    const storage = memoryStorage()
    let live: unknown[] = budgetCatalog
    const ctx = fakeContextWithStorage(async () => ({ data: live }), storage)
    const start = Date.now()
    try {
      const first = await loadRates(ctx, RATES_TIMEOUT_MS, { persistSnapshot: true })
      expect(first.get("claude-agent/fable")?.listPriceFrom).toBe(
        "amazon-bedrock/global.anthropic.claude-fable-5-2",
      )
      expect(storage.data.get(CATALOG_SNAPSHOT_KEY)).toBeTruthy()

      // After a restart the live catalog loses the priced copy but keeps the
      // unpriced subscription model.
      live = [{ providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] }]
      setSystemTime(new Date(start + RATES_TTL_MS + 1))
      const second = await loadRates(ctx)
      const borrowed = second.get("claude-agent/fable")
      expect(borrowed?.savedCatalog).toBe(true)
      expect(borrowed?.listPriceFrom).toBe(
        "amazon-bedrock/global.anthropic.claude-fable-5-2",
      )

      const resolved = resolveCost(
        {
          cost: 0,
          sessionModel: "claude-agent/fable#medium",
          usage: usage({ input: 1_000_000, output: 500_000 }),
        },
        second,
      )
      expect(resolved.cost).toBeCloseTo(28, 10)
      expect(resolved.basis).toBe("list-price")
      expect(resolved.savedCatalog).toBe(true)
      expect(costLabel(resolved)).toBe("estimated (list price, saved catalog)")
    } finally {
      setSystemTime()
    }
  })

  test("a live price always wins over a saved one", async () => {
    const storage = memoryStorage()
    let live: unknown[] = budgetCatalog
    const ctx = fakeContextWithStorage(async () => ({ data: live }), storage)
    const start = Date.now()
    try {
      await loadRates(ctx, RATES_TIMEOUT_MS, { persistSnapshot: true })
      live = [
        {
          providerID: "claude-agent",
          id: "fable",
          name: "Fable 5.2",
          cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0 } }],
        },
      ]
      setSystemTime(new Date(start + RATES_TTL_MS + 1))
      const parsed = await loadRates(ctx)
      expect(parsed.get("claude-agent/fable")).toEqual({
        input: 1,
        output: 2,
        cacheRead: 0.1,
        cacheWrite: 0,
      })
      expect(parsed.get("claude-agent/fable")?.savedCatalog).toBeUndefined()
    } finally {
      setSystemTime()
    }
  })

  test("labels an own-price snapshot estimate as a saved catalog price", async () => {
    const storage = memoryStorage()
    let live: unknown[] = [
      {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        cost: [{ input: 0.15, output: 0.6 }],
      },
    ]
    const ctx = fakeContextWithStorage(async () => ({ data: live }), storage)
    const start = Date.now()
    try {
      await loadRates(ctx, RATES_TIMEOUT_MS, { persistSnapshot: true })
      live = []
      setSystemTime(new Date(start + RATES_TTL_MS + 1))
      const parsed = await loadRates(ctx)
      const resolved = resolveCost(
        {
          cost: 0,
          sessionModel: "opencode-go/deepseek-v4.1-flash",
          usage: usage({ input: 1_000_000 }),
        },
        parsed,
      )
      expect(resolved.cost).toBeCloseTo(0.15, 10)
      expect(resolved.savedCatalog).toBe(true)
      expect(resolved.basis).toBeUndefined()
      expect(costLabel(resolved)).toBe("estimated (saved catalog)")
    } finally {
      setSystemTime()
    }
  })

  test("retries a price-less catalog after the short negative TTL", async () => {
    let live: unknown[] = [
      { providerID: "claude-agent", id: "fable", name: "Fable 5.2", cost: [] },
    ]
    const ctx = fakeContext(async () => ({ data: live }))
    const start = Date.now()
    try {
      expect((await loadRates(ctx)).size).toBe(0)
      live = budgetCatalog
      // Well before the full catalog TTL: the negative result must have expired.
      expect(RATES_NEGATIVE_TTL_MS).toBeLessThan(RATES_TTL_MS)
      setSystemTime(new Date(start + RATES_NEGATIVE_TTL_MS + 1))
      const refreshed = await loadRates(ctx)
      expect(refreshed.get("claude-agent/fable")?.listPriceFrom).toBe(
        "amazon-bedrock/global.anthropic.claude-fable-5-2",
      )
    } finally {
      setSystemTime()
    }
  })

  test("tolerates corrupt, missing and throwing snapshots", async () => {
    const corrupt = memoryStorage({
      version: 1,
      savedAt: 1,
      models: [
        null,
        { key: "", rates: { input: 1 } },
        { key: "p/bad", rates: { input: -1, output: Number.NaN } },
        { key: "p/good", rates: { input: 1, output: 2, savedCatalog: true } },
      ],
    })
    const withCorrupt = fakeContextWithStorage(async () => ({ data: [] }), corrupt)
    const parsed = await loadRates(withCorrupt)
    expect([...parsed.keys()]).toEqual(["p/good"])
    expect(parsed.get("p/good")).toEqual({ input: 1, output: 2, savedCatalog: true })

    const missing = fakeContextWithStorage(async () => ({ data: [] }), memoryStorage())
    expect((await loadRates(missing)).size).toBe(0)

    const throwing = {
      get: async () => {
        throw new Error("storage down")
      },
      set: async () => undefined,
      remove: async () => undefined,
    }
    const withThrowing = {
      model: { list: async () => ({ data: [] }) },
      storage: throwing,
    } as unknown as OrcaContext
    expect((await loadRates(withThrowing)).size).toBe(0)
  })

  test("bounds the persisted snapshot", async () => {
    const storage = memoryStorage()
    const live = Array.from({ length: CATALOG_SNAPSHOT_MAX_MODELS + 25 }, (_, index) => ({
      providerID: "p",
      id: `model-${index}`,
      cost: [{ input: 1, output: 2 }],
    }))
    const ctx = fakeContextWithStorage(async () => ({ data: live }), storage)
    await loadRates(ctx, RATES_TIMEOUT_MS, { persistSnapshot: true })
    const saved = storage.data.get(CATALOG_SNAPSHOT_KEY) as {
      models: Array<{ rates: ModelRates }>
    }
    expect(saved.models.length).toBe(CATALOG_SNAPSHOT_MAX_MODELS)
    expect(saved.models[0]?.rates.savedCatalog).toBeUndefined()
  })

  test("stays unknown with a reason when neither live prices nor a snapshot exist", async () => {
    const ctx = fakeContextWithStorage(async () => ({ data: [] }), memoryStorage())
    const parsed = await loadRates(ctx)
    const resolved = resolveCost(
      { cost: 0, sessionModel: "claude-agent/fable", usage: usage({ input: 1 }) },
      parsed,
    )
    expect(resolved).toEqual({
      cost: null,
      source: null,
      reason: "host catalog unavailable",
    })
    expect(resolved.cost).not.toBe(0)
  })
})
