import { describe, expect, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import { scanReturnedOrders } from "../src/orca/mission/lifecycle.ts"
import {
  applySubagentReport,
  backgroundResultState,
  flushPendingReports,
  reconcileRuns,
  reportStatusFromNote,
  stripBackgroundWrapper,
  subagentReportPatch,
  trackSessions,
} from "../src/orca/track.ts"
import type { LedgerStore, Order, Run, Stage } from "../src/orca/types.ts"

function order(id: string, childSessionID?: string): Order {
  const result: Order = {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "orca-general",
    prompt: `Do ${id}`,
    stage: "running",
    createdAt: 1,
  }
  if (childSessionID) result.childSessionID = childSessionID
  return result
}

function run(orders: Order[], id = "run_test"): Run {
  return {
    id,
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
    orders,
    decisions: [],
    notified: {},
  }
}

function verifiedResult(): Order["verify"] {
  return {
    verdict: "verified",
    reasons: [],
    checks: [],
    attributed: [],
    unattributed: [],
    at: 1,
  }
}

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  check: () => boolean,
  label = "condition",
  attempts = 200,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

class FakeStore {
  readonly runs: Run[]
  openRuns: Run[] = []
  findCalls = 0
  setStageCalls = 0
  updateCalls = 0
  activeCalls = 0
  listOpenCalls = 0
  failNextSetStage = false

  constructor(runs: Run[] = []) {
    this.runs = runs
  }

  async get(runID: string): Promise<Run | undefined> {
    return this.runs.find((candidate) => candidate.id === runID)
  }

  async findByChild(childSessionID: string): Promise<{ run: Run; order: Order } | undefined> {
    this.findCalls += 1
    for (const candidate of this.runs) {
      const order = candidate.orders.find((entry) => entry.childSessionID === childSessionID)
      if (order) return { run: candidate, order }
    }
    return undefined
  }

  async listOpen(): Promise<Run[]> {
    this.listOpenCalls += 1
    // A restart sees a snapshot; live writes after `listOpen` must not mutate it.
    return structuredClone(this.openRuns)
  }

  async active(): Promise<Run | undefined> {
    this.activeCalls += 1
    return undefined
  }

  async update(runID: string, mutate: (run: Run) => void): Promise<Run | undefined> {
    this.updateCalls += 1
    const target = this.runs.find((candidate) => candidate.id === runID)
    if (!target) return undefined

    const next = structuredClone(target)
    mutate(next)
    const byId = new Map(next.orders.map((entry) => [entry.id, entry]))
    // Preserve the order objects the tests hold so assertions see the update.
    for (const entry of target.orders) {
      const updated = byId.get(entry.id)
      if (updated) Object.assign(entry, updated)
    }
    target.decisions = next.decisions
    target.notified = next.notified
    target.updatedAt = next.updatedAt
    target.revision += 1
    return target
  }

  async setStage(
    runID: string,
    orderID: string,
    stage: Stage,
    patch?: Partial<Order>,
  ): Promise<Run | undefined> {
    this.setStageCalls += 1
    if (this.failNextSetStage) {
      this.failNextSetStage = false
      throw new Error("setStage failed")
    }
    const target = this.runs.find((candidate) => candidate.id === runID)
    const targetOrder = target?.orders.find((candidate) => candidate.id === orderID)
    if (!target || !targetOrder) return undefined
    if (patch) Object.assign(targetOrder, patch)
    targetOrder.stage = stage
    if (stage !== "verified") targetOrder.verify = undefined
    // Mirror the durable ledger so tests exercise the production timing path.
    const now = Date.now()
    if (stage === "running" && targetOrder.startedAt === undefined) targetOrder.startedAt = now
    if (
      (stage === "returned" || stage === "needs-input") &&
      targetOrder.returnedAt === undefined
    ) {
      targetOrder.returnedAt = now
    }
    target.revision += 1
    return target
  }
}

/**
 * A store whose first `findByChild` after the gate is armed resolves a snapshot
 * captured before the gate. This models a lookup that races a live write: the
 * caller sees the pre-terminal order while the durable order has moved on.
 */
class GatedFindStore extends FakeStore {
  gate?: Promise<void>
  armed = false
  gated = false

  async findByChild(
    childSessionID: string,
  ): Promise<{ run: Run; order: Order } | undefined> {
    const found = await super.findByChild(childSessionID)
    if (!this.armed || !this.gate || this.gated) return found
    this.gated = true
    const snapshot = found ? { run: found.run, order: { ...found.order } } : undefined
    await this.gate
    return snapshot
  }
}

function makeFeed() {
  const queue: any[] = []
  let resolveNext: ((result: IteratorResult<any>) => void) | undefined
  let done = false

  const iterator: AsyncIterator<any> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (done) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    return() {
      done = true
      const resolve = resolveNext
      resolveNext = undefined
      resolve?.({ value: undefined, done: true })
      return Promise.resolve({ value: undefined, done: true })
    },
  }

  const iterable: AsyncIterable<any> = {
    [Symbol.asyncIterator]() {
      return iterator
    },
  }

  return {
    iterable,
    push(event: any) {
      if (done) return
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    end() {
      void iterator.return?.()
    },
  }
}

function trackerContext(
  feed: ReturnType<typeof makeFeed>,
  sessions: Record<string, any> = {},
): OrcaContext {
  return {
    event: {
      subscribe: (options: any) => {
        options?.signal?.addEventListener("abort", () => feed.end())
        return feed.iterable
      },
    },
    session: {
      get: async ({ sessionID }: any) => sessions[sessionID],
      context: async () => [],
    },
  } as unknown as OrcaContext
}

function reconcileContext(
  sessions: Record<string, any>,
  contexts: Record<string, any[]> = {},
): OrcaContext {
  return {
    session: {
      get: async ({ sessionID }: any) => sessions[sessionID],
      context: async ({ sessionID }: any) => contexts[sessionID] ?? [],
    },
  } as unknown as OrcaContext
}

function synthetic(
  childID: string,
  text: string,
  state = "completed",
): any {
  return {
    type: "session.synthetic",
    data: {
      sessionID: "ses_root",
      text,
      metadata: { source: "subagent", childID, state },
    },
  }
}

function inboxSynthetic(childID: string, text: string, state = "completed"): any {
  return {
    type: "session.inbox.enqueued",
    data: {
      sessionID: "ses_root",
      inboxID: "msg_inbox_1",
      item: {
        type: "synthetic",
        payload: {
          text,
          description: "child report",
          metadata: { source: "subagent", childID, state },
        },
        delivery: "steer",
      },
    },
  }
}

function usageEvent(
  childID: string,
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } },
  cost: unknown = 0,
): any {
  return {
    type: "session.usage.updated",
    data: { sessionID: childID, cost, tokens },
  }
}

function modelEvent(childID: string, model: unknown): any {
  return {
    type: "session.model.selected",
    data: { sessionID: childID, model },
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

  test("treats needs-review and needs-agent as attention, not returned work", () => {
    const target = run([
      order("W1", "ses_child_1"),
      order("W2", "ses_child_2"),
      order("W3", "ses_child_3"),
    ])

    applySubagentReport(target, "ses_child_1", "status: needs-review\nDiff is outside scope")
    expect(target.orders[0]!.stage).toBe("needs-input")

    applySubagentReport(target, "ses_child_2", "status: needs-agent\nMaster must decide")
    expect(target.orders[1]!.stage).toBe("needs-input")

    // Doctrine puts the status block after the summary, not at character zero.
    applySubagentReport(
      target,
      "ses_child_3",
      "summary: reworked the parser\nfiles: src/parser.ts (modified)\nstatus: needs-review",
    )
    expect(target.orders[2]!.stage).toBe("needs-input")
  })

  test("ignores a status token that is only part of prose", () => {
    const target = run([order("W1", "ses_child_1")])

    applySubagentReport(target, "ses_child_1", "I fixed the status: needs-review label in the UI.")

    expect(target.orders[0]!.stage).toBe("returned")
  })

  test("clears a previous verification when a report is applied", () => {
    const target = run([order("W1", "ses_child_1")])
    target.orders[0]!.stage = "verified"
    target.orders[0]!.verify = verifiedResult()

    expect(applySubagentReport(target, "ses_child_1", "Done again")).toBe(true)
    expect(target.orders[0]!.verify).toBeUndefined()
  })

  test("returns false for an unknown child and leaves the run alone", () => {
    const target = run([order("W1", "ses_child_1")])
    const before = structuredClone(target)

    expect(applySubagentReport(target, "ses_unknown", "done")).toBe(false)
    expect(target).toEqual(before)
  })
})

describe("subagent reports", () => {
  test("exposes the footer status verify needs for a well-formed done report", () => {
    expect(reportStatusFromNote("summary: reviewed the diff\nstatus: done")).toBe("done")
    expect(reportStatusFromNote("status: needs-review")).toBe("needs-review")
    // No footer is not a done report; verify must not turn it into `reviewed`.
    expect(reportStatusFromNote("looks fine to me")).toBeUndefined()
  })

  test("strips a background-result wrapper", () => {
    const text = '<background-result state="done">\n  Implemented the fix.\n</background-result>'

    expect(stripBackgroundWrapper(text)).toBe("Implemented the fix.")

    const patch = subagentReportPatch(text)
    expect(patch.stage).toBe("returned")
    expect(patch.note).toBe("Implemented the fix.")
  })

  test("reads the wrapper state attribute", () => {
    expect(backgroundResultState('<background-result state="running">work</background-result>')).toBe(
      "running",
    )
    expect(backgroundResultState("<background-result state='completed'>work</background-result>")).toBe(
      "completed",
    )
    expect(backgroundResultState('<background-result kind="subagent">work</background-result>')).toBeUndefined()
    expect(backgroundResultState("plain report")).toBeUndefined()
  })

  test("prefers the wrapper state over metadata", () => {
    const running = subagentReportPatch(
      '<background-result state="running">\nStill working\n</background-result>',
      "completed",
    )
    expect(running.stage).toBe("running")
    expect(running.returnedAt).toBeUndefined()

    const completed = subagentReportPatch(
      '<background-result state="completed">\nFinished\n</background-result>',
      "running",
    )
    expect(completed.stage).toBe("returned")
    expect(typeof completed.returnedAt).toBe("number")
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

  test("keeps a needs-decision question and recommendation actionable", () => {
    const text = [
      "summary: parser behavior needs a choice",
      "files: src/orca/track.ts (modified)",
      "checks: bun test — passed",
      "followups: none",
      "status: needs-decision",
      "decision: Keep the current parser? | extend it | replace it | extend it, smallest diff",
    ].join("\n")

    const patch = subagentReportPatch(text)

    expect(patch.stage).toBe("needs-input")
    expect(patch.note).toContain("needs-decision")
    expect(patch.note).toContain("Keep the current parser?")
    expect(patch.note).toContain("extend it, smallest diff")
    expect(typeof patch.returnedAt).toBe("number")
  })

  test("the final status block wins over an earlier quoted one", () => {
    // A child may quote the verdict it was replying to before its own block.
    const addressed = [
      "> status: needs-review",
      "> summary: diff was outside scope",
      "",
      "status: done",
      "summary: scope fixed",
    ].join("\n")
    expect(subagentReportPatch(addressed).stage).toBe("returned")

    const stillOpen = [
      "status: done",
      "summary: initial pass",
      "",
      "status: needs-review",
      "summary: found a regression",
    ].join("\n")
    expect(subagentReportPatch(stillOpen).stage).toBe("needs-input")
  })

  test("does not read the footer status menu as a verdict", () => {
    const text = [
      "status: needs-decision",
      "summary: which parser?",
      "decision: Extend or replace? | extend | replace | extend",
      "",
      "status: done|blocked|needs-agent|needs-decision|needs-info|needs-review",
      "summary: files: checks: followups: decision:",
    ].join("\n")

    const patch = subagentReportPatch(text)

    expect(patch.stage).toBe("needs-input")
    expect(patch.note).toContain("needs-decision")
  })
})

describe("trackSessions reports", () => {
  test("wrapper state running wins over metadata completed", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(
        synthetic(
          "ses_child_1",
          '<background-result state="running">\nStill working\n</background-result>',
          "completed",
        ),
      )
      await waitFor(() => targetOrder.note === "Still working", "running report")

      expect(targetOrder.stage).toBe("running")
      expect(targetOrder.returnedAt).toBeUndefined()
    } finally {
      stop()
    }
  })

  test("wrapper state completed returns even when metadata says running", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(
        synthetic(
          "ses_child_1",
          '<background-result state="completed">\nFinished\n</background-result>',
          "running",
        ),
      )
      await waitFor(() => targetOrder.stage === "returned", "returned report")

      expect(targetOrder.note).toBe("Finished")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("finds an older run's child while a newer run is active", async () => {
    const olderOrder = order("W1", "ses_old")
    const older = run([olderOrder], "run_older")
    const newerOrder = order("W1", "ses_new")
    const newer = run([newerOrder], "run_newer")
    const store = new FakeStore([older, newer])
    store.active = async () => newer
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_old", "Older child finished"))
      await waitFor(() => olderOrder.stage === "returned", "older run report")

      expect(olderOrder.note).toBe("Older child finished")
      expect(newerOrder.stage).toBe("running")
      expect(store.activeCalls).toBe(0)
    } finally {
      stop()
    }
  })

  test("buffers a pre-bind report and flushes it after binding", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_late", "Finished before binding"))
      await waitFor(() => store.findCalls === 1, "unmatched lookup")
      await sleep(1)

      expect(await flushPendingReports("ses_late", store as unknown as LedgerStore)).toBe(false)

      targetOrder.childSessionID = "ses_late"
      expect(await flushPendingReports("ses_late", store as unknown as LedgerStore)).toBe(true)
      expect(targetOrder.stage).toBe("returned")
      expect(targetOrder.note).toBe("Finished before binding")

      expect(await flushPendingReports("ses_late", store as unknown as LedgerStore)).toBe(false)
    } finally {
      stop()
    }
  })

  test("execution.started resumes needs-input and returned orders", async () => {
    const needsInput = {
      ...order("W1", "ses_child_1"),
      stage: "needs-input" as Stage,
      note: "waiting for a decision",
      returnedAt: 10,
    }
    const returned = {
      ...order("W2", "ses_child_2"),
      stage: "returned" as Stage,
      note: "done",
      returnedAt: 20,
    }
    const target = run([needsInput, returned])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_2" } })
      await waitFor(
        () => needsInput.stage === "running" && returned.stage === "running",
        "resumed orders",
      )

      expect(needsInput.note).toBe("resumed")
      expect(needsInput.returnedAt).toBeUndefined()
      expect(returned.note).toBe("resumed")
      expect(returned.returnedAt).toBeUndefined()
    } finally {
      stop()
    }
  })

  test("a needs-decision return resumes the same child with the answer", async () => {
    const targetOrder = order("W1", "ses_child_1")
    targetOrder.stage = "verified"
    targetOrder.verify = verifiedResult()
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(
        synthetic(
          "ses_child_1",
          [
            "summary: parser behavior needs a choice",
            "status: needs-decision",
            "decision: Keep the current parser? | extend it | replace it | extend it",
          ].join("\n"),
        ),
      )
      await waitFor(() => targetOrder.stage === "needs-input", "decision report")

      expect(targetOrder.note).toContain("Keep the current parser?")
      expect(typeof targetOrder.returnedAt).toBe("number")
      expect(targetOrder.verify).toBeUndefined()
      expect(target.orders).toHaveLength(1)

      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      await waitFor(() => targetOrder.stage === "running", "resumed same child")

      expect(targetOrder.childSessionID).toBe("ses_child_1")
      expect(targetOrder.note).toBe("resumed")
      expect(targetOrder.returnedAt).toBeUndefined()
      expect(target.orders).toHaveLength(1)
    } finally {
      stop()
    }
  })

  test("a new report drops a previous verification", async () => {
    const targetOrder = order("W1", "ses_child_1")
    targetOrder.stage = "verified"
    targetOrder.verify = verifiedResult()
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_child_1", "More work landed"))
      await waitFor(() => targetOrder.stage === "returned", "report after verify")

      expect(targetOrder.verify).toBeUndefined()
      expect(targetOrder.note).toBe("More work landed")
    } finally {
      stop()
    }
  })

  test("resuming a child drops a previous verification", async () => {
    const targetOrder = order("W1", "ses_child_1")
    targetOrder.stage = "needs-input"
    targetOrder.verify = verifiedResult()
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      await waitFor(() => targetOrder.stage === "running", "resumed child")

      expect(targetOrder.verify).toBeUndefined()
      expect(targetOrder.note).toBe("resumed")
    } finally {
      stop()
    }
  })

  test("applies a subagent report delivered as an inbox item", async () => {
    const target = order("W1", "ses_child_1")
    const targetRun = run([target])
    const store = new FakeStore([targetRun])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(inboxSynthetic("ses_child_1", "status: done\nFinished"))
      await waitFor(() => target.stage === "returned", "inbox report")

      expect(target.note).toBe("status: done\nFinished")
    } finally {
      stop()
    }
  })

  test("applies one report once when both live channels deliver it", async () => {
    for (const deliver of [
      [inboxSynthetic, synthetic],
      [synthetic, inboxSynthetic],
    ] as const) {
      const targetOrder = order("W1", "ses_child_1")
      const target = run([targetOrder])
      const store = new FakeStore([target])
      const feed = makeFeed()
      // The child went idle before the stored report, so the second channel is a
      // repeated delivery, not a new execution. This drives `ranAgainAfter`.
      const sessions = { ses_child_1: { time: { idle: 1 } } }
      const stop = await trackSessions(
        trackerContext(feed, sessions),
        store as unknown as LedgerStore,
      )

      try {
        feed.push(deliver[0]("ses_child_1", "One delivery"))
        await waitFor(() => targetOrder.stage === "returned", "first channel report")
        expect(store.setStageCalls).toBe(1)
        expect(typeof targetOrder.returnedAt).toBe("number")

        feed.push(deliver[1]("ses_child_1", "One delivery"))
        await sleep(10)

        expect(store.setStageCalls).toBe(1)
        expect(targetOrder.stage).toBe("returned")
        expect(targetOrder.note).toBe("One delivery")
      } finally {
        stop()
      }
    }
  })

  test("retries a delivery whose first persist failed", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)
    const realError = console.error
    console.error = () => undefined

    try {
      store.failNextSetStage = true
      feed.push(synthetic("ses_child_1", "One delivery"))
      await waitFor(() => store.setStageCalls === 1, "failed write")
      await sleep(1)

      // Nothing was persisted, so a late duplicate of the same text must retry
      // rather than be suppressed as already applied.
      expect(targetOrder.stage).toBe("running")

      feed.push(synthetic("ses_child_1", "One delivery"))
      await waitFor(() => targetOrder.stage === "returned", "retried delivery")

      expect(store.setStageCalls).toBe(2)
      expect(targetOrder.note).toBe("One delivery")
    } finally {
      console.error = realError
      stop()
    }
  })

  test("bounds live delivery evidence so old children are forgotten", async () => {
    const orders = Array.from({ length: 101 }, (_, index) =>
      order(`W${index + 1}`, `ses_child_${index}`),
    )
    const target = run(orders)
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      for (let index = 0; index < 101; index += 1) {
        feed.push(synthetic(`ses_child_${index}`, `Report ${index}`))
      }
      await waitFor(() => store.setStageCalls >= 101, "bounded reports")

      // The oldest child fell out of the window, so its duplicate is treated as
      // new work. Bounded retention accepts that instead of leaking forever.
      feed.push(synthetic("ses_child_0", "Report 0"))
      await waitFor(() => store.setStageCalls === 102, "evicted child report")

      // The newest child is still remembered and stays suppressed.
      feed.push(synthetic("ses_child_100", "Report 100"))
      await sleep(10)
      expect(store.setStageCalls).toBe(102)
    } finally {
      stop()
    }
  })

  test("applies identical text again when a later execution produced it", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => targetOrder.stage === "returned", "first report")

      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      await waitFor(() => targetOrder.stage === "running", "later execution")

      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => targetOrder.stage === "returned", "second report")

      expect(store.setStageCalls).toBe(3)
      expect(targetOrder.note).toBe("Same report")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("applies identical text when the child's idle time proves a later execution", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const sessions: Record<string, any> = {}
    const stop = await trackSessions(
      trackerContext(feed, sessions),
      store as unknown as LedgerStore,
    )

    try {
      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => targetOrder.stage === "returned", "first report")
      const firstReturnedAt = targetOrder.returnedAt!
      expect(store.setStageCalls).toBe(1)

      // No execution.started event; only the child's own idle time shows the
      // report belongs to a later execution.
      sessions.ses_child_1 = { time: { idle: firstReturnedAt + 1_000 } }

      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => store.setStageCalls === 2, "second report")

      expect(targetOrder.stage).toBe("returned")
      expect(targetOrder.note).toBe("Same report")
    } finally {
      stop()
    }
  })

  test("ignores a shutdown interruption but still handles the next event", async () => {
    const interrupted = order("W1", "ses_child_1")
    const reporter = order("W2", "ses_child_2")
    const target = run([interrupted, reporter])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.interrupted",
        data: { sessionID: "ses_child_1", reason: "shutdown" },
      })
      feed.push(synthetic("ses_child_2", "Finished"))
      await waitFor(() => reporter.stage === "returned", "later report")

      expect(interrupted.stage).toBe("running")
      expect(interrupted.returnedAt).toBeUndefined()
    } finally {
      stop()
    }
  })

  test("marks a child failed when its execution fails", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_child_1", error: { message: "boom" } },
      })
      await waitFor(() => targetOrder.stage === "failed", "failed execution")

      expect(targetOrder.note).toBe("boom")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("records a completion time for a failure with no error message", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      // A final report is buffered before the order is bound.
      feed.push(synthetic("ses_no_note", "Old buffered report"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      await sleep(1)

      // Binding lands, then the execution fails with no error message.
      targetOrder.childSessionID = "ses_no_note"
      feed.push({ type: "session.execution.failed", data: { sessionID: "ses_no_note" } })
      await waitFor(() => targetOrder.stage === "failed", "failed execution")

      const failedAt = targetOrder.returnedAt
      expect(targetOrder.note).toBeUndefined()
      expect(typeof failedAt).toBe("number")

      // The older buffered report must not turn the failure into returned.
      expect(await flushPendingReports("ses_no_note", store as unknown as LedgerStore)).toBe(false)
      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBeUndefined()
      expect(targetOrder.returnedAt).toBe(failedAt)
    } finally {
      stop()
    }
  })

  test("keeps terminal evidence so a delayed duplicate cannot resurrect failed work", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => targetOrder.stage === "returned", "first report")

      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_child_1", error: { message: "boom" } },
      })
      await waitFor(() => targetOrder.stage === "failed", "failed execution")
      const failedAt = targetOrder.returnedAt
      expect(typeof failedAt).toBe("number")
      expect(store.setStageCalls).toBe(2)

      // The other live channel delivers the same pre-failure report late.
      feed.push(synthetic("ses_child_1", "Same report"))
      await sleep(10)

      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom")
      expect(targetOrder.returnedAt).toBe(failedAt)
      expect(store.setStageCalls).toBe(2)

      // A new execution is genuinely new work, even for identical text.
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      await waitFor(() => targetOrder.stage === "running", "resumed execution")

      feed.push(synthetic("ses_child_1", "Same report"))
      await waitFor(() => targetOrder.stage === "returned", "new execution report")
      expect(store.setStageCalls).toBe(4)
    } finally {
      stop()
    }
  })

  test("applies a failure that arrived before the child was bound", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_bind_fail", error: { message: "boom" } },
      })
      await waitFor(() => store.findCalls >= 2, "unbound failure")
      await sleep(1)

      // Nothing to bind to yet, so the failure is only buffered.
      expect(targetOrder.stage).toBe("running")
      expect(targetOrder.childSessionID).toBeUndefined()

      await store.setStage(target.id, targetOrder.id, "running", {
        childSessionID: "ses_bind_fail",
      })
      expect(await flushPendingReports("ses_bind_fail", store as unknown as LedgerStore)).toBe(true)

      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom")
      const failedAt = targetOrder.returnedAt
      expect(typeof failedAt).toBe("number")

      // The late error report from the same execution must not overwrite it.
      feed.push(synthetic("ses_bind_fail", "boom", "error"))
      await sleep(10)

      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom")
      expect(targetOrder.returnedAt).toBe(failedAt)
      expect(await flushPendingReports("ses_bind_fail", store as unknown as LedgerStore)).toBe(false)
    } finally {
      stop()
    }
  })

  test("applies an interruption that arrived before the child was bound", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.interrupted",
        data: { sessionID: "ses_bind_interrupted", reason: "user" },
      })
      await waitFor(() => store.findCalls >= 2, "unbound interruption")
      await sleep(1)

      await store.setStage(target.id, targetOrder.id, "running", {
        childSessionID: "ses_bind_interrupted",
      })
      expect(
        await flushPendingReports("ses_bind_interrupted", store as unknown as LedgerStore),
      ).toBe(true)

      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("user")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("a buffered failure supersedes an older buffered report", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_bind_report_then_fail", "Finished first"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      const beforeFailure = store.findCalls
      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_bind_report_then_fail", error: { message: "boom" } },
      })
      // The handler misses once and retries once after buffering the terminal.
      await waitFor(() => store.findCalls >= beforeFailure + 2, "buffered failure")
      await sleep(1)

      await store.setStage(target.id, targetOrder.id, "running", {
        childSessionID: "ses_bind_report_then_fail",
      })
      expect(
        await flushPendingReports("ses_bind_report_then_fail", store as unknown as LedgerStore),
      ).toBe(true)

      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom")
      // The binding used setStage; the buffered terminal applied through the
      // serialized flush write, exactly once.
      expect(store.setStageCalls).toBe(1)
      expect(store.updateCalls).toBe(1)
    } finally {
      stop()
    }
  })

  test("a buffered failure cannot overwrite a newer report that already landed", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_bind_old_fail", error: { message: "boom" } },
      })
      await waitFor(() => store.findCalls >= 2, "unbound failure")
      await sleep(1)

      targetOrder.childSessionID = "ses_bind_old_fail"
      targetOrder.stage = "returned"
      targetOrder.note = "newer work"
      targetOrder.returnedAt = Date.now() + 1_000

      expect(await flushPendingReports("ses_bind_old_fail", store as unknown as LedgerStore)).toBe(
        false,
      )
      expect(targetOrder.stage).toBe("returned")
      expect(targetOrder.note).toBe("newer work")
    } finally {
      stop()
    }
  })

  test("a new execution drops buffered failure evidence before binding", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.failed",
        data: { sessionID: "ses_bind_new_exec", error: { message: "boom" } },
      })
      await waitFor(() => store.findCalls >= 2, "unbound failure")
      await sleep(5)
      const beforeStart = store.findCalls
      feed.push({
        type: "session.execution.started",
        data: { sessionID: "ses_bind_new_exec" },
      })
      await waitFor(() => store.findCalls > beforeStart, "new execution")
      await sleep(1)

      await store.setStage(target.id, targetOrder.id, "running", {
        childSessionID: "ses_bind_new_exec",
      })
      expect(await flushPendingReports("ses_bind_new_exec", store as unknown as LedgerStore)).toBe(
        false,
      )
      expect(targetOrder.stage).toBe("running")
    } finally {
      stop()
    }
  })

  test("marks a child failed when a non-shutdown execution is interrupted", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.execution.interrupted",
        data: { sessionID: "ses_child_1", reason: "user" },
      })
      await waitFor(() => targetOrder.stage === "failed", "interrupted execution")

      expect(targetOrder.note).toBe("user")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("ignores execution.started for a stage that cannot resume", async () => {
    const targetOrder = {
      ...order("W1", "ses_child_1"),
      stage: "verified" as Stage,
      note: "already done",
      returnedAt: 10,
      verify: verifiedResult(),
    }
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_child_1" } })
      await sleep(5)

      expect(targetOrder.stage).toBe("verified")
      expect(targetOrder.note).toBe("already done")
      expect(targetOrder.returnedAt).toBe(10)
      expect(store.setStageCalls).toBe(0)
    } finally {
      stop()
    }
  })
})

describe("trackSessions usage", () => {
  test("stores the host's absolute token total and is idempotent on a duplicate event", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      const first = usageEvent("ses_child_1", {
        input: 10,
        output: 20,
        reasoning: 30,
        cache: { read: 40, write: 50 },
      })
      feed.push(first)
      await waitFor(() => targetOrder.tokens === 150, "initial usage")
      const updates = store.updateCalls

      feed.push(first)
      await sleep(5)

      // Absolute totals replace; a replayed event must not add 150 again.
      expect(targetOrder.tokens).toBe(150)
      expect(store.updateCalls).toBe(updates)

      feed.push(usageEvent("ses_child_1", {
        input: 100,
        output: 100,
        reasoning: 100,
        cache: { read: 100, write: 100 },
      }))
      await waitFor(() => targetOrder.tokens === 500, "updated usage")
      expect(targetOrder.tokens).toBe(500)

      // An older event that arrives late must not rewind a cumulative total.
      feed.push(usageEvent("ses_child_1", {
        input: 1,
        output: 2,
        reasoning: 3,
        cache: { read: 4, write: 5 },
      }))
      await sleep(5)
      expect(targetOrder.tokens).toBe(500)
    } finally {
      stop()
    }
  })

  test("stores the five-part breakdown and host cost, with every part and the cost forward-only", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(
        usageEvent(
          "ses_child_1",
          { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } },
          0.25,
        ),
      )
      await waitFor(() => targetOrder.usage?.input === 10, "initial breakdown")
      expect(targetOrder.usage).toEqual({
        input: 10,
        output: 20,
        reasoning: 30,
        cacheRead: 40,
        cacheWrite: 50,
      })
      expect(targetOrder.tokens).toBe(150)
      expect(targetOrder.cost).toBe(0.25)

      const updates = store.updateCalls
      feed.push(
        usageEvent(
          "ses_child_1",
          { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } },
          0.25,
        ),
      )
      await sleep(5)
      expect(store.updateCalls).toBe(updates)
      expect(targetOrder.usage?.input).toBe(10)
      expect(targetOrder.cost).toBe(0.25)

      // One part is newer while the rest are stale: each part moves forward
      // independently, and the lower cost does not rewind the stored one.
      feed.push(
        usageEvent(
          "ses_child_1",
          { input: 50, output: 1, reasoning: 1, cache: { read: 1, write: 1 } },
          0.1,
        ),
      )
      await waitFor(() => targetOrder.usage?.input === 50, "forward-only breakdown")
      expect(targetOrder.usage).toEqual({
        input: 50,
        output: 20,
        reasoning: 30,
        cacheRead: 40,
        cacheWrite: 50,
      })
      expect(targetOrder.tokens).toBe(190)
      expect(targetOrder.cost).toBe(0.25)

      // A malformed cost must not block a valid token update.
      feed.push(
        usageEvent(
          "ses_child_1",
          { input: 60, output: 20, reasoning: 30, cache: { read: 40, write: 50 } },
          "unavailable",
        ),
      )
      await waitFor(() => targetOrder.usage?.input === 60, "tokens despite bad cost")
      expect(targetOrder.cost).toBe(0.25)

      // A malformed token payload must not block a valid cost update.
      feed.push({
        type: "session.usage.updated",
        data: { sessionID: "ses_child_1", cost: 0.75, tokens: { input: 1 } },
      })
      await waitFor(() => targetOrder.cost === 0.75, "cost despite bad tokens")
      expect(targetOrder.usage?.input).toBe(60)
    } finally {
      stop()
    }
  })

  test("keeps a real zero and ignores an unavailable payload instead of zero-filling", async () => {
    const targetOrder = order("W1", "ses_child_1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push({
        type: "session.usage.updated",
        data: { sessionID: "ses_child_1", cost: 0, tokens: {} },
      })
      await sleep(5)
      expect(targetOrder.tokens).toBeUndefined()

      feed.push(usageEvent("ses_child_1", {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }))
      await waitFor(() => targetOrder.tokens === 0, "real zero usage")
    } finally {
      stop()
    }
  })

  test("records the selected actual model without changing the requested model", async () => {
    const targetOrder = order("W1", "ses_child_1")
    targetOrder.model = "requested/model"
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(
        modelEvent("ses_child_1", {
          providerID: "opencode-go",
          id: "deepseek-v4.1-flash",
          variant: "low",
        }),
      )
      await waitFor(
        () => targetOrder.sessionModel === "opencode-go/deepseek-v4.1-flash#low",
        "selected model",
      )

      expect(targetOrder.model).toBe("requested/model")
      expect(targetOrder.sessionModel).toBe("opencode-go/deepseek-v4.1-flash#low")
    } finally {
      stop()
    }
  })

  test("ignores usage for an unrelated session and for a child after a rebind", async () => {
    const targetOrder = order("W1", "ses_new")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(usageEvent("ses_root", {
        input: 1,
        output: 2,
        reasoning: 3,
        cache: { read: 4, write: 5 },
      }))
      feed.push(usageEvent("ses_old", {
        input: 10,
        output: 20,
        reasoning: 30,
        cache: { read: 40, write: 50 },
      }))
      await sleep(5)

      expect(targetOrder.tokens).toBeUndefined()

      feed.push(usageEvent("ses_new", {
        input: 1,
        output: 1,
        reasoning: 1,
        cache: { read: 1, write: 1 },
      }))
      await waitFor(() => targetOrder.tokens === 5, "new child usage")
    } finally {
      stop()
    }
  })
})

describe("pending reports", () => {
  test("drops a buffered report when a newer report landed before binding", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_race", "Old report"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      await sleep(1)

      targetOrder.childSessionID = "ses_race"
      feed.push(synthetic("ses_race", "New report"))
      await waitFor(() => targetOrder.note === "New report", "newer report")

      // Make the newer report unmistakably later than the buffered one.
      targetOrder.returnedAt = Date.now() + 1_000

      expect(await flushPendingReports("ses_race", store as unknown as LedgerStore)).toBe(false)
      expect(targetOrder.note).toBe("New report")
      expect(await flushPendingReports("ses_race", store as unknown as LedgerStore)).toBe(false)
    } finally {
      stop()
    }
  })

  test("treats a same-millisecond report as newer than the buffered one", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      const realNow = Date.now
      Date.now = () => 5_000
      try {
        feed.push(synthetic("ses_equal", "Old report"))
        await waitFor(() => store.findCalls === 1, "buffered report")
        await sleep(1)
      } finally {
        Date.now = realNow
      }

      targetOrder.childSessionID = "ses_equal"
      feed.push(synthetic("ses_equal", "New report"))
      await waitFor(() => targetOrder.note === "New report", "newer report")

      // Same millisecond: still newer than the buffered report.
      targetOrder.returnedAt = 5_000

      expect(await flushPendingReports("ses_equal", store as unknown as LedgerStore)).toBe(false)
      expect(targetOrder.note).toBe("New report")
    } finally {
      stop()
    }
  })

  test("buffers one copy when both channels deliver before binding", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_dup_channels", "Queued report"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      feed.push(inboxSynthetic("ses_dup_channels", "Queued report"))
      await sleep(10)

      targetOrder.childSessionID = "ses_dup_channels"
      expect(
        await flushPendingReports("ses_dup_channels", store as unknown as LedgerStore),
      ).toBe(true)
      expect(targetOrder.stage).toBe("returned")
      expect(targetOrder.note).toBe("Queued report")
      // Both channels buffered one copy, so the flush applied exactly one write.
      expect(store.updateCalls).toBe(1)
    } finally {
      stop()
    }
  })

  test("a buffered report cannot resurrect a legacy failed order without a completion time", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_legacy", "Old buffered report"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      await sleep(1)

      // A pre-fix failed order: terminal, but with no `returnedAt` watermark.
      targetOrder.childSessionID = "ses_legacy"
      targetOrder.stage = "failed"
      targetOrder.note = "legacy failure"

      expect(await flushPendingReports("ses_legacy", store as unknown as LedgerStore)).toBe(false)
      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("legacy failure")
      expect(targetOrder.returnedAt).toBeUndefined()

      // A genuinely later execution moves the order off failed, so its reports
      // are still allowed through.
      feed.push({ type: "session.execution.started", data: { sessionID: "ses_legacy" } })
      await waitFor(() => targetOrder.stage === "running", "resumed legacy order")

      feed.push(synthetic("ses_legacy", "Fresh report"))
      await waitFor(() => targetOrder.stage === "returned", "fresh report")
      expect(targetOrder.note).toBe("Fresh report")
      expect(typeof targetOrder.returnedAt).toBe("number")
    } finally {
      stop()
    }
  })

  test("a terminal landing after the flush read is not overwritten", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new GatedFindStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      feed.push(synthetic("ses_gate", "Old buffered report"))
      await waitFor(() => store.findCalls === 1, "buffered report")
      await sleep(1)

      // Bind the order while the pre-bind report is buffered.
      targetOrder.childSessionID = "ses_gate"

      // Arm the gate, then start the flush. Its `findByChild` captures the
      // running order and parks, like a lookup racing a live write.
      let release!: () => void
      store.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      store.armed = true
      const flushing = flushPendingReports("ses_gate", store as unknown as LedgerStore)
      await waitFor(() => store.gated, "flush read in flight")

      // A terminal write lands after the flush's initial read.
      const terminalAt = Date.now() + 10_000
      await store.setStage(target.id, targetOrder.id, "failed", {
        note: "boom",
        returnedAt: terminalAt,
      })
      release()

      expect(await flushing).toBe(false)
      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom")
      expect(targetOrder.returnedAt).toBe(terminalAt)
      // The stale snapshot caused no write, so the revision only reflects the
      // terminal transition; the buffered report is not resurrected.
      expect(store.updateCalls).toBe(0)
      expect(target.revision).toBe(1)
    } finally {
      stop()
    }
  })

  test("evicts the oldest buffered report past the cap", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      const before = store.findCalls
      for (let index = 0; index <= 100; index += 1) {
        feed.push(synthetic(`ses_evict_${index}`, `Report ${index}`))
      }
      await waitFor(() => store.findCalls >= before + 101, "buffered reports")
      await sleep(5)

      targetOrder.childSessionID = "ses_evict_0"
      expect(await flushPendingReports("ses_evict_0", store as unknown as LedgerStore)).toBe(false)

      targetOrder.childSessionID = "ses_evict_100"
      expect(await flushPendingReports("ses_evict_100", store as unknown as LedgerStore)).toBe(true)
      expect(targetOrder.note).toBe("Report 100")
    } finally {
      stop()
    }
  })

  test("evicts the oldest buffered terminal past the cap", async () => {
    const targetOrder = order("W1")
    const target = run([targetOrder])
    const store = new FakeStore([target])
    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), store as unknown as LedgerStore)

    try {
      for (let index = 0; index <= 100; index += 1) {
        feed.push({
          type: "session.execution.failed",
          data: { sessionID: `ses_term_${index}`, error: { message: `boom ${index}` } },
        })
      }
      // Each unbound failure looks up once and retries once after buffering.
      await waitFor(() => store.findCalls >= 202, "buffered terminals")
      await sleep(5)

      targetOrder.childSessionID = "ses_term_0"
      expect(await flushPendingReports("ses_term_0", store as unknown as LedgerStore)).toBe(false)

      targetOrder.childSessionID = "ses_term_100"
      expect(await flushPendingReports("ses_term_100", store as unknown as LedgerStore)).toBe(true)
      expect(targetOrder.stage).toBe("failed")
      expect(targetOrder.note).toBe("boom 100")
      expect(await flushPendingReports("ses_term_100", store as unknown as LedgerStore)).toBe(false)
    } finally {
      stop()
    }
  })
})

describe("reconcileRuns", () => {
  test("recovers succeeded, failed, missing, and busy children", async () => {
    const succeeded = order("W1", "ses_ok")
    const failed = { ...order("W2", "ses_failed"), stage: "returned" as Stage }
    const missing = order("W3", "ses_missing")
    const busy = order("W4", "ses_busy")
    const target = run([succeeded, failed, missing, busy])

    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      {
        ses_ok: { outcome: "succeeded", time: { busy: 5, idle: 10 } },
        ses_failed: { outcome: "failed", time: { busy: 5, idle: 10 } },
        ses_busy: { outcome: "succeeded", time: { busy: 20, idle: 10 } },
      },
      {
        ses_ok: [
          { type: "user", text: "do the work" },
          { type: "assistant", content: [{ type: "text", text: "Draft" }] },
          { type: "assistant", content: [{ type: "text", text: "Implemented the fix." }] },
        ],
        ses_busy: [{ type: "assistant", content: [{ type: "text", text: "Must not apply" }] }],
      },
    )

    const count = await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(count).toBe(4)
    expect(succeeded.stage).toBe("returned")
    expect(succeeded.note).toBe("Implemented the fix.")
    expect(typeof succeeded.returnedAt).toBe("number")

    expect(failed.stage).toBe("failed")
    expect(failed.note).toBe("child session failed")

    expect(missing.stage).toBe("failed")
    expect(missing.note).toBe("child session missing")

    expect(busy.stage).toBe("running")
    expect(busy.note).toBeUndefined()
  })

  test("recovers usage and the actual model missed while the plugin was stopped", async () => {
    const child = order("W1", "ses_usage")
    const target = run([child])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext({
      ses_usage: {
        outcome: "succeeded",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
        time: { busy: 5, idle: 10 },
      },
    })

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(child.tokens).toBe(15)
    expect(child.sessionModel).toBe("opencode-go/deepseek-v4.1-flash")
  })

  test("records completion times for reconcile-driven failures", async () => {
    const failed = order("W1", "ses_failed")
    const missing = order("W2", "ses_missing")
    const target = run([failed, missing])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext({
      ses_failed: { outcome: "failed", time: { busy: 5, idle: 10 } },
    })

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(failed.stage).toBe("failed")
    expect(failed.note).toBe("child session failed")
    expect(typeof failed.returnedAt).toBe("number")

    expect(missing.stage).toBe("failed")
    expect(missing.note).toBe("child session missing")
    expect(typeof missing.returnedAt).toBe("number")
  })

  test("does not overwrite a live report that landed while context was in flight", async () => {
    const stale = order("W1", "ses_child_1")
    const target = run([stale])
    const store = new FakeStore([target])
    store.openRuns = [target]

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let contextCalls = 0
    const ctx = {
      session: {
        get: async () => ({ outcome: "succeeded", time: { busy: 5, idle: 10 } }),
        context: async () => {
          contextCalls += 1
          // Reconciliation waits here while the snapshot (R1-old) is in flight.
          await gate
          return [{ type: "assistant", content: [{ type: "text", text: "R1-old" }] }]
        },
      },
    } as unknown as OrcaContext

    const pendingReconcile = reconcileRuns(ctx, store as unknown as LedgerStore)
    await waitFor(() => contextCalls === 1, "context in flight")

    // R2-new arrives live before the stale context resolves.
    await store.setStage(target.id, "W1", "returned", { note: "R2-new", returnedAt: 500 })

    release()
    await pendingReconcile

    expect(stale.stage).toBe("returned")
    expect(stale.note).toBe("R2-new")
    expect(stale.returnedAt).toBe(500)
    // The stale snapshot was abandoned before any write was queued.
    expect(store.updateCalls).toBe(0)
  })

  test("fails closed an order left queued before its child was bound", async () => {
    const unbound = { ...order("W1"), stage: "queued" as Stage }
    const target = run([unbound])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const count = await reconcileRuns(reconcileContext({}), store as unknown as LedgerStore)

    expect(count).toBe(1)
    expect(unbound.stage).toBe("needs-input")
    expect(unbound.note).toBe("dispatch interrupted; retry")
  })

  test("treats a busy interrupted child as running, not failed", async () => {
    const busy = { ...order("W1", "ses_busy"), stage: "returned" as Stage }
    const target = run([busy])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext({
      ses_busy: { outcome: "interrupted", time: { busy: 20, idle: 10 } },
    })

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(busy.stage).toBe("running")
    expect(busy.note).toBe("resumed")
  })

  test("treats an idle interrupted child as resumable, not failed", async () => {
    const stopped = order("W1", "ses_stopped")
    const target = run([stopped])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext({
      ses_stopped: { outcome: "interrupted", time: { busy: 5, idle: 10 } },
    })

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(stopped.stage).toBe("needs-input")
    expect(stopped.note).toBe("child interrupted; resume or retry")
  })

  test("does not reapply an already-returned report on the next startup", async () => {
    const returned = {
      ...order("W1", "ses_child_1"),
      stage: "returned" as Stage,
      note: "Implemented the fix.",
      returnedAt: 100,
    }
    const target = run([returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      { ses_child_1: { outcome: "succeeded", time: { busy: 5, idle: 10 } } },
      {
        ses_child_1: [
          { type: "assistant", content: [{ type: "text", text: "Implemented the fix." }] },
        ],
      },
    )

    expect(await reconcileRuns(ctx, store as unknown as LedgerStore)).toBe(1)
    expect(store.setStageCalls).toBe(0)
    expect(returned.note).toBe("Implemented the fix.")
    expect(returned.returnedAt).toBe(100)

    // A second restart must behave the same way.
    await reconcileRuns(ctx, store as unknown as LedgerStore)
    expect(store.setStageCalls).toBe(0)
  })

  test("reapplies a returned order when the child ran again after its report", async () => {
    const returned = {
      ...order("W1", "ses_child_1"),
      stage: "returned" as Stage,
      note: "First report",
      returnedAt: 100,
    }
    const target = run([returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      { ses_child_1: { outcome: "succeeded", time: { busy: 200, idle: 300 } } },
      {
        ses_child_1: [
          { type: "assistant", content: [{ type: "text", text: "Second report" }] },
        ],
      },
    )

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(returned.stage).toBe("returned")
    expect(returned.note).toBe("Second report")
    expect(returned.returnedAt).toBeGreaterThan(100)
  })

  test("reapplies identical text once when a later execution produced it", async () => {
    const returned = {
      ...order("W1", "ses_child_1"),
      stage: "returned" as Stage,
      note: "Same report",
      returnedAt: 100,
    }
    const target = run([returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      { ses_child_1: { outcome: "succeeded", time: { busy: 200, idle: 300 } } },
      {
        ses_child_1: [
          { type: "assistant", content: [{ type: "text", text: "Same report" }] },
        ],
      },
    )

    await reconcileRuns(ctx, store as unknown as LedgerStore)
    expect(store.updateCalls).toBe(1)
    const appliedAt = returned.returnedAt
    expect(appliedAt).toBeGreaterThan(100)

    // The next restart sees no later execution, so it leaves the order alone.
    await reconcileRuns(ctx, store as unknown as LedgerStore)
    expect(store.updateCalls).toBe(1)
    expect(returned.returnedAt).toBe(appliedAt)
  })

  test("leaves a running order alone when success has no assistant text", async () => {
    const running = order("W1", "ses_child_1")
    const empty = {
      ...order("W2", "ses_child_2"),
      stage: "returned" as Stage,
      note: "previous",
      returnedAt: 20,
    }
    const target = run([running, empty])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      {
        ses_child_1: { outcome: "succeeded", time: { busy: 5, idle: 10 } },
        ses_child_2: { outcome: "succeeded", time: { busy: 5, idle: 10 } },
      },
      {
        ses_child_1: [],
        ses_child_2: [{ type: "assistant", content: [{ type: "text", text: "   " }] }],
      },
    )

    expect(await reconcileRuns(ctx, store as unknown as LedgerStore)).toBe(2)

    expect(running.stage).toBe("running")
    expect(running.note).toBeUndefined()
    expect(empty.stage).toBe("returned")
    expect(empty.note).toBe("previous")
    expect(store.setStageCalls).toBe(0)
  })

  test("leaves an order unchanged for an unknown session outcome", async () => {
    const running = order("W1", "ses_child_1")
    const returned = {
      ...order("W2", "ses_child_2"),
      stage: "returned" as Stage,
      note: "previous",
      returnedAt: 20,
    }
    const target = run([running, returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const ctx = reconcileContext(
      {
        ses_child_1: { outcome: "mystery", time: { busy: 5, idle: 10 } },
        ses_child_2: { outcome: undefined, time: { busy: 5, idle: 10 } },
      },
      {
        ses_child_1: [
          { type: "assistant", content: [{ type: "text", text: "Ignored" }] },
        ],
      },
    )

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    expect(running.stage).toBe("running")
    expect(running.note).toBeUndefined()
    expect(returned.stage).toBe("returned")
    expect(returned.note).toBe("previous")
    expect(store.setStageCalls).toBe(0)
  })
})

describe("startup reconciliation lifecycle", () => {
  test("skips the context read for a returned report with no newer idle evidence", async () => {
    const returned = {
      ...order("W1", "ses_child_1"),
      stage: "returned" as Stage,
      note: "Stored report",
      returnedAt: 100,
    }
    const target = run([returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    let contextCalls = 0
    const ctx = {
      session: {
        get: async () => ({ outcome: "succeeded", time: { busy: 5, idle: 100 } }),
        context: async () => {
          contextCalls += 1
          return [{ type: "assistant", content: [{ type: "text", text: "Unexpected" }] }]
        },
      },
    } as unknown as OrcaContext

    expect(await reconcileRuns(ctx, store as unknown as LedgerStore)).toBe(1)
    expect(contextCalls).toBe(0)
    expect(store.updateCalls).toBe(0)
    expect(returned.note).toBe("Stored report")
    expect(returned.returnedAt).toBe(100)
  })

  test("still reads context when the child went idle after the stored report", async () => {
    const returned = {
      ...order("W1", "ses_child_1"),
      stage: "returned" as Stage,
      note: "First report",
      returnedAt: 100,
    }
    const target = run([returned])
    const store = new FakeStore([target])
    store.openRuns = [target]

    let contextCalls = 0
    const ctx = {
      session: {
        get: async () => ({ outcome: "succeeded", time: { busy: 200, idle: 300 } }),
        context: async () => {
          contextCalls += 1
          return [{ type: "assistant", content: [{ type: "text", text: "Newer report" }] }]
        },
      },
    } as unknown as OrcaContext

    expect(await reconcileRuns(ctx, store as unknown as LedgerStore)).toBe(1)
    expect(contextCalls).toBe(1)
    expect(store.updateCalls).toBe(1)
    expect(returned.note).toBe("Newer report")
    expect(returned.returnedAt).toBeGreaterThan(100)
  })

  test("aborting during context leaves the order and ledger untouched", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const controller = new AbortController()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let contextCalls = 0
    const ctx = {
      session: {
        get: async () => ({ outcome: "succeeded", time: { busy: 5, idle: 10 } }),
        context: async () => {
          contextCalls += 1
          await gate
          return [{ type: "assistant", content: [{ type: "text", text: "Late report" }] }]
        },
      },
    } as unknown as OrcaContext

    const pending = reconcileRuns(ctx, store as unknown as LedgerStore, {
      signal: controller.signal,
    })
    await waitFor(() => contextCalls === 1, "startup context in flight")
    controller.abort()
    release()

    expect(await pending).toBe(1)
    expect(store.updateCalls).toBe(0)
    expect(running.stage).toBe("running")
    expect(running.note).toBeUndefined()
    expect(running.returnedAt).toBeUndefined()
  })

  test("shares one startup scan across concurrent calls for the same context", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let getCalls = 0
    const ctx = {
      session: {
        get: async () => {
          getCalls += 1
          await gate
          return { outcome: "succeeded", time: { busy: 5, idle: 10 } }
        },
        context: async () => [
          { type: "assistant", content: [{ type: "text", text: "Shared report" }] },
        ],
      },
    } as unknown as OrcaContext

    const first = reconcileRuns(ctx, store as unknown as LedgerStore)
    const second = reconcileRuns(ctx, store as unknown as LedgerStore)
    await waitFor(() => getCalls === 1, "shared startup read")
    release()

    expect(await first).toBe(1)
    expect(await second).toBe(1)
    expect(store.listOpenCalls).toBe(1)
    expect(getCalls).toBe(1)
    expect(store.updateCalls).toBe(1)
    expect(running.stage).toBe("returned")
    expect(running.note).toBe("Shared report")
  })

  test("a call after an abort starts a fresh flight instead of joining the dead one", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let getCalls = 0
    const ctx = {
      session: {
        get: async () => {
          getCalls += 1
          if (getCalls === 1) await gate
          return { outcome: "succeeded", time: { busy: 5, idle: 10 } }
        },
        context: async () => [
          { type: "assistant", content: [{ type: "text", text: "Recovered report" }] },
        ],
      },
    } as unknown as OrcaContext

    const controller = new AbortController()
    const abandoned = reconcileRuns(ctx, store as unknown as LedgerStore, {
      signal: controller.signal,
    })
    await waitFor(() => getCalls === 1, "abandoned startup read")
    controller.abort()

    const reloaded = reconcileRuns(ctx, store as unknown as LedgerStore)
    release()

    expect(await abandoned).toBe(1)
    expect(await reloaded).toBe(1)
    expect(store.listOpenCalls).toBe(2)
    expect(running.stage).toBe("returned")
    expect(running.note).toBe("Recovered report")
  })

  test("a pre-aborted signal does not scan or write", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]
    const controller = new AbortController()
    controller.abort()

    const ctx = reconcileContext({
      ses_child_1: { outcome: "succeeded", time: { busy: 5, idle: 10 } },
    })

    expect(
      await reconcileRuns(ctx, store as unknown as LedgerStore, { signal: controller.signal }),
    ).toBe(0)
    expect(store.listOpenCalls).toBe(0)
    expect(store.updateCalls).toBe(0)
  })

  test("aborting an old generation does not cancel a newer one that joined it", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]

    const controller = new AbortController()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let getCalls = 0
    const ctx = {
      session: {
        get: async () => {
          getCalls += 1
          await gate
          return { outcome: "succeeded", time: { busy: 5, idle: 10 } }
        },
        context: async () => [
          { type: "assistant", content: [{ type: "text", text: "Joined report" }] },
        ],
      },
    } as unknown as OrcaContext

    const older = reconcileRuns(ctx, store as unknown as LedgerStore, {
      signal: controller.signal,
    })
    const newer = reconcileRuns(ctx, store as unknown as LedgerStore)
    await waitFor(() => getCalls === 1, "shared startup read")
    controller.abort()
    release()

    expect(await older).toBe(1)
    expect(await newer).toBe(1)
    expect(store.listOpenCalls).toBe(1)
    expect(running.stage).toBe("returned")
    expect(running.note).toBe("Joined report")
  })

  test("trackSessions aborts in-flight startup reconciliation on teardown", async () => {
    const running = order("W1", "ses_child_1")
    const target = run([running])
    const store = new FakeStore([target])
    store.openRuns = [target]
    const feed = makeFeed()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let contextCalls = 0
    const ctx = {
      event: {
        subscribe: (options: any) => {
          options?.signal?.addEventListener("abort", () => feed.end())
          return feed.iterable
        },
      },
      session: {
        get: async () => ({ outcome: "succeeded", time: { busy: 5, idle: 10 } }),
        context: async () => {
          contextCalls += 1
          await gate
          return [{ type: "assistant", content: [{ type: "text", text: "Late report" }] }]
        },
      },
    } as unknown as OrcaContext

    const stop = await trackSessions(ctx, store as unknown as LedgerStore)
    try {
      await waitFor(() => contextCalls === 1, "startup context in flight")
      stop()
    } finally {
      release()
    }

    await sleep(5)
    expect(store.updateCalls).toBe(0)
    expect(running.stage).toBe("running")
    expect(running.note).toBeUndefined()
  })
})

describe("restart reconciliation preserves a current verdict", () => {
  function reviewedOrder(): Order {
    const child = order("W1", "ses_reviewed")
    child.stage = "returned"
    // `persistVerdicts` replaces the note with the verify reasons, so the
    // stored note no longer matches the child's last assistant message.
    child.note = "report-only"
    child.returnedAt = 100
    child.verify = {
      verdict: "reviewed",
      reasons: ["report-only"],
      checks: [],
      attributed: [],
      unattributed: [],
      at: 200,
    }
    return child
  }

  test("a verdict newer than the report survives reconciliation and is not re-announced", async () => {
    const child = reviewedOrder()
    const target = run([child])
    const store = new FakeStore([target])
    store.openRuns = [target]
    // No idle watermark: the cheap "unchanged" check cannot prove the stored
    // report is current, so reconciliation reads the context and would
    // otherwise reapply the same message, clearing the verdict.
    const ctx = reconcileContext(
      { ses_reviewed: { outcome: "succeeded" } },
      {
        ses_reviewed: [
          { type: "assistant", content: [{ type: "text", text: "Implemented the fix." }] },
        ],
      },
    )

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    const stored = target.orders[0]!
    expect(stored.verify?.at).toBe(200)
    expect(stored.verify?.verdict).toBe("reviewed")
    expect(stored.returnedAt).toBe(100)
    // What startup liveness scans: nothing returned-but-unhandled to name.
    const runs = await store.listOpen()
    expect(scanReturnedOrders(runs, "ses_root").orders).toEqual([])
  })

  test("a newer child run still supersedes the verdict", async () => {
    const child = reviewedOrder()
    const target = run([child])
    const store = new FakeStore([target])
    store.openRuns = [target]
    const ctx = reconcileContext(
      { ses_reviewed: { outcome: "succeeded", time: { busy: 150, idle: 160 } } },
      {
        ses_reviewed: [
          { type: "assistant", content: [{ type: "text", text: "Reworked after review." }] },
        ],
      },
    )

    await reconcileRuns(ctx, store as unknown as LedgerStore)

    const stored = target.orders[0]!
    expect(stored.verify).toBeUndefined()
    expect(stored.note).toBe("Reworked after review.")
    const runs = await store.listOpen()
    expect(scanReturnedOrders(runs, "ses_root").orders.map((entry) => entry.orderID)).toEqual([
      "W1",
    ])
  })
})
