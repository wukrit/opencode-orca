import { describe, expect, mock, test } from "bun:test"
import type { DecisionView, OrderView, RunView } from "../src/orca/types.ts"

// Bun has no Solid JSX transform (the GUI is built by vite-plugin-solid), so stub the JSX runtime
// to load the component module and test only its pure helpers.
mock.module("solid-js/jsx-dev-runtime", () => ({
  jsx: () => null,
  jsxs: () => null,
  jsxDEV: () => null,
  Fragment: Symbol("fragment"),
}))

const {
  attentionOrders,
  decisionLines,
  evidenceLines,
  evidenceRows,
  failedChecks,
  incompleteChecks,
  openDecisions,
  orderStatus,
  problemChecks,
  runHeadline,
  runStatus,
  runSummary,
  stageLabel,
} = await import("../src/gui/panel.tsx")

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
  return { id, goal: `goal ${id}`, stage, agent: "orca-general", files: [] }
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

describe("evidenceRows", () => {
  test("keeps check structure while omitting output from passing checks", () => {
    const rows = evidenceRows({
      ...order("1", "failed"),
      checks: [
        { name: "bun test", passed: true, outputTail: "all good" },
        { name: "bun run typecheck", passed: false, outputTail: "TS2345" },
        { name: "bun run smoke", passed: false, outputTail: "still running", incomplete: true },
      ],
      reasons: ["acceptance check failed"],
    })
    expect(rows).toEqual([
      { kind: "check", tone: "pass", name: "bun test" },
      { kind: "check", tone: "fail", name: "bun run typecheck", output: "TS2345" },
      { kind: "check", tone: "incomplete", name: "bun run smoke", output: "still running" },
      { kind: "reason", text: "acceptance check failed" },
    ])
  })

  test("bounds a noisy output tail", () => {
    const rows = evidenceRows({
      ...order("1", "failed"),
      checks: [{ name: "bun test", passed: false, outputTail: "x".repeat(400) }],
    })
    expect(rows[0]).toMatchObject({ kind: "check", tone: "fail" })
    expect(rows[0]?.kind === "check" ? rows[0].output?.length : undefined).toBe(240)
  })
})

describe("check helpers", () => {
  const mixed: OrderView = {
    ...order("1", "failed"),
    checks: [
      { name: "passed", passed: true, outputTail: "ok" },
      { name: "failed", passed: false, outputTail: "bad" },
      { name: "incomplete", passed: false, outputTail: "timeout", incomplete: true },
    ],
  }

  test("separates real failures from checks that never finished", () => {
    expect(failedChecks(mixed).map((check) => check.name)).toEqual(["failed"])
    expect(incompleteChecks(mixed).map((check) => check.name)).toEqual(["incomplete"])
  })

  test("problemChecks lists failures then incomplete checks in order", () => {
    expect(problemChecks(mixed).map((check) => check.name)).toEqual(["failed", "incomplete"])
    expect(problemChecks(order("1", "verified"))).toEqual([])
  })
})

describe("runStatus", () => {
  test("an open decision outranks failed work and keeps the run readable", () => {
    const attention = run([{ ...order("1", "failed") }], [decision("d1", "open")])
    expect(runStatus(attention)).toEqual({ label: "Needs input", tone: "warning" })
  })

  test("a failed check fails the run even while its order is still running", () => {
    const failed = {
      ...order("1", "running"),
      checks: [{ name: "bun test", passed: false, outputTail: "1 failing" }],
    }
    expect(runStatus(run([failed]))).toEqual({ label: "Failed", tone: "attention" })
  })

  test("an incomplete check is not a failure", () => {
    const incomplete = {
      ...order("1", "running"),
      checks: [{ name: "bun test", passed: false, outputTail: "timeout", incomplete: true }],
    }
    expect(runStatus(run([incomplete]))).toEqual({ label: "Incomplete", tone: "warning" })
  })

  test("a stale verification is not verified and asks for a recheck", () => {
    const stale = { ...order("1", "verified"), stale: true }
    expect(runStatus(run([stale]))).toEqual({ label: "Stale", tone: "attention" })
  })

  test("a returned worker stays unverified", () => {
    expect(runStatus(run([order("1", "returned")]))).toEqual({ label: "Unverified", tone: "warning" })
  })

  test("active work reads as in progress", () => {
    expect(runStatus(run([order("1", "running")]))).toEqual({ label: "In progress", tone: "progress" })
    expect(runStatus(run([order("1", "verified"), order("2", "queued")]))).toEqual({
      label: "In progress",
      tone: "progress",
    })
  })

  test("all verified work reads as verified", () => {
    expect(runStatus(run([order("1", "verified"), order("2", "verified")]))).toEqual({
      label: "Verified",
      tone: "success",
    })
  })

  test("an empty run and an empty run with a decision read differently", () => {
    expect(runStatus(run([]))).toEqual({ label: "No orders", tone: "muted" })
    expect(runStatus(run([], [decision("d1", "open")]))).toEqual({ label: "Needs input", tone: "warning" })
  })
})

describe("orderStatus", () => {
  test("keeps stale, failed, incomplete and returned distinct", () => {
    expect(orderStatus({ ...order("1", "verified"), stale: true })).toEqual({
      label: "Stale",
      tone: "attention",
    })
    expect(orderStatus({ ...order("1", "running"), checks: [{ name: "test", passed: false, outputTail: "" }] })).toEqual({
      label: "Failed",
      tone: "attention",
    })
    expect(
      orderStatus({
        ...order("1", "returned"),
        checks: [{ name: "test", passed: false, outputTail: "", incomplete: true }],
      }),
    ).toEqual({ label: "Incomplete", tone: "warning" })
    expect(orderStatus(order("1", "returned"))).toEqual({ label: "Unverified", tone: "warning" })
    expect(orderStatus(order("1", "verified"))).toEqual({ label: "Verified", tone: "success" })
    expect(orderStatus(order("1", "needs-input"))).toEqual({ label: "Needs input", tone: "warning" })
  })
})

describe("runHeadline", () => {
  test("an empty run has no headline", () => {
    expect(runHeadline(run([]))).toBe("")
  })

  test("the order that needs attention names the run", () => {
    expect(runHeadline(run([order("1", "verified"), order("2", "failed"), order("3", "needs-input")]))).toBe(
      "goal 3",
    )
    expect(runHeadline(run([order("1", "verified"), order("2", "failed")]))).toBe("goal 2")
  })

  test("stale and active work outrank settled work", () => {
    expect(runHeadline(run([order("1", "verified"), { ...order("2", "verified"), stale: true }]))).toBe("goal 2")
    expect(runHeadline(run([order("1", "verified"), order("2", "running")]))).toBe("goal 2")
  })

  test("settled runs keep their first order as the heading", () => {
    expect(runHeadline(run([order("1", "verified"), order("2", "verified")]))).toBe("goal 1")
  })
})

describe("attentionOrders", () => {
  test("collects failures, incomplete checks and stale verifications once", () => {
    const failed = {
      ...order("1", "failed"),
      stale: true,
      checks: [
        { name: "test", passed: false, outputTail: "bad" },
        { name: "lint", passed: false, outputTail: "timeout", incomplete: true },
      ],
    }
    const incomplete = {
      ...order("2", "returned"),
      checks: [{ name: "smoke", passed: false, outputTail: "timeout", incomplete: true }],
    }
    const stale = { ...order("3", "verified"), stale: true }
    const items = attentionOrders(run([failed, order("4", "running"), incomplete, stale, order("5", "verified")]))
    expect(items.map((item) => item.id)).toEqual(["1", "2", "3"])
  })

  test("a clean run needs no attention section", () => {
    expect(attentionOrders(run([order("1", "running"), order("2", "verified")]))).toEqual([])
  })
})

describe("integrated run states", () => {
  test("an empty run reads as an empty, non-alarming state", () => {
    const fixture = run([])
    expect(runHeadline(fixture)).toBe("")
    expect(runStatus(fixture)).toEqual({ label: "No orders", tone: "muted" })
    expect(attentionOrders(fixture)).toEqual([])
  })

  test("an active run names the running order and keeps settled work quiet", () => {
    const fixture = run([
      {
        ...order("1", "verified"),
        checks: [{ name: "bun test", passed: true, outputTail: "ok" }],
        changedFiles: ["src/gui/panel.tsx"],
      },
      {
        ...order("2", "running"),
        checks: [{ name: "bun run typecheck", passed: true, outputTail: "ok" }],
      },
      order("3", "queued"),
    ])
    expect(runHeadline(fixture)).toBe("goal 2")
    expect(runStatus(fixture)).toEqual({ label: "In progress", tone: "progress" })
    expect(attentionOrders(fixture)).toEqual([])
  })

  test("an attention run surfaces the decision, failed check, stale result and incomplete check", () => {
    const failed = {
      ...order("1", "failed"),
      checks: [{ name: "bun test", passed: false, outputTail: "1 failing" }],
    }
    const stale = { ...order("2", "verified"), stale: true, reasons: ["tree changed since verification"] }
    const returned = {
      ...order("3", "returned"),
      checks: [{ name: "smoke", passed: false, outputTail: "timeout", incomplete: true }],
    }
    const fixture = run([failed, stale, returned, order("4", "verified")], [decision("d1", "open")])

    expect(runHeadline(fixture)).toBe("goal 1")
    expect(runStatus(fixture)).toEqual({ label: "Needs input", tone: "warning" })
    expect(attentionOrders(fixture).map((item) => item.id)).toEqual(["1", "2", "3"])
    expect(runSummary(fixture)).toBe("4 orders · 1 needs input · 1 verified · 1 stale · 1 failed")
  })
})
