import { describe, expect, spyOn, test } from "bun:test"
import { runSummaryText, syncRunSummary } from "../src/foreman/summary.ts"
import type { ForemanContext } from "../src/foreman/context.ts"
import type { Decision, Order, Run, Stage } from "../src/foreman/types.ts"

function makeOrder(stage: Stage, id = "W1"): Order {
  return {
    id,
    goal: `goal ${id}`,
    files: [],
    acceptance: [],
    agent: "foreman-general",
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

    expect(text).toContain("Foreman run run_x: 3 orders (1 running, 1 unverified, 1 verified earlier)")
    expect(text).toContain("Re-read the foreman skill after compaction.")
  })

  test("uses the singular for one order and handles zero", () => {
    expect(runSummaryText(makeRun({ orders: [makeOrder("verified")] }))).toContain(
      "Foreman run run_x: 1 order (1 verified earlier)",
    )
    expect(runSummaryText(makeRun())).toContain("Foreman run run_x: 0 orders")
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
    expect(text.endsWith("Re-read the foreman skill after compaction.")).toBe(true)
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
    expect(text.endsWith("Re-read the foreman skill after compaction.")).toBe(true)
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
    expect(text.endsWith("Re-read the foreman skill after compaction.")).toBe(true)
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

type EntryInput = { sessionID: string; key: string; value: string }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function recordingContext(
  calls: EntryInput[],
  put?: (input: EntryInput) => Promise<void>,
): ForemanContext {
  return {
    session: {
      instructions: {
        entry: {
          put:
            put ??
            (async (input: EntryInput) => {
              calls.push(input)
            }),
        },
      },
    },
  } as unknown as ForemanContext
}

describe("syncRunSummary", () => {
  test("keys the entry by run so it is run-scoped, not root-scoped", async () => {
    const calls: EntryInput[] = []
    const ctx = recordingContext(calls)
    const run = makeRun({ orders: [makeOrder("verified")] })

    await syncRunSummary(ctx, run)

    expect(calls).toEqual([
      { sessionID: "root_session", key: "foreman.run.run_x", value: runSummaryText(run) },
    ])
    expect(calls[0]!.key).toContain(run.id)
  })

  test("two runs for one root use different keys and do not overwrite", async () => {
    const calls: EntryInput[] = []
    const ctx = recordingContext(calls)
    const first = makeRun({
      id: "run_keys_a",
      rootSessionID: "root_keys",
      revision: 1,
      orders: [makeOrder("running")],
    })
    const second = makeRun({
      id: "run_keys_b",
      rootSessionID: "root_keys",
      revision: 1,
      orders: [makeOrder("verified")],
    })

    await syncRunSummary(ctx, first)
    await syncRunSummary(ctx, second)

    expect(calls.map((call) => call.key)).toEqual([
      "foreman.run.run_keys_a",
      "foreman.run.run_keys_b",
    ])
    expect(calls.map((call) => call.value)).toEqual([
      runSummaryText(first),
      runSummaryText(second),
    ])
  })

  test("two rapid updates for one run write only the newest revision", async () => {
    const calls: EntryInput[] = []
    const ctx = recordingContext(calls)
    const older = makeRun({
      id: "run_debounce",
      rootSessionID: "root_debounce",
      revision: 1,
      orders: [makeOrder("running")],
    })
    const newer = makeRun({
      id: "run_debounce",
      rootSessionID: "root_debounce",
      revision: 2,
      orders: [makeOrder("verified")],
    })

    const firstWrite = syncRunSummary(ctx, older)
    const secondWrite = syncRunSummary(ctx, newer)
    await Promise.all([firstWrite, secondWrite])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.value).toBe(runSummaryText(newer))
  })

  test("drops an older revision that arrives after a newer one", async () => {
    const calls: EntryInput[] = []
    const ctx = recordingContext(calls)
    const newer = makeRun({
      id: "run_ordering",
      rootSessionID: "root_ordering",
      revision: 4,
      orders: [makeOrder("verified")],
    })
    const older = makeRun({
      id: "run_ordering",
      rootSessionID: "root_ordering",
      revision: 3,
      orders: [makeOrder("running")],
    })

    await syncRunSummary(ctx, newer)
    await syncRunSummary(ctx, older)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.value).toBe(runSummaryText(newer))
  })

  test("serializes writes for two runs of one root", async () => {
    const calls: EntryInput[] = []
    let inFlight = 0
    let maxInFlight = 0
    const ctx = recordingContext(calls, async (input) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await sleep(5)
      calls.push(input)
      inFlight -= 1
    })
    const first = makeRun({
      id: "run_serial_a",
      rootSessionID: "root_serial",
      revision: 1,
      orders: [makeOrder("running")],
    })
    const second = makeRun({
      id: "run_serial_b",
      rootSessionID: "root_serial",
      revision: 1,
      orders: [makeOrder("verified")],
    })

    await Promise.all([syncRunSummary(ctx, first), syncRunSummary(ctx, second)])

    expect(maxInFlight).toBe(1)
    expect(calls).toHaveLength(2)
    expect(new Set(calls.map((call) => call.key)).size).toBe(2)
    expect(calls.map((call) => call.value).sort()).toEqual(
      [runSummaryText(first), runSummaryText(second)].sort(),
    )
  })

  test("a throwing entry.put is logged and does not poison the queue", async () => {
    const calls: EntryInput[] = []
    let attempts = 0
    const ctx = recordingContext(calls, async (input) => {
      attempts += 1
      if (attempts === 1) throw new Error("storage exploded")
      calls.push(input)
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    const first = makeRun({ id: "run_throw", rootSessionID: "root_throw", revision: 1 })
    const second = makeRun({
      id: "run_throw",
      rootSessionID: "root_throw",
      revision: 2,
      orders: [makeOrder("verified")],
    })

    try {
      await expect(syncRunSummary(ctx, first)).resolves.toBeUndefined()
      expect(error).toHaveBeenCalled()
      expect(String(error.mock.calls[0]?.[0])).toContain("foreman")

      await expect(syncRunSummary(ctx, second)).resolves.toBeUndefined()
      expect(attempts).toBe(2)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.value).toBe(runSummaryText(second))
    } finally {
      error.mockRestore()
    }
  })
})
