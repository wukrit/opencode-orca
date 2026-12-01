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

    expect(text).toContain("Foreman run run_x: 3 orders (1 running, 1 unverified, 1 verified)")
    expect(text).toContain("Re-read the foreman skill after compaction.")
  })

  test("uses the singular for one order and handles zero", () => {
    expect(runSummaryText(makeRun({ orders: [makeOrder("verified")] }))).toContain(
      "Foreman run run_x: 1 order (1 verified)",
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

describe("syncRunSummary", () => {
  test("writes the summary to the root session under foreman.run", async () => {
    const calls: unknown[] = []
    const ctx = {
      session: {
        instructions: {
          entry: {
            put: async (input: unknown) => {
              calls.push(input)
            },
          },
        },
      },
    } as unknown as ForemanContext
    const run = makeRun({ orders: [makeOrder("verified")] })

    await syncRunSummary(ctx, run)

    expect(calls).toEqual([
      { sessionID: "root_session", key: "foreman.run", value: runSummaryText(run) },
    ])
  })

  test("swallows and logs a failing entry.put", async () => {
    const ctx = {
      session: {
        instructions: {
          entry: {
            put: async () => {
              throw new Error("storage exploded")
            },
          },
        },
      },
    } as unknown as ForemanContext
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      await expect(syncRunSummary(ctx, makeRun())).resolves.toBeUndefined()
      expect(error).toHaveBeenCalled()
      expect(String(error.mock.calls[0]?.[0])).toContain("foreman")
    } finally {
      error.mockRestore()
    }
  })
})
