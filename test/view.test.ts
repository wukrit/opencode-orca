import { describe, expect, test } from "bun:test"
import { toView } from "../src/foreman/types.ts"
import type { Run } from "../src/foreman/types.ts"

function verifiedRun(fingerprint = "old"): Run {
  return {
    id: "run_1",
    rootSessionID: "root",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    orders: [
      {
        id: "W1",
        goal: "change a",
        files: ["src/a.ts"],
        acceptance: ["bun test"],
        agent: "foreman-general",
        prompt: "do it",
        stage: "verified",
        createdAt: 1,
        verify: {
          verdict: "verified",
          reasons: [],
          checks: [{ name: "bun test", passed: true, outputTail: "ok" }],
          attributed: ["src/a.ts"],
          unattributed: [],
          fingerprint,
          at: 2,
        },
      },
    ],
    decisions: [],
    notified: {},
  }
}

describe("toView verification staleness", () => {
  test("keeps verified when the tree fingerprint matches", () => {
    const view = toView(verifiedRun("old"), "old")

    expect(view.orders[0]!.verdict).toBe("verified")
    expect(view.orders[0]!.stale).toBeUndefined()
    expect(view.orders[0]!.reasons).toEqual([])
  })

  test("marks a verified order stale when the tree changed", () => {
    const view = toView(verifiedRun("old"), "new")

    expect(view.orders[0]!.stale).toBe(true)
    expect(view.orders[0]!.verdict).toBeUndefined()
    expect(view.orders[0]!.reasons).toContain("tree changed since verification")
  })

  test("treats an unavailable current fingerprint as stale, not verified", () => {
    const view = toView(verifiedRun("old"), undefined)

    expect(view.orders[0]!.verdict).toBeUndefined()
    expect(view.orders[0]!.stale).toBe(true)
    expect(view.orders[0]!.reasons).toContain("current tree state unavailable")
  })
})
