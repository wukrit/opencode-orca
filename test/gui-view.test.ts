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
  formatTokens,
  needsInputCount,
  panelRows,
  shortModel,
  stageLabel,
  subagentMeta,
  subagentStatus,
} = await import("../src/gui/panel.tsx")

function order(id: string, stage: OrderView["stage"], extra: Partial<OrderView> = {}): OrderView {
  return { id, goal: `goal ${id}`, stage, agent: "orca-general", files: [], ...extra }
}

function decision(id: string, status: DecisionView["status"]): DecisionView {
  return { id, question: `question ${id}`, options: ["a", "b"], status }
}

function run(
  id: string,
  updatedAt: number,
  orders: OrderView[],
  decisions: DecisionView[] = [],
): RunView {
  return {
    id,
    rootSessionID: "ses_root",
    revision: 1,
    updatedAt,
    orders,
    decisions,
    unattributed: [],
  }
}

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

describe("subagentStatus", () => {
  test("shows the accurate stage, not a generic run state", () => {
    expect(subagentStatus(order("1", "queued"))).toEqual({ label: "Queued", tone: "muted" })
    expect(subagentStatus(order("1", "running"))).toEqual({ label: "Running", tone: "progress" })
    expect(subagentStatus(order("1", "verifying"))).toEqual({ label: "Verifying", tone: "progress" })
    expect(subagentStatus(order("1", "returned"))).toEqual({ label: "Unverified", tone: "warning" })
    expect(subagentStatus(order("1", "verified"))).toEqual({ label: "Verified", tone: "success" })
    expect(subagentStatus(order("1", "failed"))).toEqual({ label: "Failed", tone: "attention" })
    expect(subagentStatus(order("1", "needs-input"))).toEqual({ label: "Needs input", tone: "warning" })
  })

  test("a stale verification is called stale before its old stage", () => {
    expect(subagentStatus({ ...order("1", "verified"), stale: true })).toEqual({
      label: "Stale",
      tone: "attention",
    })
  })

  test("an unknown stage falls back to its raw label, muted", () => {
    expect(subagentStatus(order("1", "mystery" as OrderView["stage"]))).toEqual({
      label: "mystery",
      tone: "muted",
    })
  })
})

describe("panelRows", () => {
  test("only stage running is running; queued is separate; the rest stays in Recent with its own stage", () => {
    const rows = panelRows([
      run("run_new", 30, [order("W1", "queued"), order("W2", "failed")]),
      run("run_mid", 20, [
        order("W1", "returned"),
        order("W2", "needs-input"),
        order("W3", "verifying"),
      ]),
      run("run_old", 10, [order("W1", "running"), order("W2", "verified")]),
    ])

    expect(rows.running.map((row) => `${row.runID}:${row.order.id}`)).toEqual(["run_old:W1"])
    expect(rows.queued.map((row) => `${row.runID}:${row.order.id}`)).toEqual(["run_new:W1"])
    expect(rows.recent.map((row) => `${row.runID}:${row.order.id}`)).toEqual([
      "run_new:W2",
      "run_mid:W1",
      "run_mid:W2",
      "run_mid:W3",
      "run_old:W2",
    ])
    expect(rows.total).toBe(7)
  })

  test("keeps each run's running orders in ledger order", () => {
    const rows = panelRows([
      run("run_a", 20, [
        order("W2", "running"),
        order("W1", "running"),
        order("W3", "running"),
      ]),
    ])
    expect(rows.running.map((row) => row.order.id)).toEqual(["W2", "W1", "W3"])
  })

  test("sorts Recent by returnedAt first, then run timestamp", () => {
    const rows = panelRows([
      run("run_a", 100, [
        order("W1", "verified", { returnedAt: 10 }),
        order("W2", "failed", { returnedAt: 30 }),
        order("W3", "returned", { returnedAt: 20 }),
      ]),
      run("run_b", 200, [
        order("W1", "verified"),
        order("W2", "verified", { returnedAt: 40 }),
      ]),
    ])

    expect(rows.recent.map((row) => `${row.runID}:${row.order.id}`)).toEqual([
      "run_b:W2",
      "run_a:W2",
      "run_a:W3",
      "run_a:W1",
      "run_b:W1",
    ])
  })

  test("Recent falls back to run timestamp and stable ids", () => {
    const rows = panelRows([
      run("run_b", 50, [order("W1", "verified")]),
      run("run_a", 50, [order("W2", "verified"), order("W1", "verified")]),
    ])

    expect(rows.recent.map((row) => `${row.runID}:${row.order.id}`)).toEqual([
      "run_a:W1",
      "run_a:W2",
      "run_b:W1",
    ])
  })

  test("breaks an updatedAt tie by run id so order is stable", () => {
    const rows = panelRows([
      run("run_b", 10, [order("W1", "running")]),
      run("run_a", 10, [order("W1", "running")]),
    ])
    expect(rows.running.map((row) => row.runID)).toEqual(["run_a", "run_b"])
  })

  test("an empty session has no rows in any section", () => {
    expect(panelRows([])).toEqual({ running: [], recent: [], queued: [], total: 0 })
    expect(panelRows([run("run_empty", 1, [])])).toEqual({
      running: [],
      recent: [],
      queued: [],
      total: 0,
    })
  })
})

describe("needsInputCount", () => {
  test("counts needs-input stages and open decisions across every run", () => {
    const count = needsInputCount([
      run("run_a", 1, [order("W1", "needs-input"), order("W2", "running")], [
        decision("d1", "open"),
        decision("d2", "answered"),
      ]),
      run("run_b", 2, [order("W1", "verified")], [decision("d3", "open")]),
    ])
    expect(count).toBe(3)
  })

  test("settled work and answered decisions are quiet", () => {
    expect(
      needsInputCount([run("run_a", 1, [order("W1", "verified")], [decision("d1", "answered")])]),
    ).toBe(0)
  })
})

describe("subagentMeta", () => {
  test("reads optional model and token fields from the view", () => {
    const rich: OrderView = {
      ...order("W1", "running"),
      model: "opencode-go/deepseek-v4.1-flash",
      tokens: 0,
    }
    expect(subagentMeta(rich)).toEqual({ model: "opencode-go/deepseek-v4.1-flash", tokens: 0 })
  })

  test("keeps absent, blank and invalid values absent instead of inventing a zero", () => {
    expect(subagentMeta(order("W1", "running"))).toEqual({})
    expect(
      subagentMeta({ ...order("W1", "running"), model: "  ", tokens: -1 } as OrderView),
    ).toEqual({})
    expect(
      subagentMeta({ ...order("W1", "running"), model: 42, tokens: "lots" } as unknown as OrderView),
    ).toEqual({})
  })
})

describe("shortModel", () => {
  test("drops the provider prefix for the row and keeps the model name", () => {
    expect(shortModel("opencode-go/deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash")
    expect(shortModel("gpt-5")).toBe("gpt-5")
    expect(shortModel("/model")).toBe("model")
  })

  test("an absent or blank model stays unknown", () => {
    expect(shortModel()).toBeUndefined()
    expect(shortModel("")).toBeUndefined()
    expect(shortModel("   ")).toBeUndefined()
  })
})

describe("formatTokens", () => {
  test("distinguishes zero from unknown", () => {
    expect(formatTokens()).toBeUndefined()
    expect(formatTokens(0)).toBe("0 tokens")
  })

  test("uses a compact count that still names the unit", () => {
    expect(formatTokens(1)).toBe("1 token")
    expect(formatTokens(999)).toBe("999 tokens")
    expect(formatTokens(1_000)).toBe("1k tokens")
    expect(formatTokens(1_234)).toBe("1.2k tokens")
    expect(formatTokens(12_345)).toBe("12k tokens")
    expect(formatTokens(999_499)).toBe("999k tokens")
    expect(formatTokens(999_500)).toBe("1M tokens")
    expect(formatTokens(1_500_000)).toBe("1.5M tokens")
  })

  test("negative or non-finite values stay unknown", () => {
    expect(formatTokens(-1)).toBeUndefined()
    expect(formatTokens(Number.NaN)).toBeUndefined()
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBeUndefined()
  })
})
