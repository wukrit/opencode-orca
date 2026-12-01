import { describe, expect, test } from "bun:test"
import type { ForemanContext } from "../src/foreman/context.ts"
import {
  applySubagentReport,
  backgroundResultState,
  flushPendingReports,
  reconcileRuns,
  stripBackgroundWrapper,
  subagentReportPatch,
  trackSessions,
} from "../src/foreman/track.ts"
import type { LedgerStore, Order, Run, Stage } from "../src/foreman/types.ts"

function order(id: string, childSessionID?: string): Order {
  const result: Order = {
    id,
    goal: `Goal ${id}`,
    files: [],
    acceptance: [],
    agent: "foreman-general",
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
  activeCalls = 0

  constructor(runs: Run[] = []) {
    this.runs = runs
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
    return this.openRuns
  }

  async active(): Promise<Run | undefined> {
    this.activeCalls += 1
    return undefined
  }

  async setStage(
    runID: string,
    orderID: string,
    stage: Stage,
    patch?: Partial<Order>,
  ): Promise<Run | undefined> {
    this.setStageCalls += 1
    const target = this.runs.find((candidate) => candidate.id === runID)
    const targetOrder = target?.orders.find((candidate) => candidate.id === orderID)
    if (!target || !targetOrder) return undefined
    if (patch) Object.assign(targetOrder, patch)
    targetOrder.stage = stage
    target.revision += 1
    return target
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

function trackerContext(feed: ReturnType<typeof makeFeed>): ForemanContext {
  return {
    event: {
      subscribe: (options: any) => {
        options?.signal?.addEventListener("abort", () => feed.end())
        return feed.iterable
      },
    },
    session: {
      get: async () => undefined,
      context: async () => [],
    },
  } as unknown as ForemanContext
}

function reconcileContext(
  sessions: Record<string, any>,
  contexts: Record<string, any[]> = {},
): ForemanContext {
  return {
    session: {
      get: async ({ sessionID }: any) => sessions[sessionID],
      context: async ({ sessionID }: any) => contexts[sessionID] ?? [],
    },
  } as unknown as ForemanContext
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
})
