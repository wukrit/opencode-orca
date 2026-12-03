import { beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  CONTEXT_ENTRY_KEY,
  LEGACY_CONTEXT_PREFIX,
  MAX_MODEL_CONTEXT_CHARS,
  MAX_MODEL_CONTEXT_RUNS,
  MAX_TRACKED_CONTEXT_RUNS,
  resetSummaryRetention,
  runSummaryText,
  summaryRetentionState,
  syncRunSummary,
  warmRunContext,
} from "../src/orca/summary.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import type { Decision, Order, Run, Stage } from "../src/orca/types.ts"

function makeOrder(stage: Stage, id = "W1"): Order {
  return {
    id,
    goal: `goal ${id}`,
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: `do ${id}`,
    stage,
    createdAt: 0,
  }
}

function makeDecision(question: string, status: Decision["status"] = "open"): Decision {
  return { id: `d_${question.length}`, question, options: ["yes", "no"], status, at: 0 }
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_x",
    rootSessionID: "root_session",
    createdAt: 0,
    updatedAt: 0,
    revision: 1,
    orders: [],
    decisions: [],
    notified: {},
    ...overrides,
  }
}

describe("runSummaryText", () => {
  test("counts stages and pluralizes orders", () => {
    const text = runSummaryText(
      makeRun({
        orders: [makeOrder("running", "W1"), makeOrder("returned", "W2"), makeOrder("verified", "W3")],
      }),
    )

    expect(text).toContain("Orca run run_x: 3 orders (1 running, 1 unverified, 1 verified earlier)")
    expect(text).toContain("Re-read the orca skill after compaction.")
  })

  test("reports a reviewed report-only order as reviewed, not unverified", () => {
    const reviewed = makeOrder("returned", "R1")
    reviewed.agent = "orca-reviewer"
    reviewed.verify = {
      verdict: "reviewed",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: [],
      at: 1,
    }

    const text = runSummaryText(makeRun({ orders: [reviewed] }))

    expect(text).toContain("Orca run run_x: 1 order (1 reviewed)")
    expect(text).not.toContain("unverified")
  })

  test("uses the singular for one order and handles zero", () => {
    expect(runSummaryText(makeRun({ orders: [makeOrder("verified")] }))).toContain(
      "Orca run run_x: 1 order (1 verified earlier)",
    )
    expect(runSummaryText(makeRun())).toContain("Orca run run_x: 0 orders")
  })

  test("names failed and needs-input stages the way the user reads them", () => {
    const text = runSummaryText(
      makeRun({
        orders: [makeOrder("returned", "W1"), makeOrder("failed", "W2"), makeOrder("needs-input", "W3")],
      }),
    )

    expect(text).toContain("1 unverified, 1 failed, 1 needs input")
    expect(text).not.toContain("returned")
    expect(text).not.toContain("needs-input")
  })

  test("adds the first open decision and ignores answered ones", () => {
    const text = runSummaryText(
      makeRun({
        orders: [makeOrder("running")],
        decisions: [makeDecision("Ship it?", "answered"), makeDecision("Which approach should I take?")],
      }),
    )

    expect(text).toContain("1 open decision: Which approach should I take?")
    expect(text).not.toContain("Ship it?")
  })

  test("truncates a long decision question without cutting the closing instruction", () => {
    const question = "a".repeat(120)
    const text = runSummaryText(
      makeRun({ orders: [makeOrder("running")], decisions: [makeDecision(question)] }),
    )

    expect(text).toContain("1 open decision: ")
    expect(text).not.toContain(question)
    expect(text.endsWith("Re-read the orca skill after compaction.")).toBe(true)
    expect(text.length).toBeLessThanOrEqual(240)

    const asked = text.slice(text.indexOf("1 open decision: ") + "1 open decision: ".length, text.indexOf(". Re-read"))
    expect(asked.length).toBeLessThanOrEqual(80)
    expect(asked.endsWith("…")).toBe(true)
  })

  test("names the first failed check as the issue", () => {
    const failed = makeOrder("failed")
    failed.verify = {
      verdict: "failed",
      reasons: [],
      checks: [
        { name: "bun test", passed: false, outputTail: "" },
        { name: "bunx tsc --noEmit", passed: false, outputTail: "" },
      ],
      attributed: [],
      unattributed: [],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [failed] }))
    expect(text).toContain("issue: bun test")
    expect(text).not.toContain("bunx tsc")
    expect(text.indexOf("issue:")).toBeGreaterThan(text.indexOf("1 failed"))
    expect(text.endsWith("Re-read the orca skill after compaction.")).toBe(true)
  })

  test("falls back to the first verification reason", () => {
    const unverified = makeOrder("returned")
    unverified.verify = {
      verdict: "unverified",
      reasons: ["tree changed outside declared files", "no VCS evidence"],
      checks: [],
      attributed: [],
      unattributed: [],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [unverified] }))
    expect(text).toContain("issue: tree changed outside declared files")
    expect(text).not.toContain("no VCS evidence")
  })

  test("does not treat an incomplete check as an issue", () => {
    const pending = makeOrder("returned")
    pending.verify = {
      verdict: "unverified",
      reasons: [],
      checks: [{ name: "slow check", passed: false, incomplete: true, outputTail: "" }],
      attributed: [],
      unattributed: [],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [pending] }))
    expect(text).not.toContain("issue:")
  })

  test("has no issue when every check passed", () => {
    const clean = makeOrder("verified")
    clean.verify = {
      verdict: "verified",
      reasons: [],
      checks: [{ name: "bun test", passed: true, outputTail: "" }],
      attributed: [],
      unattributed: [],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [clean] }))
    expect(text).toContain("1 verified earlier")
    expect(text).not.toContain("issue:")
  })

  test("truncates a long issue and keeps the closing instruction", () => {
    const failed = makeOrder("failed")
    failed.verify = {
      verdict: "failed",
      reasons: [],
      checks: [{ name: "x".repeat(120), passed: false, outputTail: "" }],
      attributed: [],
      unattributed: [],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [failed] }))
    expect(text).toContain("issue: ")
    expect(text).not.toContain("x".repeat(120))
    expect(text.length).toBeLessThanOrEqual(240)
    expect(text.endsWith("Re-read the orca skill after compaction.")).toBe(true)
  })

  test("counts distinct unattributed paths across orders", () => {
    const first = makeOrder("returned", "W1")
    first.verify = {
      verdict: "unverified",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: ["src/a.ts", "src/b.ts"],
      at: 0,
    }
    const second = makeOrder("returned", "W2")
    second.verify = {
      verdict: "unverified",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: ["src/b.ts", "src/c.ts"],
      at: 0,
    }

    const text = runSummaryText(makeRun({ orders: [first, second] }))
    expect(text).toContain("unattributed changes: 3")
  })

  test("never leaks child session ids, timestamps, cost, or files", () => {
    const order = makeOrder("verified")
    order.childSessionID = "ses_secret"
    order.cost = 1.25
    order.files = ["src/private.ts"]
    order.createdAt = 123456789

    const text = runSummaryText(makeRun({ orders: [order] }))

    expect(text).not.toContain("ses_secret")
    expect(text).not.toContain("src/private.ts")
    expect(text).not.toContain("123456789")
    expect(text).not.toContain("1.25")
  })
})

type EntryInput = { sessionID: string; key: string; value: unknown }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface HarnessOptions {
  entries?: Map<string, unknown>
  storage?: Map<string, unknown>
  list?: boolean
  remove?: boolean
  putDelayMs?: number
}

interface Harness {
  ctx: OrcaContext
  entries: Map<string, unknown>
  storage: Map<string, unknown>
  writes: EntryInput[]
  removals: EntryInput[]
  listCalls: string[]
  storageSets: string[]
  /** Mutable knobs for failure and latency tests. */
  control: {
    failPut: boolean
    failPutTimes: number
    failRemove: boolean
    putDelayMs: number
  }
  stats: { inFlight: number; maxInFlight: number; putAttempts: number }
}

function createHarness(options: HarnessOptions = {}): Harness {
  const entries = options.entries ?? new Map<string, unknown>()
  const storage = options.storage ?? new Map<string, unknown>()
  const writes: EntryInput[] = []
  const removals: EntryInput[] = []
  const listCalls: string[] = []
  const storageSets: string[] = []
  const control = {
    failPut: false,
    failPutTimes: 0,
    failRemove: false,
    putDelayMs: options.putDelayMs ?? 0,
  }
  const stats = { inFlight: 0, maxInFlight: 0, putAttempts: 0 }

  const entry: Record<string, unknown> = {
    async put(input: EntryInput) {
      stats.putAttempts += 1
      stats.inFlight += 1
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
      try {
        if (control.putDelayMs > 0) await sleep(control.putDelayMs)
        if (control.failPut || stats.putAttempts <= control.failPutTimes) {
          throw new Error("storage exploded")
        }
        writes.push(input)
        entries.set(input.key, input.value)
      } finally {
        stats.inFlight -= 1
      }
    },
  }

  if (options.list !== false) {
    entry.list = async (input: { sessionID: string }) => {
      listCalls.push(input.sessionID)
      return [...entries.entries()].map(([key, value]) => ({ key, value }))
    }
  }

  if (options.remove !== false) {
    entry.remove = async (input: EntryInput) => {
      if (control.failRemove) throw new Error("remove exploded")
      removals.push(input)
      entries.delete(input.key)
    }
  }

  const ctx = {
    storage: {
      async get(key: string) {
        return storage.get(key)
      },
      async set(key: string, value: unknown) {
        storageSets.push(key)
        storage.set(key, value)
      },
      async remove(key: string) {
        storage.delete(key)
      },
    },
    session: {
      instructions: {
        entry,
      },
    },
  } as unknown as OrcaContext

  return { ctx, entries, storage, writes, removals, listCalls, storageSets, control, stats }
}

function contextText(harness: Harness): string {
  const value = harness.entries.get(CONTEXT_ENTRY_KEY)
  return typeof value === "string" ? value : ""
}

function digestLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("- "))
}

function storedContext(harness: Harness): any {
  const key = [...harness.storage.keys()].find((candidate) =>
    candidate.startsWith("orca/context/"),
  )
  if (key === undefined) return undefined
  return harness.storage.get(key)
}

describe("syncRunSummary bounded root context", () => {
  beforeEach(() => {
    resetSummaryRetention()
  })

  test("writes one root-scoped entry instead of one key per run", async () => {
    const harness = createHarness()
    const first = makeRun({
      id: "run_keys_a",
      rootSessionID: "root_keys",
      revision: 1,
      updatedAt: 1,
      orders: [makeOrder("running")],
    })
    first.orders[0]!.childSessionID = "ses_secret"
    first.orders[0]!.files = ["src/private.ts"]
    first.orders[0]!.cost = 1.25
    const second = makeRun({
      id: "run_keys_b",
      rootSessionID: "root_keys",
      revision: 1,
      updatedAt: 2,
      orders: [makeOrder("verified")],
    })

    await syncRunSummary(harness.ctx, first)
    await syncRunSummary(harness.ctx, second)

    expect(harness.writes.map((call) => call.key)).toEqual([
      CONTEXT_ENTRY_KEY,
      CONTEXT_ENTRY_KEY,
    ])
    expect(harness.entries.has(`${LEGACY_CONTEXT_PREFIX}${first.id}`)).toBe(false)

    const text = contextText(harness)
    expect(text).toContain("run_keys_a")
    expect(text).toContain("run_keys_b")
    expect(text.length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_CHARS)
    expect(digestLines(text).length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_RUNS)
    expect(text).not.toContain("ses_secret")
    expect(text).not.toContain("src/private.ts")
    expect(text).not.toContain("1.25")
  })

  test("migrates old per-run entries and leaves every other instruction alone", async () => {
    const oldText = `Orca run run_old: 2 orders (1 running, 1 verified earlier); 1 open decision: Keep the old plan? Re-read the orca skill after compaction.`
    const ledgerRun = { id: "run_old", rootSessionID: "root_legacy", orders: [] }
    const harness = createHarness({
      entries: new Map<string, unknown>([
        [`${LEGACY_CONTEXT_PREFIX}run_old`, oldText],
        [`${LEGACY_CONTEXT_PREFIX}run_answered`, `Orca run run_answered: 1 order (1 verified earlier). Re-read the orca skill after compaction.`],
        ["user.notes", "keep this instruction"],
        ["orca.runner.note", "keep this one too"],
        ["orca.run", "not a per-run key"],
      ]),
      storage: new Map<string, unknown>([
        ["orca/run/run_old", ledgerRun],
        ["orca/index/root_legacy", ["run_old"]],
      ]),
    })

    await syncRunSummary(
      harness.ctx,
      makeRun({
        id: "run_new",
        rootSessionID: "root_legacy",
        revision: 1,
        updatedAt: 3,
        orders: [makeOrder("running")],
      }),
    )

    const text = contextText(harness)
    expect(text).toContain("run_old")
    expect(text).toContain("Keep the old plan?")
    expect(text).toContain("run_new")
    expect(harness.listCalls).toEqual(["root_legacy"])

    expect(harness.entries.has(`${LEGACY_CONTEXT_PREFIX}run_old`)).toBe(false)
    expect(harness.entries.has(`${LEGACY_CONTEXT_PREFIX}run_answered`)).toBe(false)
    expect(harness.entries.get("user.notes")).toBe("keep this instruction")
    expect(harness.entries.get("orca.runner.note")).toBe("keep this one too")
    expect(harness.entries.get("orca.run")).toBe("not a per-run key")
    expect(harness.removals.map((call) => call.key).sort()).toEqual([
      `${LEGACY_CONTEXT_PREFIX}run_answered`,
      `${LEGACY_CONTEXT_PREFIX}run_old`,
    ])
    // Instruction cleanup must never touch ledger history.
    expect(harness.storage.get("orca/run/run_old")).toEqual(ledgerRun)
    expect(harness.storage.get("orca/index/root_legacy")).toEqual(["run_old"])
  })

  test("removes only recognizable Orca run-owned legacy entries", async () => {
    const harness = createHarness({
      entries: new Map<string, unknown>([
        ["orca.run.run_canonical", "canonical run value"],
        ["orca.run.odd_key", "Orca run odd_key: 1 order (1 running). Re-read the orca skill after compaction."],
        ["orca.run.user_note", "keep this user note"],
        ["orca.run.notes", "keep these notes"],
        ["orca.run.", "keep this too"],
      ]),
    })

    await syncRunSummary(
      harness.ctx,
      makeRun({
        id: "run_owned_new",
        rootSessionID: "root_owned",
        revision: 1,
        updatedAt: 1,
        orders: [makeOrder("running")],
      }),
    )

    expect(harness.entries.has("orca.run.run_canonical")).toBe(false)
    expect(harness.entries.has("orca.run.odd_key")).toBe(false)
    expect(harness.entries.get("orca.run.user_note")).toBe("keep this user note")
    expect(harness.entries.get("orca.run.notes")).toBe("keep these notes")
    expect(harness.entries.get("orca.run.")).toBe("keep this too")
    expect(harness.removals.map((call) => call.key).sort()).toEqual([
      "orca.run.odd_key",
      "orca.run.run_canonical",
    ])
  })

  test("migrates more than 1024 owned legacy keys in one pass", async () => {
    const entries = new Map<string, unknown>()
    for (let index = 0; index < 1100; index += 1) {
      entries.set(
        `orca.run.run_legacy_${index}`,
        `Orca run run_legacy_${index}: 1 order (1 verified earlier). Re-read the orca skill after compaction.`,
      )
    }
    const harness = createHarness({ entries })

    await syncRunSummary(
      harness.ctx,
      makeRun({
        id: "run_after_many_legacy",
        rootSessionID: "root_many_legacy",
        revision: 1,
        updatedAt: 1,
        orders: [makeOrder("running")],
      }),
    )

    expect(harness.listCalls).toEqual(["root_many_legacy"])
    expect(harness.removals).toHaveLength(1100)
    expect(harness.entries.size).toBe(1)
    expect(contextText(harness)).toContain("more runs are not shown")
  })

  test("does not claim a unique total after an evicted run updates repeatedly", async () => {
    const harness = createHarness()
    for (let index = 0; index < 80; index += 1) {
      await syncRunSummary(
        harness.ctx,
        makeRun({
          id: `run_bulk_${index}`,
          rootSessionID: "root_honest",
          revision: 1,
          updatedAt: 1000 + index,
          orders: [makeOrder("verified")],
        }),
      )
    }

    const evicted = makeRun({
      id: "run_evicted",
      rootSessionID: "root_honest",
      revision: 1,
      updatedAt: 0,
      orders: [makeOrder("verified")],
    })
    for (let revision = 1; revision <= 20; revision += 1) {
      await syncRunSummary(harness.ctx, { ...evicted, revision })
    }

    const text = contextText(harness)
    const header = text.split("\n")[0]!
    expect(header).toContain("showing 8 runs")
    expect(header).not.toMatch(/\b\d+ of \d+\b/)
    expect(header).not.toMatch(/\b\d{2,} runs\b/)
    expect(text).toContain("more runs are not shown")

    const state = storedContext(harness)
    expect(state.overflow).toBe(true)
    expect(state.runs.some((run: any) => run.id === "run_evicted")).toBe(false)
  })

  test("warmRunContext migrates legacy entries before the next run change", async () => {
    const legacyKey = `${LEGACY_CONTEXT_PREFIX}run_warm`
    const harness = createHarness({
      entries: new Map<string, unknown>([
        [legacyKey, `Orca run run_warm: 1 order (1 running); 1 open decision: Continue? Re-read the orca skill after compaction.`],
        ["user.notes", "keep this instruction"],
      ]),
    })

    await warmRunContext(harness.ctx, "root_warm")

    expect(harness.listCalls).toEqual(["root_warm"])
    expect(harness.entries.has(legacyKey)).toBe(false)
    expect(harness.entries.get("user.notes")).toBe("keep this instruction")
    expect(contextText(harness)).toContain("run_warm")
    expect(contextText(harness)).toContain("Continue?")
  })

  test("warmRunContext does not create an empty entry for a clean root", async () => {
    const harness = createHarness()

    await warmRunContext(harness.ctx, "root_clean")

    expect(harness.writes).toHaveLength(0)
    expect(harness.entries.has(CONTEXT_ENTRY_KEY)).toBe(false)
  })

  test("keeps legacy entries until the new bounded entry is written", async () => {
    const legacyKey = `${LEGACY_CONTEXT_PREFIX}run_waiting`
    const harness = createHarness({
      entries: new Map<string, unknown>([
        [legacyKey, `Orca run run_waiting: 1 order (1 running). Re-read the orca skill after compaction.`],
      ]),
    })
    harness.control.failPutTimes = 1
    const error = spyOn(console, "error").mockImplementation(() => {})
    const run = makeRun({
      id: "run_retry",
      rootSessionID: "root_retry",
      revision: 1,
      updatedAt: 2,
      orders: [makeOrder("running")],
    })

    try {
      await expect(syncRunSummary(harness.ctx, run)).resolves.toBeUndefined()
      expect(harness.writes).toHaveLength(0)
      expect(harness.removals).toHaveLength(0)
      expect(harness.entries.has(legacyKey)).toBe(true)

      // The same revision is allowed to retry after the failed write.
      await expect(syncRunSummary(harness.ctx, run)).resolves.toBeUndefined()
      expect(harness.writes).toHaveLength(1)
      expect(harness.entries.has(legacyKey)).toBe(false)
      expect(contextText(harness)).toContain("run_waiting")
    } finally {
      error.mockRestore()
    }
  })

  test("retries a failed legacy removal without rescanning instructions", async () => {
    const legacyKey = `${LEGACY_CONTEXT_PREFIX}run_sticky`
    const harness = createHarness({
      entries: new Map<string, unknown>([
        [legacyKey, `Orca run run_sticky: 1 order (1 running). Re-read the orca skill after compaction.`],
      ]),
    })
    harness.control.failRemove = true
    const run = makeRun({
      id: "run_sticky_new",
      rootSessionID: "root_sticky",
      revision: 1,
      updatedAt: 2,
      orders: [makeOrder("running")],
    })

    await syncRunSummary(harness.ctx, run)
    expect(harness.entries.has(legacyKey)).toBe(true)
    expect(harness.listCalls).toEqual(["root_sticky"])

    harness.control.failRemove = false
    await syncRunSummary(harness.ctx, run)
    expect(harness.entries.has(legacyKey)).toBe(false)
    // Removal was retried from the remembered key, not a second history scan.
    expect(harness.listCalls).toEqual(["root_sticky"])
  })

  test("bounds many runs by count and characters", async () => {
    const harness = createHarness()
    for (let index = 0; index < 50; index += 1) {
      await syncRunSummary(
        harness.ctx,
        makeRun({
          id: `run_many_${index}`,
          rootSessionID: "root_many",
          revision: 1,
          updatedAt: index,
          orders: [makeOrder(index % 2 === 0 ? "running" : "verified")],
        }),
      )
    }

    // One instruction scan for the root, never one per change.
    expect(harness.listCalls).toEqual(["root_many"])
    for (const write of harness.writes) {
      expect(typeof write.value).toBe("string")
      expect((write.value as string).length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_CHARS)
    }

    const text = contextText(harness)
    expect(digestLines(text).length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_RUNS)
    expect(text).toContain("more runs are not shown")
    expect(text).toContain("Run panel for full history")
    expect(text.endsWith("Re-read the orca skill after compaction.")).toBe(true)

    const state = storedContext(harness)
    expect(state.runs.length).toBeLessThanOrEqual(MAX_TRACKED_CONTEXT_RUNS)
    expect(summaryRetentionState().contextRuns).toBeLessThanOrEqual(
      MAX_TRACKED_CONTEXT_RUNS,
    )
  })

  test("keeps an open decision visible ahead of newer settled runs", async () => {
    const harness = createHarness()
    await syncRunSummary(
      harness.ctx,
      makeRun({
        id: "run_old_decision",
        rootSessionID: "root_priority",
        revision: 1,
        updatedAt: 1,
        orders: [makeOrder("returned")],
        decisions: [makeDecision("Ship the migration?")],
      }),
    )

    for (let index = 0; index < 30; index += 1) {
      await syncRunSummary(
        harness.ctx,
        makeRun({
          id: `run_newer_${index}`,
          rootSessionID: "root_priority",
          revision: 1,
          updatedAt: 100 + index,
          orders: [makeOrder("verified")],
        }),
      )
    }

    const text = contextText(harness)
    expect(text).toContain("run_old_decision")
    expect(text).toContain("Ship the migration?")
    expect(text).toContain("1 open decision")
    expect(text.indexOf("run_old_decision")).toBeLessThan(text.indexOf("run_newer_"))
    expect(digestLines(text).length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_RUNS)
  })

  test("keeps the character bound with an oversized id and question", async () => {
    const harness = createHarness()
    await syncRunSummary(
      harness.ctx,
      makeRun({
        id: `run_${"x".repeat(400)}`,
        rootSessionID: "root_long",
        revision: 1,
        updatedAt: 1,
        orders: [makeOrder("running")],
        decisions: [makeDecision("q".repeat(400))],
      }),
    )

    const text = contextText(harness)
    expect(text.length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_CHARS)
    expect(digestLines(text).length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_RUNS)
    expect(text.endsWith("Re-read the orca skill after compaction.")).toBe(true)
  })

  test("skips duplicate and no-op instruction writes", async () => {
    const harness = createHarness()
    const run = makeRun({
      id: "run_noop",
      rootSessionID: "root_noop",
      revision: 1,
      updatedAt: 1,
      orders: [makeOrder("running")],
    })

    await syncRunSummary(harness.ctx, run)
    expect(harness.writes).toHaveLength(1)

    await syncRunSummary(harness.ctx, run)
    expect(harness.writes).toHaveLength(1)

    // A timestamp-only change updates derived state but not the model-visible text.
    await syncRunSummary(harness.ctx, { ...run, updatedAt: 2 })
    expect(harness.writes).toHaveLength(1)

    await syncRunSummary(harness.ctx, {
      ...run,
      revision: 2,
      updatedAt: 3,
      orders: [makeOrder("verified")],
    })
    expect(harness.writes).toHaveLength(2)
    expect(contextText(harness)).toContain("verified earlier")
  })

  test("drops an older revision that arrives after a newer one", async () => {
    const harness = createHarness()
    const newer = makeRun({
      id: "run_ordering",
      rootSessionID: "root_ordering",
      revision: 4,
      updatedAt: 4,
      orders: [makeOrder("verified")],
    })
    const older = makeRun({
      id: "run_ordering",
      rootSessionID: "root_ordering",
      revision: 3,
      updatedAt: 3,
      orders: [makeOrder("running")],
    })

    await syncRunSummary(harness.ctx, newer)
    await syncRunSummary(harness.ctx, older)

    expect(harness.writes).toHaveLength(1)
    expect(contextText(harness)).toContain("verified earlier")
    expect(contextText(harness)).not.toContain("running")
  })

  test("serializes concurrent runs of one root and keeps both visible", async () => {
    const harness = createHarness({ putDelayMs: 5 })
    const first = makeRun({
      id: "run_serial_a",
      rootSessionID: "root_serial",
      revision: 1,
      updatedAt: 1,
      orders: [makeOrder("running")],
    })
    const second = makeRun({
      id: "run_serial_b",
      rootSessionID: "root_serial",
      revision: 1,
      updatedAt: 2,
      orders: [makeOrder("verified")],
    })

    await Promise.all([
      syncRunSummary(harness.ctx, first),
      syncRunSummary(harness.ctx, second),
    ])

    expect(harness.stats.maxInFlight).toBe(1)
    expect(harness.listCalls).toEqual(["root_serial"])
    const text = contextText(harness)
    expect(text).toContain("run_serial_a")
    expect(text).toContain("run_serial_b")
  })

  test("rebuilds from durable state after a reload", async () => {
    const firstHarness = createHarness()
    await syncRunSummary(
      firstHarness.ctx,
      makeRun({
        id: "run_before_reload",
        rootSessionID: "root_reload",
        revision: 1,
        updatedAt: 1,
        orders: [makeOrder("running")],
      }),
    )
    const before = contextText(firstHarness)
    expect(before).toContain("run_before_reload")

    // A reload drops every in-memory cache but keeps storage and instructions.
    resetSummaryRetention()
    const secondHarness = createHarness({
      entries: firstHarness.entries,
      storage: firstHarness.storage,
    })

    await syncRunSummary(
      secondHarness.ctx,
      makeRun({
        id: "run_after_reload",
        rootSessionID: "root_reload",
        revision: 1,
        updatedAt: 2,
        orders: [makeOrder("verified")],
      }),
    )

    expect(secondHarness.listCalls).toEqual(["root_reload"])
    const after = contextText(secondHarness)
    expect(after).toContain("run_before_reload")
    expect(after).toContain("run_after_reload")
    expect(after.length).toBeLessThanOrEqual(MAX_MODEL_CONTEXT_CHARS)
  })

  test("bounds the number of roots kept in memory", async () => {
    const harness = createHarness()
    const limit = summaryRetentionState().contextLimit
    for (let index = 0; index < limit + 20; index += 1) {
      await syncRunSummary(
        harness.ctx,
        makeRun({
          id: `run_root_${index}`,
          rootSessionID: `root_cap_${index}`,
          revision: 1,
          updatedAt: index,
          orders: [makeOrder("verified")],
        }),
      )
    }

    expect(summaryRetentionState().contexts).toBeLessThanOrEqual(limit)
    expect(summaryRetentionState()).toMatchObject({ pending: 0, queues: 0 })
  })

  test("a failed write leaves retention clean and can be retried", async () => {
    const harness = createHarness()
    harness.control.failPutTimes = 1
    const error = spyOn(console, "error").mockImplementation(() => {})
    const run = makeRun({
      id: "run_retry_state",
      rootSessionID: "root_retry_state",
      revision: 3,
      updatedAt: 3,
      orders: [makeOrder("running")],
    })

    try {
      await expect(syncRunSummary(harness.ctx, run)).resolves.toBeUndefined()
      expect(summaryRetentionState()).toMatchObject({
        pending: 0,
        queues: 0,
      })

      await expect(syncRunSummary(harness.ctx, run)).resolves.toBeUndefined()
      expect(harness.writes).toHaveLength(1)
      expect(contextText(harness)).toContain("run_retry_state")
    } finally {
      error.mockRestore()
    }
  })
})

describe("run context ownership", () => {
  beforeEach(() => {
    resetSummaryRetention()
  })

  test("writes run context only when the root is a mission coordinator", async () => {
    const harness = createHarness()
    const coordinator = makeRun({
      id: "run_coord",
      rootSessionID: "ses_coord",
      orders: [makeOrder("running")],
    })
    await syncRunSummary(harness.ctx, coordinator, {
      isCoordinatorRoot: (root) => root === "ses_coord",
    })
    expect(harness.writes).toHaveLength(1)
    expect(contextText(harness)).toContain("run_coord")

    const main = makeRun({
      id: "run_main",
      rootSessionID: "ses_main",
      orders: [makeOrder("running")],
    })
    await syncRunSummary(harness.ctx, main, {
      isCoordinatorRoot: (root) => root === "ses_coord",
    })
    expect(harness.writes).toHaveLength(1)
    expect(
      [...harness.entries.values()].some(
        (value) => typeof value === "string" && value.includes("run_main"),
      ),
    ).toBe(false)
  })

  test("scrubs a legacy main root once and leaves user entries alone", async () => {
    const legacy = `${LEGACY_CONTEXT_PREFIX}run_old`
    const entries = new Map<string, unknown>([
      [CONTEXT_ENTRY_KEY, "Orca run context: showing 1 run.\nRe-read the orca skill after compaction."],
      [legacy, "Orca run run_old: 1 order (1 running). Re-read the orca skill after compaction."],
      ["user.notes", "keep this instruction"],
    ])
    const harness = createHarness({ entries })
    const options = { isCoordinatorRoot: () => false }

    await syncRunSummary(
      harness.ctx,
      makeRun({ id: "run_old", rootSessionID: "ses_main" }),
      options,
    )
    expect(harness.writes).toHaveLength(0)
    expect(harness.entries.has(CONTEXT_ENTRY_KEY)).toBe(false)
    expect(harness.entries.has(legacy)).toBe(false)
    expect(harness.entries.get("user.notes")).toBe("keep this instruction")

    const removalsAfterFirst = harness.removals.length
    await syncRunSummary(
      harness.ctx,
      makeRun({ id: "run_old", rootSessionID: "ses_main", revision: 2 }),
      options,
    )
    await warmRunContext(harness.ctx, "ses_main", options)
    expect(harness.removals).toHaveLength(removalsAfterFirst)
  })

  test("warmRunContext does not write a non-coordinator root", async () => {
    const harness = createHarness()
    await warmRunContext(harness.ctx, "ses_main", { isCoordinatorRoot: () => false })
    expect(harness.writes).toHaveLength(0)
    expect(harness.entries.size).toBe(0)
  })
})
