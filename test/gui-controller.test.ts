import { describe, expect, test } from "bun:test"
import {
  REFRESH_COALESCE_MS,
  createRunController,
  type RunClient,
  type RunPanelState,
  type RunSession,
  type TimerHandle,
} from "../src/gui/controller.ts"
import type { MissionTimeline, MissionsOutput } from "../src/gui/contract.ts"

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(reason?: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function tick() {
  await Promise.resolve()
  await Promise.resolve()
}

/** Let a fetch settle its promise chain (publish, finally, and any trailing start). */
async function flush() {
  for (let step = 0; step < 5; step += 1) await Promise.resolve()
}

function mission(id = "mis_1", state: MissionTimeline["state"] = "running"): MissionTimeline {
  return {
    id,
    goal: `goal ${id}`,
    state,
    coordinatorSessionID: "ses_coord",
    createdAt: 1,
    updatedAt: 2,
    decisions: [],
    notices: [],
    totals: {
      usageKnown: 0,
      usageUnknown: 0,
      costKnown: 0,
      costUnknown: 0,
      costEstimated: 0,
      costListPrice: 0,
    },
    total: { includesCoordinator: false, estimated: false, listPrice: false, partial: true },
    runs: [],
  }
}

interface FakeClient {
  client: RunClient
  requests: Array<Deferred<MissionsOutput>>
  requestedSessions: string[]
  emit(event: "missionChanged" | "changed", data: unknown): void
  listenerCount(event?: "missionChanged" | "changed"): number
}

/** A fake RPC client that records mission calls and lets the test answer each one by hand. */
function fakeClient(): FakeClient {
  const requests: Array<Deferred<MissionsOutput>> = []
  const requestedSessions: string[] = []
  const listeners = new Map<"missionChanged" | "changed", Set<(event: { data?: unknown }) => void>>([
    ["missionChanged", new Set()],
    ["changed", new Set()],
  ])

  const client: RunClient = {
    rpc() {
      return {
        missions(input) {
          requestedSessions.push(input.mainSessionID)
          const request = deferred<MissionsOutput>()
          requests.push(request)
          return request.promise
        },
        events: {
          on(event, handler) {
            listeners.get(event)!.add(handler)
            return () => {
              listeners.get(event)!.delete(handler)
            }
          },
        },
      }
    },
  }

  return {
    client,
    requests,
    requestedSessions,
    emit(event, data) {
      for (const listener of [...listeners.get(event)!]) listener({ data })
    },
    listenerCount(event) {
      if (event) return listeners.get(event)!.size
      return listeners.get("missionChanged")!.size + listeners.get("changed")!.size
    },
  }
}

/** A deterministic clock for the coalescing timer. */
class FakeTimers {
  now = 0
  private nextID = 1
  private queue = new Map<number, { at: number; run: () => void }>()

  set = (run: () => void, ms: number): number => {
    const id = this.nextID++
    this.queue.set(id, { at: this.now + ms, run })
    return id
  }

  clear = (handle: TimerHandle): void => {
    this.queue.delete(handle as number)
  }

  get size(): number {
    return this.queue.size
  }

  advance(ms: number): void {
    const target = this.now + ms
    for (;;) {
      let dueID: number | undefined
      let due: { at: number; run: () => void } | undefined
      for (const [id, item] of this.queue) {
        if (item.at <= target && (due === undefined || item.at < due.at)) {
          dueID = id
          due = item
        }
      }
      if (due === undefined || dueID === undefined) break
      this.queue.delete(dueID)
      this.now = due.at
      due.run()
    }
    this.now = target
  }
}

function session(id: string, client: RunClient): RunSession {
  return { id, client }
}

function expectState(controller: { state(): RunPanelState }, expected: Partial<RunPanelState>) {
  expect(controller.state()).toEqual({
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: false,
    ...expected,
  })
}

describe("createRunController", () => {
  test("reports loading, then the fetched missions, and clears loading", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    expectState(controller, { loading: true })

    fake.requests[0].resolve({ missions: [mission()] })
    await pending

    expectState(controller, { missions: [mission()] })
  })

  test("preserves the output's truncation and partial flags", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.requests[0].resolve({ missions: [mission()], missionsTruncated: true, partial: true })
    await pending

    expectState(controller, {
      missions: [mission()],
      missionsTruncated: true,
      partial: true,
    })
  })

  test("an empty RPC response is an empty, successful state", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.requests[0].resolve({ missions: [] })
    await pending

    expectState(controller, {})
  })

  test("turns an RPC failure into an error state and keeps the last missions", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const first = controller.refresh()
    fake.requests[0].resolve({ missions: [mission("kept")] })
    await first

    const second = controller.refresh()
    fake.requests[1].reject(new Error("daemon down"))
    await second

    expectState(controller, { missions: [mission("kept")], error: "daemon down" })
  })

  test("stringifies a non-Error RPC failure", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.requests[0].reject("offline")
    await pending

    expect(controller.state().error).toBe("offline")
    expect(controller.state().loading).toBe(false)
  })

  test("single-flight: repeated refreshes share one request and one trailing fetch", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const first = controller.refresh()
    const second = controller.refresh()
    expect(fake.requests).toHaveLength(1)

    fake.requests[0].resolve({ missions: [mission("first")] })
    await flush()

    // The second call never ran in parallel: it became a single trailing fetch.
    expect(fake.requests).toHaveLength(2)
    expect(controller.state().missions).toEqual([mission("first")])

    fake.requests[1].resolve({ missions: [mission("trailing")] })
    await Promise.all([first, second])
    expect(controller.state().missions).toEqual([mission("trailing")])
    expect(controller.state().loading).toBe(false)
    expect(fake.requests).toHaveLength(2)
  })

  test("a target change drops a stale response and refetches the new target", async () => {
    const timers = new FakeTimers()
    const oldClient = fakeClient()
    const newClient = fakeClient()
    let current = session("ses_one", oldClient.client)

    const controller = createRunController({
      getSession: () => current,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    const first = controller.refresh()
    expect(oldClient.requests).toHaveLength(1)

    // The daemon restarted under a different session while the first fetch is still pending.
    current = session("ses_two", newClient.client)
    controller.sync()

    // The new target starts immediately; it never queues behind the old one.
    expect(oldClient.requests).toHaveLength(1)
    expect(newClient.requests).toHaveLength(1)
    expect(oldClient.listenerCount()).toBe(0)
    expect(newClient.listenerCount()).toBe(2)
    // Session A's data is already gone while session B loads.
    expectState(controller, { loading: true })

    oldClient.requests[0].resolve({ missions: [mission("stale")] })
    await flush()
    // The old response was dropped.
    expect(controller.state().missions).toEqual([])

    newClient.requests[0].resolve({ missions: [mission("fresh")] })
    await first
    expectState(controller, { missions: [mission("fresh")] })
  })

  test("a target change does not wait for an old request that never settles", async () => {
    const oldClient = fakeClient()
    const newClient = fakeClient()
    let current = session("ses_one", oldClient.client)

    const controller = createRunController({
      getSession: () => current,
    })

    const first = controller.refresh()
    current = session("ses_two", newClient.client)
    controller.sync()

    // The old daemon is hung. The new target fetched anyway.
    expect(oldClient.requests).toHaveLength(1)
    expect(newClient.requests).toHaveLength(1)
    expectState(controller, { loading: true })

    newClient.requests[0].resolve({ missions: [mission("fresh")] })
    await first
    expectState(controller, { missions: [mission("fresh")] })
  })

  test("a stale failure cannot overwrite the new target's success", async () => {
    const oldClient = fakeClient()
    const newClient = fakeClient()
    let current = session("ses_one", oldClient.client)

    const controller = createRunController({
      getSession: () => current,
    })

    const first = controller.refresh()
    current = session("ses_two", newClient.client)
    controller.sync()

    oldClient.requests[0].reject(new Error("old daemon"))
    await flush()
    expect(controller.state().error).toBe("")
    expect(newClient.requests).toHaveLength(1)

    newClient.requests[0].resolve({ missions: [mission("fresh")] })
    await first
    expectState(controller, { missions: [mission("fresh")] })
  })

  test("a change-event burst during a fetch costs one trailing refetch", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    expect(fake.requests).toHaveLength(1)

    for (let revision = 1; revision <= 5; revision += 1) {
      fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: `mis_${revision}` })
      timers.advance(REFRESH_COALESCE_MS)
    }
    expect(fake.requests).toHaveLength(1)

    fake.requests[0].resolve({ missions: [mission("first")] })
    await flush()
    // The whole burst turned into exactly one trailing fetch.
    expect(fake.requests).toHaveLength(2)

    fake.requests[1].resolve({ missions: [mission("trailing")] })
    await flush()
    expect(fake.requests).toHaveLength(2)
    expect(controller.state().missions).toEqual([mission("trailing")])
    expect(timers.size).toBe(0)
  })

  test("an unchanged target does not refetch when the effect re-runs", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      // A fresh wrapper each read, but the same server and session.
      getSession: () => ({ id: "ses_root", client: fake.client }),
    })

    controller.sync()
    fake.requests[0].resolve({ missions: [mission()] })
    await flush()
    expect(fake.requests).toHaveLength(1)
    expect(fake.listenerCount()).toBe(2)

    // Reactivity may re-run the mount effect for unrelated inputs; that is not a new target.
    controller.sync()
    controller.sync()
    expect(fake.requests).toHaveLength(1)
    expect(fake.listenerCount()).toBe(2)
  })

  test("a failed fetch keeps the last missions and a later event recovers", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.requests[0].resolve({ missions: [mission("kept")] })
    await flush()

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    timers.advance(REFRESH_COALESCE_MS)
    fake.requests[1].reject(new Error("daemon down"))
    await flush()
    expectState(controller, { missions: [mission("kept")], error: "daemon down" })

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    timers.advance(REFRESH_COALESCE_MS)
    fake.requests[2].resolve({ missions: [mission("recovered")] })
    await flush()
    expectState(controller, { missions: [mission("recovered")] })
  })

  test("dispose drops a queued trailing refresh and resolves a pending refresh", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    const pending = controller.refresh()
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(1)

    controller.dispose()
    // Unmount must not leave a caller (or the panel) waiting on a fetch that never lands.
    await pending

    fake.requests[0].resolve({ missions: [mission("late")] })
    await flush()
    expect(fake.requests).toHaveLength(1)
    expect(controller.state().missions).toEqual([])
    expect(timers.size).toBe(0)
  })

  test("coalesces a 50ms burst of refreshes into one request", () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.scheduleRefresh()
    controller.scheduleRefresh()
    controller.scheduleRefresh()
    expect(timers.size).toBe(1)
    expect(fake.requests).toHaveLength(0)

    timers.advance(REFRESH_COALESCE_MS - 1)
    expect(fake.requests).toHaveLength(0)

    timers.advance(1)
    expect(fake.requests).toHaveLength(1)
    expect(fake.requestedSessions).toEqual(["ses_root"])
    expect(timers.size).toBe(0)
  })

  test("follows missionChanged for the mounted session and changed as an extra trigger", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.requests[0].resolve({ missions: [] })
    await tick()
    expect(fake.listenerCount("missionChanged")).toBe(1)
    expect(fake.listenerCount("changed")).toBe(1)

    // A mission event for another main session is not this panel's business.
    fake.emit("missionChanged", { mainSessionID: "ses_other", missionID: "mis_x" })
    fake.emit("missionChanged", {})
    fake.emit("missionChanged", undefined)
    expect(timers.size).toBe(0)

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(2)

    // The older run-level event is a harmless extra trigger for this session.
    fake.requests[1].resolve({ missions: [] })
    await tick()
    fake.emit("changed", { rootSessionID: "ses_other", runID: "run-1", revision: 1 })
    expect(timers.size).toBe(0)
    fake.emit("changed", { rootSessionID: "ses_root", runID: "run-1", revision: 1 })
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(3)
    expect(fake.requestedSessions).toEqual(["ses_root", "ses_root", "ses_root"])
  })

  test("a new client under the same session re-subscribes and refetches", async () => {
    const timers = new FakeTimers()
    const first = fakeClient()
    const second = fakeClient()
    let current = session("ses_root", first.client)

    const controller = createRunController({
      getSession: () => current,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    first.requests[0].resolve({ missions: [mission("old")] })
    await tick()
    expect(first.listenerCount()).toBe(2)
    expect(controller.state().missions).toEqual([mission("old")])

    // The daemon restarted: the session ref now carries a new client.
    current = session("ses_root", second.client)
    controller.sync()

    expect(first.listenerCount()).toBe(0)
    expect(second.listenerCount()).toBe(2)
    expect(second.requestedSessions).toEqual(["ses_root"])

    second.requests[0].resolve({ missions: [mission("new")] })
    await tick()
    expect(controller.state().missions).toEqual([mission("new")])

    // The old client is no longer followed.
    first.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(0)

    second.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_COALESCE_MS)
    expect(second.requests).toHaveLength(2)
  })

  test("resubscribes when the mounted session id changes on the same client", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    let id = "ses_one"

    const controller = createRunController({
      getSession: () => session(id, fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.requests[0].resolve({ missions: [] })
    await tick()

    id = "ses_two"
    controller.sync()
    fake.requests[1].resolve({ missions: [] })
    await tick()
    expect(fake.listenerCount()).toBe(2)

    fake.emit("missionChanged", { mainSessionID: "ses_one", missionID: "mis_1" })
    expect(timers.size).toBe(0)

    fake.emit("missionChanged", { mainSessionID: "ses_two", missionID: "mis_1" })
    expect(timers.size).toBe(1)
  })

  test("dispose unsubscribes, cancels the timer, and drops in-flight work", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    const inFlight = fake.requests[0]
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)

    controller.dispose()
    expect(fake.listenerCount()).toBe(0)
    expect(timers.size).toBe(0)

    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(1)

    const before = controller.state()
    inFlight.resolve({ missions: [mission("late")] })
    await tick()
    expect(controller.state()).toEqual(before)

    // Dispose is idempotent and late events have nowhere to go.
    controller.dispose()
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(0)
  })

  test("does not resubscribe after dispose", () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    controller.dispose()
    controller.sync()
    controller.scheduleRefresh()

    expect(fake.listenerCount()).toBe(0)
    expect(fake.requests).toHaveLength(0)
  })
})
