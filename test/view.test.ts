import { describe, expect, test } from "bun:test"
import { toView } from "../src/orca/types.ts"
import type { Run } from "../src/orca/types.ts"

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
        agent: "orca-general",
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
    expect("stale" in view.orders[0]!).toBe(false)
    expect(view.orders[0]!.reasons).toEqual([])
  })

  test("marks a verified order stale when the tree changed", () => {
    const view = toView(verifiedRun("old"), "new")

    expect(view.orders[0]!.stale).toBe(true)
    expect("verdict" in view.orders[0]!).toBe(false)
    expect(view.orders[0]!.reasons).toContain("tree changed since verification")
  })

  test("treats an unavailable current fingerprint as stale, not verified", () => {
    const view = toView(verifiedRun("old"), undefined)

    expect("verdict" in view.orders[0]!).toBe(false)
    expect(view.orders[0]!.stale).toBe(true)
    expect(view.orders[0]!.reasons).toContain("current tree state unavailable")
  })

  test("fails a legacy verdict with no fingerprint closed even when the current tree is unavailable", () => {
    const run = verifiedRun()
    delete run.orders[0]!.verify!.fingerprint

    const unavailable = toView(run, undefined)
    expect("verdict" in unavailable.orders[0]!).toBe(false)
    expect(unavailable.orders[0]!.stale).toBe(true)
    expect(unavailable.orders[0]!.reasons).toContain("current tree state unavailable")

    // A readable current tree does not make an unfingerprinted verdict current either.
    const available = toView(run, "current")
    expect("verdict" in available.orders[0]!).toBe(false)
    expect(available.orders[0]!.stale).toBe(true)
  })
})

describe("toView model and usage", () => {
  test("uses the child's actual model, never the requested model as a substitute", () => {
    const run = verifiedRun("old")
    run.orders[0]!.model = "requested/model#high"

    const requestedOnly = toView(run, "old")
    expect("model" in requestedOnly.orders[0]!).toBe(false)

    run.orders[0]!.sessionModel = "actual/model#low"
    const actual = toView(run, "old")
    expect(actual.orders[0]!.model).toBe("actual/model#low")
  })

  test("keeps a real zero total and omits unavailable or invalid usage", () => {
    const run = verifiedRun("old")
    run.orders[0]!.tokens = 0

    expect(toView(run, "old").orders[0]!.tokens).toBe(0)

    run.orders[0]!.tokens = Number.NaN
    expect("tokens" in toView(run, "old").orders[0]!).toBe(false)

    delete run.orders[0]!.tokens
    expect("tokens" in toView(run, "old").orders[0]!).toBe(false)
  })

  test("exposes a five-part breakdown and host cost without zero-filling unknowns", () => {
    const run = verifiedRun("old")
    const target = run.orders[0]!
    target.usage = {
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    }
    target.cost = 0

    expect(toView(run, "old").orders[0]!.usage).toEqual(target.usage)
    expect(toView(run, "old").orders[0]!.cost).toBe(0)

    target.usage = {
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: Number.NaN,
      cacheWrite: 5,
    }
    target.cost = -1
    const unknown = toView(run, "old").orders[0]!
    expect("usage" in unknown).toBe(false)
    expect("cost" in unknown).toBe(false)
  })
})

describe("toView optional fields", () => {
  test("omits every absent optional order and decision field", () => {
    const run: Run = {
      id: "run_optional",
      rootSessionID: "root",
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      orders: [
        {
          id: "W1",
          goal: "queued",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "wait",
          stage: "queued",
          createdAt: 1,
        },
        {
          id: "W2",
          goal: "running",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "run",
          stage: "running",
          childSessionID: "ses_child",
          createdAt: 1,
          startedAt: 2,
        },
        {
          id: "W3",
          goal: "returned",
          files: [],
          acceptance: [],
          agent: "orca-general",
          prompt: "return",
          stage: "returned",
          note: "status: done",
          createdAt: 1,
          returnedAt: 3,
        },
      ],
      decisions: [
        { id: "d_open", question: "Ship?", options: ["Yes", "No"], status: "open", at: 1 },
        {
          id: "d_answered",
          question: "Which?",
          options: ["A", "B"],
          recommendation: "A",
          status: "answered",
          answer: "A",
          at: 2,
        },
        {
          id: "d_recommended",
          question: "Recommend?",
          options: ["X"],
          recommendation: "X",
          status: "open",
          at: 3,
        },
      ],
      notified: {},
    }

    const view = toView(run, undefined)
    const [queued, running, returned] = view.orders

    for (const order of [queued!, running!, returned!]) {
      expect("verdict" in order).toBe(false)
      expect("stale" in order).toBe(false)
      expect("usage" in order).toBe(false)
      expect("cost" in order).toBe(false)
    }
    expect("childSessionID" in queued!).toBe(false)
    expect("note" in queued!).toBe(false)
    expect("returnedAt" in queued!).toBe(false)
    expect("note" in running!).toBe(false)
    expect("returnedAt" in running!).toBe(false)
    expect(running!.childSessionID).toBe("ses_child")
    expect("childSessionID" in returned!).toBe(false)
    expect(returned!.note).toBe("status: done")
    expect(returned!.returnedAt).toBe(3)

    const [open, answered, recommended] = view.decisions
    expect("recommendation" in open!).toBe(false)
    expect("answer" in open!).toBe(false)
    expect(answered!).toMatchObject({ recommendation: "A", answer: "A" })
    expect("answer" in answered!).toBe(true)
    expect("answer" in recommended!).toBe(false)

    for (const value of [view, ...view.orders, ...view.decisions]) {
      for (const entry of Object.values(value)) {
        expect(entry).not.toBeUndefined()
      }
    }
  })
})

describe("toView report-only reviews", () => {
  test("keeps a reviewed order's returned stage but omits it from the proof-verdict field", () => {
    const run = verifiedRun("same")
    const order = run.orders[0]!
    order.files = []
    order.agent = "orca-reviewer"
    order.stage = "returned"
    order.verify = {
      verdict: "reviewed",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: [],
      fingerprint: "same",
      at: 2,
    }

    const view = toView(run, "same")

    expect(view.orders[0]!.stage).toBe("returned")
    // The RPC proof-verdict enum has no `reviewed`; the view stays valid and
    // the review is carried by status.ts's `recorded` evidence instead.
    expect("verdict" in view.orders[0]!).toBe(false)
    expect("stale" in view.orders[0]!).toBe(false)
  })
})
