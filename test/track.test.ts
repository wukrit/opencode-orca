import { describe, expect, test } from "bun:test"
import { applySubagentReport, stripBackgroundWrapper, subagentReportPatch } from "../src/foreman/track.ts"
import type { Order, Run } from "../src/foreman/types.ts"

function order(id: string, childSessionID: string): Order {
  return {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "foreman-general",
    prompt: `Do ${id}`,
    stage: "running",
    createdAt: 1,
    childSessionID,
  }
}

function run(orders: Order[]): Run {
  return {
    id: "run_test",
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
    orders,
    decisions: [],
    notified: {},
  }
}

describe("applySubagentReport", () => {
  test("selects returned, needs-input, and failed", () => {
    const target = run([order("W1", "ses_child_1"), order("W2", "ses_child_2"), order("W3", "ses_child_3")])

    expect(applySubagentReport(target, "ses_child_1", "Done. Changed one file.")).toBe(true)
    expect(target.orders[0]!.stage).toBe("returned")
    expect(target.orders[0]!.note).toBe("Done. Changed one file.")
    expect(typeof target.orders[0]!.returnedAt).toBe("number")

    expect(applySubagentReport(target, "ses_child_2", "status: needs-decision\nShip or hold?")).toBe(true)
    expect(target.orders[1]!.stage).toBe("needs-input")

    expect(applySubagentReport(target, "ses_child_3", "All good", "error")).toBe(true)
    expect(target.orders[2]!.stage).toBe("failed")
  })

  test("treats cancelled and blocked/needs-info reports correctly", () => {
    const target = run([
      order("W1", "ses_child_1"),
      order("W2", "ses_child_2"),
      order("W3", "ses_child_3"),
      order("W4", "ses_child_4"),
    ])

    applySubagentReport(target, "ses_child_1", "partial", "cancelled")
    expect(target.orders[0]!.stage).toBe("failed")

    applySubagentReport(target, "ses_child_2", "status: blocked\nNeed credentials")
    expect(target.orders[1]!.stage).toBe("needs-input")

    applySubagentReport(target, "ses_child_3", "status: needs-info\nWhich repo?")
    expect(target.orders[2]!.stage).toBe("needs-input")

    applySubagentReport(target, "ses_child_4", "status: done\nFinished")
    expect(target.orders[3]!.stage).toBe("returned")
  })

  test("returns false for an unknown child and leaves the run alone", () => {
    const target = run([order("W1", "ses_child_1")])
    const before = structuredClone(target)

    expect(applySubagentReport(target, "ses_unknown", "done")).toBe(false)
    expect(target).toEqual(before)
  })
})

describe("subagent reports", () => {
  test("strips a background-result wrapper", () => {
    const text = '<background-result state="done">\n  Implemented the fix.\n</background-result>'

    expect(stripBackgroundWrapper(text)).toBe("Implemented the fix.")

    const patch = subagentReportPatch(text)
    expect(patch.stage).toBe("returned")
    expect(patch.note).toBe("Implemented the fix.")
  })

  test("keeps only the last 500 characters of the note", () => {
    const text = `${"a".repeat(200)}${"b".repeat(600)}`
    const patch = subagentReportPatch(text)

    expect(patch.note).toHaveLength(500)
    expect(patch.note).toBe(text.slice(-500))
    expect(patch.note.startsWith("b")).toBe(true)
  })

  test("keeps a report with outstanding background work running", () => {
    const patch = subagentReportPatch("Still finishing the shell job", "running")

    expect(patch.stage).toBe("running")
    expect(patch.returnedAt).toBeUndefined()
  })

  test("classifies wrapped needs-input reports after stripping", () => {
    const text = '<background-result state="done">\nstatus: needs-decision\nPick one\n</background-result>'
    const patch = subagentReportPatch(text)

    expect(patch.stage).toBe("needs-input")
    expect(patch.note).toBe("status: needs-decision\nPick one")
  })
})
