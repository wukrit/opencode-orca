import { describe, expect, mock, test } from "bun:test"
import type { DecisionView, OrderView, RunView } from "../src/foreman/types.ts"

// Bun has no Solid JSX transform (the GUI is built by vite-plugin-solid), so stub the JSX runtime
// to load the component module and test only its pure helpers.
mock.module("solid-js/jsx-dev-runtime", () => ({
  jsx: () => null,
  jsxs: () => null,
  jsxDEV: () => null,
  Fragment: Symbol("fragment"),
}))

const { decisionLines, evidenceLines, openDecisions, runSummary, stageLabel } = await import(
  "../src/gui/panel.tsx"
)

describe("stageLabel", () => {
  test("maps every stage to its user-facing label", () => {
    expect(stageLabel("queued")).toBe("Queued")
    expect(stageLabel("running")).toBe("Running")
    // A finished child is not a verified result.
    expect(stageLabel("returned")).toBe("Unverified")
    expect(stageLabel("verifying")).toBe("Verifying")
    expect(stageLabel("verified")).toBe("Verified")
    expect(stageLabel("failed")).toBe("Failed")
    expect(stageLabel("needs-input")).toBe("Needs input")
  })

  test("passes an unknown stage through", () => {
    expect(stageLabel("mystery")).toBe("mystery")
  })
})

function order(id: string, stage: OrderView["stage"]): OrderView {
  return { id, goal: `goal ${id}`, stage, agent: "foreman-general", files: [] }
}

function decision(id: string, status: DecisionView["status"]): DecisionView {
  return { id, question: `question ${id}`, options: ["a", "b"], status }
}

function run(orders: OrderView[], decisions: DecisionView[] = []): RunView {
  return {
    id: "run-1",
    rootSessionID: "ses_root",
    revision: 1,
    updatedAt: 0,
    orders,
    decisions,
    unattributed: [],
  }
}

describe("runSummary", () => {
  test("reads as orders, needs input, verified", () => {
    const summary = runSummary(
      run([order("1", "verified"), order("2", "needs-input"), order("3", "running")], [decision("d1", "open")]),
    )
    expect(summary).toBe("3 orders · 2 needs input · 1 verified")
  })

  test("uses the singular for one order and omits empty counts", () => {
    expect(runSummary(run([order("1", "running")]))).toBe("1 order")
  })

  test("counts failed orders separately", () => {
    expect(runSummary(run([order("1", "failed"), order("2", "verified")]))).toBe(
      "2 orders · 1 verified · 1 failed",
    )
  })

  test("does not count a stale verified order as verified", () => {
    const stale = { ...order("1", "verified"), stale: true }
    expect(runSummary(run([stale]))).toBe("1 order · 1 stale")
  })

  test("only counts open decisions as needing input", () => {
    expect(runSummary(run([order("1", "verified")], [decision("d1", "answered")]))).toBe(
      "1 order · 1 verified",
    )
  })

  test("an empty run still has a summary", () => {
    expect(runSummary(run([]))).toBe("0 orders")
  })

  test("still reads correctly with baseline, checks, reasons and timestamps", () => {
    const rich: OrderView = {
      ...order("1", "returned"),
      childSessionID: "ses_child",
      note: "first pass",
      checks: [{ name: "bun test", passed: true, outputTail: "ok" }],
      reasons: ["no diff for declared files"],
      returnedAt: 1_700_000_000_000,
    }
    const summary = runSummary({ ...run([rich, order("2", "failed")]), baselineAt: 1_699_000_000_000 })
    expect(summary).toBe("2 orders · 1 failed")
  })
})

describe("decisionLines", () => {
  test("numbers options and appends the recommendation", () => {
    const lines = decisionLines({
      id: "d1",
      question: "Which database?",
      options: ["Postgres", "SQLite"],
      recommendation: "Postgres",
      status: "open",
    })
    expect(lines).toEqual(["1. Postgres", "2. SQLite", "Recommendation: Postgres"])
  })

  test("omits the recommendation line when there is none", () => {
    expect(
      decisionLines({ id: "d2", question: "Ship it?", options: ["Yes", "No"], status: "open" }),
    ).toEqual(["1. Yes", "2. No"])
  })
})

describe("openDecisions", () => {
  test("keeps only decisions still waiting on the user", () => {
    const pending = openDecisions(
      run([], [decision("d1", "open"), decision("d2", "answered"), decision("d3", "open")]),
    )
    expect(pending.map((item) => item.id)).toEqual(["d1", "d3"])
  })

  test("an answered-only run needs no section", () => {
    expect(openDecisions(run([], [decision("d1", "answered")]))).toEqual([])
  })
})

describe("evidenceLines", () => {
  test("lists each check as pass or fail, then the reviewer's reasons", () => {
    const lines = evidenceLines({
      ...order("1", "verified"),
      checks: [
        { name: "bun test", passed: true, outputTail: "ok" },
        { name: "bunx tsc --noEmit", passed: false, outputTail: "error" },
      ],
      reasons: ["acceptance check failed", "unattributed edit"],
    })
    expect(lines).toEqual([
      "Pass · bun test",
      "Fail · bunx tsc --noEmit",
      "  error",
      "acceptance check failed",
      "unattributed edit",
    ])
  })

  test("marks incomplete checks and keeps their tail", () => {
    const lines = evidenceLines({
      ...order("1", "returned"),
      checks: [
        { name: "bun test", passed: false, outputTail: "still running", incomplete: true },
        { name: "lint", passed: false, outputTail: "bad" },
      ],
    })
    expect(lines).toEqual([
      "Incomplete · bun test",
      "  still running",
      "Fail · lint",
      "  bad",
    ])
  })

  test("is empty when the view has no evidence", () => {
    expect(evidenceLines(order("1", "running"))).toEqual([])
    expect(evidenceLines({ ...order("1", "running"), checks: [], reasons: [] })).toEqual([])
  })
})
