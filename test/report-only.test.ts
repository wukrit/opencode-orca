import { describe, expect, test } from "bun:test"
import {
  isReportOnlyOrder,
  isReviewedOrder,
  reviewRunEvidence,
  runFinalStanding,
  writeOrders,
} from "../src/orca/report-only.ts"
import type { Order, Run } from "../src/orca/types.ts"

function order(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "orca-reviewer",
    prompt: `Do ${id}`,
    stage: "returned",
    createdAt: 1,
    ...overrides,
  }
}

function reviewed(id: string, overrides: Partial<Order> = {}): Order {
  return order(id, {
    stage: "returned",
    verify: {
      verdict: "reviewed",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: [],
      at: 1,
    },
    ...overrides,
  })
}

function verifiedWrite(id: string, overrides: Partial<Order> = {}): Order {
  return order(id, {
    files: [`${id}.ts`],
    acceptance: ["bun test"],
    agent: "orca-general",
    stage: "verified",
    verify: {
      verdict: "verified",
      reasons: [],
      checks: [],
      attributed: [`${id}.ts`],
      unattributed: [],
      at: 1,
    },
    ...overrides,
  })
}

function run(orders: Order[], overrides: Partial<Run> = {}): Run {
  return {
    id: "run_test",
    rootSessionID: "root",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    orders,
    decisions: [],
    notified: {},
    ...overrides,
  }
}

describe("report-only classification", () => {
  test("an order with no files is report-only; a declared file makes it a write order", () => {
    expect(isReportOnlyOrder(order("R1"))).toBe(true)
    expect(isReportOnlyOrder(order("W1", { files: ["src/a.ts"] }))).toBe(false)
  })

  test("reviewed needs both a report-only order and a recorded reviewed verdict", () => {
    expect(isReviewedOrder(reviewed("R1"))).toBe(true)
    expect(isReviewedOrder(order("R1"))).toBe(false)
    expect(isReviewedOrder(reviewed("W1", { files: ["src/a.ts"] }))).toBe(false)
  })

  test("a stale reviewed verdict on a failed or running order is not terminal", () => {
    expect(isReviewedOrder(reviewed("R1", { stage: "failed" }))).toBe(false)
    expect(isReviewedOrder(reviewed("R1", { stage: "running" }))).toBe(false)
  })
})

describe("runFinalStanding", () => {
  test("a fan-out run is neutral", () => {
    expect(runFinalStanding(run([reviewed("R1")], { fanout: true }))).toBe("neutral")
    expect(runFinalStanding(run([verifiedWrite("W1")], { fanout: true }))).toBe("neutral")
  })

  test("a run made only of reviewed reports is neutral", () => {
    expect(runFinalStanding(run([reviewed("R1"), reviewed("R2")]))).toBe("neutral")
  })

  test("an unreviewed, failed or malformed report-only run blocks", () => {
    expect(runFinalStanding(run([order("R1")]))).toBe("blocking")
    expect(runFinalStanding(run([reviewed("R1", { stage: "failed" })]))).toBe("blocking")
    expect(runFinalStanding(run([]))).toBe("blocking")
  })

  test("a report-only order that claims verified is not proof", () => {
    expect(
      runFinalStanding(
        run([
          order("R1", {
            stage: "verified",
            verify: {
              verdict: "verified",
              reasons: [],
              checks: [],
              attributed: [],
              unattributed: [],
              at: 1,
            },
          }),
        ]),
      ),
    ).toBe("blocking")
  })

  test("a run with a verified write and a reviewed report is proof", () => {
    expect(runFinalStanding(run([verifiedWrite("W1"), reviewed("R1")]))).toBe("proof")
  })

  test("any unverified write order or unreviewed report blocks proof", () => {
    expect(
      runFinalStanding(
        run([verifiedWrite("W1"), order("W2", { files: ["W2.ts"], stage: "returned" })]),
      ),
    ).toBe("blocking")
    expect(
      runFinalStanding(run([verifiedWrite("W1"), order("R1")])),
    ).toBe("blocking")
  })

  test("writeOrders returns only orders with declared files", () => {
    const write = verifiedWrite("W1")
    const report = reviewed("R1")
    expect(writeOrders(run([write, report])).map((entry) => entry.id)).toEqual(["W1"])
  })

  test("neutral runs do not count toward or exhaust a helper run cap", () => {
    // The helpers are unbounded by design: neutral evidence is inspected per
    // run, so an arbitrary number of neutral runs stays neutral.
    for (let index = 0; index < 100; index += 1) {
      expect(runFinalStanding(run([reviewed(`R${index}`)]))).toBe("neutral")
      expect(runFinalStanding(run([reviewed(`F${index}`)], { fanout: true }))).toBe("neutral")
    }
  })
})

describe("reviewRunEvidence", () => {
  test("is undefined for fan-out runs, runs with a write order and empty runs", () => {
    expect(reviewRunEvidence(run([reviewed("R1")], { fanout: true }))).toBeUndefined()
    expect(reviewRunEvidence(run([verifiedWrite("W1")]))).toBeUndefined()
    expect(reviewRunEvidence(run([verifiedWrite("W1"), reviewed("R1")]))).toBeUndefined()
    expect(reviewRunEvidence(run([]))).toBeUndefined()
  })

  test("returns one fingerprint per order and the union of unattributed paths", () => {
    const first = reviewed("R1")
    first.verify = { ...first.verify!, fingerprint: "fp1", unattributed: ["b.ts", "a.ts"] }
    const second = reviewed("R2")
    second.verify = { ...second.verify!, fingerprint: undefined, unattributed: ["a.ts", "c.ts"] }

    expect(reviewRunEvidence(run([first, second]))).toEqual({
      fingerprints: ["fp1", undefined],
      unattributed: ["a.ts", "b.ts", "c.ts"],
    })
  })
})
