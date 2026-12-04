import { describe, expect, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  aggregateUsage,
  buildFinalUsage,
  formatCoordinatorUsage,
  formatTokens,
  formatWorkerUsage,
  readCoordinatorUsage,
  resolveCoordinatorCost,
} from "../src/orca/final-usage.ts"
import type { ModelRates } from "../src/orca/pricing.ts"
import type { Order, TokenBreakdown } from "../src/orca/types.ts"

const rates = new Map<string, ModelRates>([
  [
    "opencode-go/deepseek-v4.1-flash",
    { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
  ],
])

const zero: TokenBreakdown = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
}

function order(overrides: Partial<Order> = {}): Order {
  return {
    id: "W1",
    goal: "work",
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: "do it",
    stage: "verified",
    createdAt: 1,
    ...overrides,
  }
}

function line(orders: Order[], modelRates: ReadonlyMap<string, ModelRates> = rates): string {
  return formatWorkerUsage(aggregateUsage(orders, modelRates))
}

describe("aggregateUsage and formatWorkerUsage", () => {
  test("formats a fully known mission on one compact line", () => {
    const orders = [
      order({
        usage: {
          input: 1_200_000,
          output: 300_000,
          reasoning: 10_000,
          cacheRead: 48_600_000,
          cacheWrite: 0,
        },
        cost: 3.42,
      }),
      ...Array.from({ length: 4 }, (_, index) =>
        order({ id: `W${index + 2}`, usage: zero, cost: 0 }),
      ),
    ]
    expect(line(orders)).toBe(
      "Usage (5 workers): input 1.2M · output 310k · cache read 48.6M · cost $3.42",
    )
  })

  test("marks a mission partial and counts every unknown breakdown", () => {
    const orders = [
      order({ usage: { ...zero, input: 1_000 }, cost: 0.05 }),
      order({ id: "W2", tokens: 500 }),
    ]
    expect(line(orders)).toBe(
      "Usage (2 workers, 1 unknown, partial): input 1k · output 0 · cost $0.05 partial",
    )
  })

  test("all-unknown usage never renders a fabricated zero", () => {
    const result = line([order({ tokens: 900 }), order({ id: "W2", tokens: 1_200 })])
    expect(result).toBe("Usage (2 workers, 2 unknown, partial): cost unknown")
    expect(result).not.toContain("input 0")
    expect(result).not.toContain("output 0")
  })

  test("labels an estimate when a host zero hides real spend", () => {
    const orders = [
      order({
        sessionModel: "opencode-go/deepseek-v4.1-flash",
        usage: { ...zero, input: 1_000_000, output: 500_000 },
        cost: 0,
      }),
    ]
    expect(line(orders)).toBe(
      "Usage (1 worker): input 1M · output 500k · cost $2.00 (estimated)",
    )
  })

  test("labels a worker figure that used a borrowed list price", () => {
    const listPrice = new Map<string, ModelRates>([
      [
        "claude-agent/fable",
        {
          input: 8,
          output: 40,
          cacheRead: 0.2,
          cacheWrite: 10,
          listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
        },
      ],
    ])
    const orders = [
      order({
        sessionModel: "claude-agent/fable#medium",
        usage: { ...zero, input: 1_000_000, output: 500_000 },
        cost: 0,
      }),
    ]
    const totals = aggregateUsage(orders, listPrice)
    expect(totals.costEstimated).toBe(true)
    expect(totals.costListPrice).toBe(true)
    expect(formatWorkerUsage(totals)).toBe(
      "Usage (1 worker): input 1M · output 500k · cost $28.00 estimated (list price)",
    )
  })

  test("keeps a real zero distinct from unknown", () => {
    const zeroCost = line([order({ usage: zero, cost: 0 })])
    expect(zeroCost).toBe("Usage (1 worker): input 0 · output 0 · cost $0.00")

    const unknownCost = line([order({ usage: zero })])
    expect(unknownCost).toBe("Usage (1 worker): input 0 · output 0 · cost unknown")
  })

  test("shows cache write only when it is non-zero", () => {
    expect(line([order({ usage: { ...zero, cacheWrite: 0 }, cost: 0 })])).not.toContain(
      "cache write",
    )
    expect(
      line([order({ usage: { ...zero, cacheWrite: 2_000, cacheRead: 1_500 }, cost: 0 })]),
    ).toContain("cache read 1.5k · cache write 2k")
  })

  test("a legacy total-only order counts as an unknown breakdown", () => {
    const totals = aggregateUsage([order({ tokens: 10_000 })], rates)
    expect(totals.knownBreakdowns).toBe(0)
    expect(totals.unknownBreakdowns).toBe(1)
    expect(formatWorkerUsage(totals)).toBe(
      "Usage (1 worker, 1 unknown, partial): cost unknown",
    )
  })

  test("no orders is truthful rather than zero-filled", () => {
    expect(line([])).toBe("Usage: no workers")
  })

  test("formats large token counts compactly", () => {
    expect(formatTokens(940)).toBe("940")
    expect(formatTokens(12_300)).toBe("12.3k")
    expect(formatTokens(1_200_000)).toBe("1.2M")
    expect(formatTokens(3_400_000_000)).toBe("3.4B")
  })
})

describe("formatCoordinatorUsage", () => {
  test("is present and labelled with the coordinator's own figures", () => {
    expect(
      formatCoordinatorUsage(
        {
          usage: { ...zero, input: 1_000, output: 400, reasoning: 100, cacheRead: 2_000 },
          cost: 0.5,
        },
        rates,
      ),
    ).toBe("Coordinator: input 1k · output 500 · cache read 2k · cost $0.50")
  })

  test("labels a coordinator estimate and degrades to unknown", () => {
    expect(
      formatCoordinatorUsage(
        {
          model: "opencode-go/deepseek-v4.1-flash",
          usage: { ...zero, input: 1_000_000 },
          cost: 0,
        },
        rates,
      ),
    ).toContain("cost $1.00 (estimated)")
    expect(formatCoordinatorUsage(undefined, rates)).toBe("Coordinator: unknown")
    expect(formatCoordinatorUsage({}, rates)).toBe(
      "Coordinator: cost unknown (no token breakdown)",
    )
  })

  test("prints a list price and the real coordinator example end to end", () => {
    const listPrice = new Map<string, ModelRates>([
      [
        "claude-agent/fable",
        {
          input: 8,
          output: 40,
          cacheRead: 0.2,
          cacheWrite: 10,
          listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
        },
      ],
    ])
    const usage: TokenBreakdown = {
      input: 70,
      output: 16_835,
      reasoning: 3_134,
      cacheRead: 1_788_558,
      cacheWrite: 97_652,
    }
    const resolved = resolveCoordinatorCost(
      {
        model: "claude-agent/fable#medium",
        tokens: 70 + 16_835 + 3_134 + 1_788_558 + 97_652,
        usage,
        cost: 0,
      },
      listPrice,
    )
    expect(resolved).toEqual({
      model: "claude-agent/fable#medium",
      usage,
      cost: 2.1335516,
      costSource: "estimated",
      costBasis: "list-price",
      ratesFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
      costReason: null,
    })
    expect(
      formatCoordinatorUsage(
        {
          model: "claude-agent/fable#medium",
          tokens: 70 + 16_835 + 3_134 + 1_788_558 + 97_652,
          usage,
          cost: 0,
        },
        listPrice,
      ),
    ).toBe(
      "Coordinator: input 70 · output 20k · cache read 1.8M · cache write 97.7k · cost $2.13 estimated (list price)",
    )
  })

  test("prints the reason when the coordinator figure stays unknown", () => {
    expect(
      formatCoordinatorUsage(
        {
          model: "claude-agent/fable",
          usage: { ...zero, input: 1 },
          cost: 0,
        },
        rates,
      ),
    ).toBe(
      "Coordinator: input 1 · output 0 · cost unknown (no price for claude-agent/fable in the host catalog)",
    )
  })

  test("resolveCoordinatorCost gives an unreadable session a reason and nulls", () => {
    expect(resolveCoordinatorCost(undefined, rates)).toEqual({
      model: null,
      usage: null,
      cost: null,
      costSource: null,
      costBasis: null,
      ratesFrom: null,
      costReason: "coordinator session unreadable",
    })
  })
})

describe("readCoordinatorUsage", () => {
  test("returns undefined for a hung session.get within the deadline", async () => {
    const ctx = {
      session: { get: () => new Promise(() => undefined) },
    } as unknown as OrcaContext
    const started = Date.now()
    await expect(readCoordinatorUsage(ctx, "ses_coord", 50)).resolves.toBeUndefined()
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("returns undefined for a failing or malformed session.get", async () => {
    const failing = {
      session: {
        get: async () => {
          throw new Error("host down")
        },
      },
    } as unknown as OrcaContext
    await expect(readCoordinatorUsage(failing, "ses_coord")).resolves.toBeUndefined()

    const malformed = {
      session: { get: async () => ({ id: "ses_coord" }) },
    } as unknown as OrcaContext
    await expect(readCoordinatorUsage(malformed, "ses_coord")).resolves.toBeUndefined()
  })
})

describe("buildFinalUsage", () => {
  test("sums only runs rooted at the coordinator and labels the coordinator", async () => {
    const ctx = {
      session: {
        get: async () => ({
          id: "ses_coord",
          tokens: {
            input: 500,
            output: 100,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 0.25,
        }),
      },
      model: { list: async () => ({ data: [] }) },
    } as unknown as OrcaContext

    const text = await buildFinalUsage({
      ctx,
      coordinatorSessionID: "ses_coord",
      ledger: {
        list: async (root: string) =>
          [
            {
              id: "run_own",
              rootSessionID: root,
              orders: [order({ usage: { ...zero, input: 1_000 }, cost: 0.1 })],
            },
            {
              id: "run_foreign",
              rootSessionID: "ses_someone_else",
              orders: [order({ id: "foreign", usage: { ...zero, input: 9_000_000 }, cost: 9 })],
            },
          ] as any,
      },
    })

    expect(text).toBe(
      [
        "Usage (1 worker): input 1k · output 0 · cost $0.10",
        "Coordinator: input 500 · output 100 · cost $0.25",
      ].join("\n"),
    )
  })

  test("no ledger and no orders still produces truthful lines", async () => {
    const ctx = { session: {} } as unknown as OrcaContext
    expect(
      await buildFinalUsage({ ctx, coordinatorSessionID: "ses_coord" }),
    ).toBe("Usage: unknown\nCoordinator: unknown")

    const withLedger = await buildFinalUsage({
      ctx,
      coordinatorSessionID: "ses_coord",
      ledger: { list: async () => [] },
    })
    expect(withLedger).toBe("Usage: no workers\nCoordinator: unknown")
  })

  test("a hung ledger is abandoned at the overall deadline as Usage: unknown", async () => {
    const ctx = { session: {} } as unknown as OrcaContext
    const started = Date.now()
    const text = await buildFinalUsage({
      ctx,
      coordinatorSessionID: "ses_coord",
      ledger: { list: () => new Promise<any[]>(() => undefined) },
      budgetMs: 60,
    })
    expect(Date.now() - started).toBeLessThan(500)
    expect(text).toBe("Usage: unknown\nCoordinator: unknown")
  })

  test("a rejecting ledger degrades to Usage: unknown", async () => {
    const ctx = { session: {} } as unknown as OrcaContext
    const text = await buildFinalUsage({
      ctx,
      coordinatorSessionID: "ses_coord",
      ledger: {
        list: async (): Promise<any[]> => {
          throw new Error("ledger offline")
        },
      },
    })
    expect(text).toBe("Usage: unknown\nCoordinator: unknown")
  })

  test("reads the coordinator session exactly once", async () => {
    let gets = 0
    const ctx = {
      session: {
        get: async () => {
          gets += 1
          return { id: "ses_coord" }
        },
      },
    } as unknown as OrcaContext
    await buildFinalUsage({
      ctx,
      coordinatorSessionID: "ses_coord",
      ledger: { list: async () => [] },
    })
    expect(gets).toBe(1)
  })
})

describe("host-reported costs and saved catalog labels", () => {
  const borrowed = new Map<string, ModelRates>([
    [
      "claude-agent/fable",
      {
        input: 8,
        output: 40,
        cacheRead: 0.2,
        cacheWrite: 10,
        listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
      },
    ],
  ])

  test("a host-reported non-zero cost is never relabelled as an estimate", () => {
    const orders = [
      order({
        sessionModel: "claude-agent/fable#medium",
        usage: { ...zero, input: 1_000_000, output: 500_000 },
        cost: 0.37,
      }),
    ]
    expect(line(orders, borrowed)).toBe(
      "Usage (1 worker): input 1M · output 500k · cost $0.37",
    )
  })

  test("an inference-net host cost is a plain host figure with no label", () => {
    const hostRates = new Map<string, ModelRates>([
      ["inference-net/claude-fable-5", { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 }],
    ])
    const session = {
      model: "inference-net/claude-fable-5",
      usage: { ...zero, input: 1_000, output: 100 },
      cost: 0.42,
    }
    expect(formatCoordinatorUsage(session, hostRates)).toBe(
      "Coordinator: input 1k · output 100 · cost $0.42",
    )
    const resolved = resolveCoordinatorCost(session, hostRates)
    expect(resolved.costSource).toBe("host")
    expect(resolved.costBasis).toBeNull()
    expect(resolved.costSavedCatalog).toBeUndefined()
  })

  test("a subscription host zero with spend is unknown, never $0.00, without a price", () => {
    const session = {
      model: "claude-agent/fable",
      usage: { ...zero, input: 1 },
      cost: 0,
    }
    expect(formatCoordinatorUsage(session, new Map())).toBe(
      "Coordinator: input 1 · output 0 · cost unknown (host catalog unavailable)",
    )
    const orders = [
      order({ sessionModel: "claude-agent/fable", usage: { ...zero, input: 1 }, cost: 0 }),
    ]
    expect(line(orders, new Map())).toBe(
      "Usage (1 worker): input 1 · output 0 · cost unknown",
    )
    expect(line(orders, new Map())).not.toContain("$0.00")
  })

  test("labels a saved-snapshot list price on the worker and coordinator lines", () => {
    const saved = new Map<string, ModelRates>([
      [
        "claude-agent/fable",
        {
          input: 8,
          output: 40,
          cacheRead: 0.2,
          cacheWrite: 0,
          listPriceFrom: "amazon-bedrock/global.anthropic.claude-fable-5-2",
          savedCatalog: true,
        },
      ],
    ])
    const orders = [
      order({
        sessionModel: "claude-agent/fable#medium",
        usage: { ...zero, input: 1_000_000, output: 500_000 },
        cost: 0,
      }),
    ]
    expect(line(orders, saved)).toBe(
      "Usage (1 worker): input 1M · output 500k · cost $28.00 estimated (list price, saved catalog)",
    )
    const session = {
      model: "claude-agent/fable",
      usage: { ...zero, input: 1_000_000 },
      cost: 0,
    }
    expect(formatCoordinatorUsage(session, saved)).toBe(
      "Coordinator: input 1M · output 0 · cost $8.00 estimated (list price, saved catalog)",
    )
    expect(resolveCoordinatorCost(session, saved).costSavedCatalog).toBe(true)
  })

  test("labels a saved own-provider price as a saved catalog estimate", () => {
    const saved = new Map<string, ModelRates>([
      ["opencode-go/deepseek-v4.1-flash", { ...rates.get("opencode-go/deepseek-v4.1-flash")!, savedCatalog: true }],
    ])
    const session = {
      model: "opencode-go/deepseek-v4.1-flash",
      usage: { ...zero, input: 1_000_000 },
      cost: 0,
    }
    expect(formatCoordinatorUsage(session, saved)).toBe(
      "Coordinator: input 1M · output 0 · cost $1.00 estimated (saved catalog)",
    )
  })
})
