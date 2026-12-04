import { describe, expect, test } from "bun:test"
import {
  DETAIL_CACHE_SIZE,
  REFRESH_LEADING_MS,
  REFRESH_THROTTLE_MS,
  createRunController,
  type RunClient,
  type RunPanelState,
  type RunSession,
  type TimerHandle,
} from "../src/gui/controller.ts"
import type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
} from "../src/gui/contract.ts"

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

/** Let a fetch settle its promise chain (publish, finally, and any trailing start). */
async function flush() {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

function summary(
  id = "mis_1",
  overrides: Partial<MissionSummary> = {},
): MissionSummary {
  return {
    id,
    goal: `goal ${id}`,
    state: "running",
    createdAt: 1,
    updatedAt: 2,
    revision: "rev-1",
    ...overrides,
  }
}

function detail(
  id = "mis_1",
  revision = "rev-1",
  overrides: Partial<MissionTimeline> = {},
): MissionTimeline {
  return {
    id,
    goal: `goal ${id}`,
    state: "running",
    coordinatorSessionID: `ses_coord_${id}`,
    createdAt: 1,
    updatedAt: 2,
    revision,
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
    ...overrides,
  }
}

interface FakeClient {
  client: RunClient
  listRequests: Array<Deferred<MissionListOutput>>
  detailRequests: Array<{ missionID: string; request: Deferred<MissionDetailOutput> }>
  requestedSessions: string[]
  requestedMissionIDs: string[]
  emit(event: "missionChanged" | "changed", data: unknown): void
  listenerCount(event?: "missionChanged" | "changed"): number
  listCalls(): number
  detailCalls(): number
}

/** A fake RPC client that records mission calls and lets the test answer each one by hand. */
function fakeClient(): FakeClient {
  const listRequests: Array<Deferred<MissionListOutput>> = []
  const detailRequests: Array<{ missionID: string; request: Deferred<MissionDetailOutput> }> = []
  const requestedSessions: string[] = []
  const requestedMissionIDs: string[] = []
  const listeners = new Map<"missionChanged" | "changed", Set<(event: { data?: unknown }) => void>>([
    ["missionChanged", new Set()],
    ["changed", new Set()],
  ])

  const client: RunClient = {
    rpc() {
      return {
        missionList(input) {
          requestedSessions.push(input.mainSessionID)
          const request = deferred<MissionListOutput>()
          listRequests.push(request)
          return request.promise
        },
        missionDetail(input) {
          requestedSessions.push(input.mainSessionID)
          requestedMissionIDs.push(input.missionID)
          const request = deferred<MissionDetailOutput>()
          detailRequests.push({ missionID: input.missionID, request })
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
    listRequests,
    detailRequests,
    requestedSessions,
    requestedMissionIDs,
    emit(event, data) {
      for (const listener of [...listeners.get(event)!]) listener({ data })
    },
    listenerCount(event) {
      if (event) return listeners.get(event)!.size
      return listeners.get("missionChanged")!.size + listeners.get("changed")!.size
    },
    listCalls() {
      return listRequests.length
    },
    detailCalls() {
      return detailRequests.length
    },
  }
}

/** A deterministic clock for the throttle timer. */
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

function expectedState(overrides: Partial<RunPanelState> = {}): RunPanelState {
  return {
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: false,
    view: "mission" as const,
    detailLoading: false,
    detailPartial: false,
    detailError: "",
    details: {},
    expandedMissionIDs: [],
    facts: {},
    ...overrides,
  }
}

function expectState(controller: { state(): RunPanelState }, expected: Partial<RunPanelState>) {
  expect(controller.state()).toEqual(expectedState(expected))
}

/** Resolve the list and the auto-selected detail a refresh started. */
async function settleInitial(
  fake: FakeClient,
  missions: MissionSummary[],
  details: Record<string, MissionDetailOutput> = {},
) {
  fake.listRequests[0]!.resolve({ missions })
  await flush()
  for (const pending of fake.detailRequests) {
    const answer = details[pending.missionID]
    if (answer) pending.request.resolve(answer)
    else pending.request.resolve({ mission: detail(pending.missionID, missions.find((m) => m.id === pending.missionID)?.revision) })
  }
  await flush()
}

describe("createRunController", () => {
  test("reports loading, then summaries and the selected mission's detail", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })
    const list = [summary("mis_1"), summary("mis_2")]

    const pending = controller.refresh()
    expectState(controller, { loading: true })

    fake.listRequests[0]!.resolve({ missions: list })
    await flush()
    // The newest active mission is selected automatically, so exactly one detail is read.
    expect(fake.requestedMissionIDs).toEqual(["mis_1"])
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_1") })
    await pending

    expectState(controller, {
      missions: list,
      selectedMissionID: "mis_1",
      detail: detail("mis_1"),
    })
  })

  test("preserves the list's truncation and partial flags", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({
      missions: [summary()],
      missionsTruncated: true,
      partial: true,
    })
    await flush()
    fake.detailRequests[0]!.request.resolve({ mission: detail() })
    await pending

    expectState(controller, {
      missions: [summary()],
      missionsTruncated: true,
      partial: true,
      selectedMissionID: "mis_1",
      detail: detail(),
    })
  })

  test("an empty list is a successful empty state and reads no detail", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({ missions: [] })
    await pending

    expectState(controller, {})
    expect(fake.detailCalls()).toBe(0)
  })

  test("a list failure keeps the last summaries and a later refresh recovers", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const first = controller.refresh()
    await settleInitial(fake, [summary("kept")], { kept: { mission: detail("kept") } })
    await first

    const second = controller.refresh()
    fake.listRequests[1]!.reject(new Error("daemon down"))
    await flush()
    fake.detailRequests[1]!.request.resolve({ mission: detail("kept") })
    await second

    expectState(controller, {
      missions: [summary("kept")],
      selectedMissionID: "kept",
      detail: detail("kept"),
      error: "daemon down",
    })
  })

  test("a detail failure is reported without losing the list", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({ missions: [summary()] })
    await flush()
    fake.detailRequests[0]!.request.reject("detail offline")
    await pending

    expectState(controller, {
      missions: [summary()],
      selectedMissionID: "mis_1",
      detailError: "detail offline",
    })
  })

  test("single-flight: repeated refreshes share one request and one trailing fetch", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const first = controller.refresh()
    const second = controller.refresh()
    expect(fake.listCalls()).toBe(1)

    fake.listRequests[0]!.resolve({ missions: [summary("first")] })
    await flush()
    // The second call never ran in parallel: it became the single trailing fetch.
    expect(fake.listCalls()).toBe(2)
    fake.detailRequests[0]!.request.resolve({ mission: detail("first") })
    await flush()

    fake.listRequests[1]!.resolve({ missions: [summary("trailing")] })
    await flush()
    // A trailing detail fetch feeds the trailing list's automatic selection.
    for (const pending of fake.detailRequests.slice(1)) {
      pending.request.resolve({ mission: detail(pending.missionID) })
    }
    await Promise.all([first, second])

    expect(controller.state().missions).toEqual([summary("trailing")])
    expect(controller.state().loading).toBe(false)
    expect(fake.listCalls()).toBe(2)
    // One detail for "first", one for the trailing list's auto-selected "trailing".
    expect(fake.detailCalls()).toBe(2)
  })

  test("a target change drops stale responses and refetches the new target", async () => {
    const timers = new FakeTimers()
    const oldClient = fakeClient()
    const newClient = fakeClient()
    let current = session("ses_one", oldClient.client)

    const controller = createRunController({
      getSession: () => current,
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    const first = controller.refresh()
    expect(oldClient.listCalls()).toBe(1)

    // The daemon restarted under a different session while the first fetch is still pending.
    current = session("ses_two", newClient.client)
    controller.sync()

    // The new target starts immediately; it never queues behind the old one.
    expect(oldClient.listCalls()).toBe(1)
    expect(newClient.listCalls()).toBe(1)
    expect(oldClient.listenerCount()).toBe(0)
    expect(newClient.listenerCount()).toBe(2)
    // Session A's data is already gone while session B loads.
    expectState(controller, { loading: true })

    oldClient.listRequests[0]!.resolve({ missions: [summary("stale")] })
    await flush()
    expect(controller.state().missions).toEqual([])

    newClient.listRequests[0]!.resolve({ missions: [summary("fresh")] })
    await flush()
    newClient.detailRequests[0]!.request.resolve({ mission: detail("fresh") })
    await first
    expect(controller.state().missions).toEqual([summary("fresh")])
    expect(controller.state().selectedMissionID).toBe("fresh")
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

    expect(oldClient.listCalls()).toBe(1)
    expect(newClient.listCalls()).toBe(1)
    expectState(controller, { loading: true })

    newClient.listRequests[0]!.resolve({ missions: [] })
    await first
    expectState(controller, {})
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

    oldClient.listRequests[0]!.reject(new Error("old daemon"))
    await flush()
    expect(controller.state().error).toBe("")
    expect(newClient.listCalls()).toBe(1)

    newClient.listRequests[0]!.resolve({ missions: [] })
    await first
    expectState(controller, {})
  })

  test("an unchanged target does not refetch when the effect re-runs", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      // A fresh wrapper each read, but the same server and session.
      getSession: () => ({ id: "ses_root", client: fake.client }),
    })

    controller.sync()
    await settleInitial(fake, [summary()], { mis_1: { mission: detail() } })
    expect(fake.listCalls()).toBe(1)
    expect(fake.detailCalls()).toBe(1)
    expect(fake.listenerCount()).toBe(2)

    controller.sync()
    controller.sync()
    expect(fake.listCalls()).toBe(1)
    expect(fake.detailCalls()).toBe(1)
    expect(fake.listenerCount()).toBe(2)
  })

  test("follows missionChanged for the mounted session and ignores other sessions", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    await settleInitial(fake, [], {})
    expect(fake.listenerCount("missionChanged")).toBe(1)
    expect(fake.listenerCount("changed")).toBe(1)

    fake.emit("missionChanged", { mainSessionID: "ses_other", missionID: "mis_x" })
    fake.emit("missionChanged", {})
    fake.emit("missionChanged", undefined)
    expect(timers.size).toBe(0)

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)
    fake.listRequests[1]!.resolve({ missions: [] })
    await flush()

    fake.emit("changed", { rootSessionID: "ses_other", runID: "run-1", revision: 1 })
    // `changed` always refreshes the cheap list: the root belongs to some mission
    // in this session even when it is not the selected coordinator.
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_THROTTLE_MS)
    expect(fake.listCalls()).toBe(3)
  })

  test("a missionChanged event for a non-selected mission reads no detail", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a"), summary("mis_b")], {
      mis_a: { mission: detail("mis_a") },
    })
    expect(fake.detailCalls()).toBe(1)

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_b" })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(1)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a"), summary("mis_b")] })
    await flush()
    expect(fake.detailCalls()).toBe(1)
  })

  test("a changed event for the selected coordinator reads detail; another run does not", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a")], { mis_a: { mission: detail("mis_a") } })

    fake.emit("changed", { rootSessionID: "ses_other", runID: "run-x", revision: 2 })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(1)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a")] })
    await flush()

    // Reset the throttle window: this event arrives after a quiet spell.
    timers.advance(REFRESH_THROTTLE_MS)
    fake.emit("changed", { rootSessionID: "ses_coord_mis_a", runID: "run-1", revision: 3 })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(3)
    expect(fake.detailCalls()).toBe(2)
    fake.listRequests[2]!.resolve({ missions: [summary("mis_a")] })
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_a", "rev-1") })
    await flush()
  })

  test("finished mission detail is cached and served without another detail call", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [
      summary("mis_a", { state: "done", revision: "done-1" }),
      summary("mis_b", { state: "done", revision: "done-2" }),
    ]
    controller.sync()
    await settleInitial(fake, list, {
      mis_a: { mission: detail("mis_a", "done-1", { state: "done" }) },
    })
    expect(fake.detailCalls()).toBe(1)

    controller.select("mis_b")
    expect(fake.detailCalls()).toBe(2)
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_b", "done-2", { state: "done" }),
    })
    await flush()

    // Back to a finished mission whose list revision is unchanged: cache, no call.
    controller.select("mis_a")
    expect(fake.detailCalls()).toBe(2)
    expect(controller.state().detail?.id).toBe("mis_a")

    // A list refresh with the same revisions also spends no detail call.
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_b" })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    expect(fake.detailCalls()).toBe(2)
  })

  test("a changed revision refetches the selected detail", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a", { revision: "r1" })], {
      mis_a: { mission: detail("mis_a", "r1") },
    })

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a", { revision: "r2" })] })
    await flush()
    // The list's new revision invalidates the cached detail once.
    expect(fake.detailCalls()).toBe(2)
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_a", "r2") })
    await flush()
    expect(controller.state().detail?.revision).toBe("r2")
  })

  test("the detail cache is bounded (LRU)", () => {
    expect(DETAIL_CACHE_SIZE).toBeGreaterThanOrEqual(10)
    expect(DETAIL_CACHE_SIZE).toBeLessThanOrEqual(50)
  })

  test("bounded detail cache covers the configured number of missions", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      cacheSize: 2,
    })
    const list = [
      summary("mis_a", { state: "done", revision: "ra" }),
      summary("mis_b", { state: "done", revision: "rb" }),
      summary("mis_c", { state: "done", revision: "rc" }),
    ]
    controller.sync()
    await settleInitial(fake, list, { mis_a: { mission: detail("mis_a", "ra", { state: "done" }) } })
    controller.select("mis_b")
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_b", "rb", { state: "done" }) })
    await flush()
    controller.select("mis_c")
    fake.detailRequests[2]!.request.resolve({ mission: detail("mis_c", "rc", { state: "done" }) })
    await flush()
    // mis_a has been evicted, so selecting it reads detail again.
    controller.select("mis_a")
    expect(fake.detailCalls()).toBe(4)
    fake.detailRequests[3]!.request.resolve({ mission: detail("mis_a", "ra", { state: "done" }) })
    await flush()
  })

  test("hidden panels spend no calls and refresh once when shown", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.setVisible(false)
    controller.sync()
    expect(fake.listCalls()).toBe(0)

    for (let index = 0; index < 10; index += 1) {
      fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
      timers.advance(100)
    }
    timers.advance(2_000)
    expect(fake.listCalls()).toBe(0)
    expect(fake.detailCalls()).toBe(0)

    controller.setVisible(true)
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(1)
    fake.listRequests[0]!.resolve({ missions: [summary()] })
    await flush()
    expect(fake.detailCalls()).toBe(1)
    fake.detailRequests[0]!.request.resolve({ mission: detail() })
    await flush()

    // The owed refresh was spent exactly once.
    timers.advance(REFRESH_THROTTLE_MS * 2)
    expect(fake.listCalls()).toBe(1)
  })

  test("a 50-event / 2s burst costs at most 5 list and 5 detail calls with 150ms fetches", async () => {
    const timers = new FakeTimers()
    let listCalls = 0
    let detailCalls = 0
    let revision = 1
    const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>([
      ["missionChanged", new Set()],
      ["changed", new Set()],
    ])
    const client: RunClient = {
      rpc() {
        return {
          missionList() {
            listCalls++
            const request = deferred<MissionListOutput>()
            timers.set(() => {
              revision += 1
              request.resolve({
                missions: [summary("mis_1", { revision: `r${revision}` })],
              })
            }, 150)
            return request.promise
          },
          missionDetail(input) {
            detailCalls++
            const request = deferred<MissionDetailOutput>()
            timers.set(() => {
              request.resolve({ mission: detail(input.missionID, `r${revision}`) })
            }, 150)
            return request.promise
          },
          events: {
            on(event, handler) {
              listeners.get(event)!.add(handler)
              return () => listeners.get(event)!.delete(handler)
            },
          },
        }
      },
    }
    const controller = createRunController({
      getSession: () => session("ses_root", client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    const flushAll = async () => {
      for (let step = 0; step < 6; step += 1) await Promise.resolve()
    }
    controller.sync()
    // Advance the whole 2s burst in 40ms slices while each fetch takes 150ms.
    for (let index = 0; index < 50; index += 1) {
      const event = index % 2 === 0 ? "missionChanged" : "changed"
      const data =
        event === "missionChanged"
          ? { mainSessionID: "ses_root", missionID: "mis_1" }
          : { rootSessionID: "ses_coord_mis_1", runID: "run_1", revision: index }
      for (const listener of [...listeners.get(event)!]) listener({ data })
      timers.advance(40)
      await flushAll()
    }
    timers.advance(2_000)
    await flushAll()

    expect(listCalls).toBeLessThanOrEqual(5)
    expect(detailCalls).toBeLessThanOrEqual(5)
    expect(listCalls).toBeGreaterThanOrEqual(1)
    // No polling: the final wait spent nothing new.
    const settledList = listCalls
    timers.advance(5_000)
    await flushAll()
    expect(listCalls).toBe(settledList)
    controller.dispose()
  })

  test("the first event after a quiet spell fires within 50ms (leading)", () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.scheduleRefresh("list")
    expect(REFRESH_LEADING_MS).toBeLessThanOrEqual(50)
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(1)
  })

  test("a streaming burst keeps at most one list refresh per window", async () => {
    const timers = new FakeTimers()
    let listCalls = 0
    const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>([
      ["missionChanged", new Set()],
      ["changed", new Set()],
    ])
    const client: RunClient = {
      rpc() {
        return {
          missionList() {
            listCalls++
            return Promise.resolve({ missions: [] })
          },
          missionDetail() {
            return Promise.resolve<MissionDetailOutput>({})
          },
          events: {
            on(event, handler) {
              listeners.get(event)!.add(handler)
              return () => listeners.get(event)!.delete(handler)
            },
          },
        }
      },
    }
    const controller = createRunController({
      getSession: () => session("ses_root", client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    for (let index = 0; index < 50; index += 1) {
      controller.scheduleRefresh("list")
      timers.advance(40)
      await Promise.resolve()
    }
    // ~2s / 750ms windows: three leading/trailing refreshes, never 50.
    expect(listCalls).toBeGreaterThanOrEqual(2)
    expect(listCalls).toBeLessThanOrEqual(4)
  })

  test("dispose drops a queued trailing refresh and resolves a pending refresh", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    const pending = controller.refresh()
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    timers.advance(REFRESH_THROTTLE_MS)
    expect(fake.listCalls()).toBe(1)

    controller.dispose()
    // Unmount must not leave a caller (or the panel) waiting on a fetch that never lands.
    await pending

    fake.listRequests[0]!.resolve({ missions: [summary("late")] })
    await flush()
    expect(fake.listCalls()).toBe(1)
    expect(controller.state().missions).toEqual([])
    expect(timers.size).toBe(0)
  })

  test("dispose unsubscribes, cancels the timer, and drops in-flight work", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    const inFlight = fake.listRequests[0]!
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)

    controller.dispose()
    expect(fake.listenerCount()).toBe(0)
    expect(timers.size).toBe(0)

    timers.advance(REFRESH_THROTTLE_MS)
    expect(fake.listCalls()).toBe(1)

    const before = controller.state()
    inFlight.resolve({ missions: [summary("late")] })
    await flush()
    expect(controller.state()).toEqual(before)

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
    controller.select("mis_1")

    expect(fake.listenerCount()).toBe(0)
    expect(fake.listCalls()).toBe(0)
    expect(fake.detailCalls()).toBe(0)
  })

  test("a new client under the same session re-subscribes and refetches", async () => {
    const timers = new FakeTimers()
    const first = fakeClient()
    const second = fakeClient()
    let current = session("ses_root", first.client)

    const controller = createRunController({
      getSession: () => current,
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    await settleInitial(first, [summary("old")], { old: { mission: detail("old") } })
    expect(first.listenerCount()).toBe(2)
    expect(controller.state().missions).toEqual([summary("old")])

    // The daemon restarted: the session ref now carries a new client.
    current = session("ses_root", second.client)
    controller.sync()

    expect(first.listenerCount()).toBe(0)
    expect(second.listenerCount()).toBe(2)
    expect(second.requestedSessions).toEqual(["ses_root"])

    second.listRequests[0]!.resolve({ missions: [summary("new")] })
    await flush()
    second.detailRequests[0]!.request.resolve({ mission: detail("new") })
    await flush()
    expect(controller.state().missions).toEqual([summary("new")])

    first.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(0)

    second.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_1" })
    expect(timers.size).toBe(1)
    timers.advance(REFRESH_LEADING_MS)
    expect(second.listCalls()).toBe(2)
  })
})

describe("event-driven detail freshness", () => {
  test("an event always refetches a finished mission's detail, even with a matching revision", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [summary("mis_a", { state: "done", revision: "done-1" })]
    controller.sync()
    await settleInitial(fake, list, {
      mis_a: { mission: detail("mis_a", "done-1", { state: "done" }) },
    })
    expect(fake.detailCalls()).toBe(1)

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(REFRESH_LEADING_MS)
    // The forced event refresh starts immediately instead of serving the cache.
    expect(fake.detailCalls()).toBe(2)
    fake.listRequests[1]!.resolve({ missions: list })
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_a", "done-1", { state: "done" }),
    })
    await flush()

    // A run-level event for the same finished mission also refetches.
    timers.advance(REFRESH_THROTTLE_MS)
    fake.emit("changed", { rootSessionID: "ses_coord_mis_a", runID: "run_1", revision: 2 })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.detailCalls()).toBe(3)
    fake.listRequests[2]!.resolve({ missions: list })
    fake.detailRequests[2]!.request.resolve({
      mission: detail("mis_a", "done-1", { state: "done" }),
    })
    await flush()
  })

  test("missionChanged invalidates a non-selected cached detail", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [
      summary("mis_a", { state: "done", revision: "ra" }),
      summary("mis_b", { state: "done", revision: "rb" }),
    ]
    controller.sync()
    await settleInitial(fake, list, {
      mis_a: { mission: detail("mis_a", "ra", { state: "done" }) },
    })
    controller.select("mis_b")
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_b", "rb", { state: "done" }),
    })
    await flush()
    controller.select("mis_a")
    expect(fake.detailCalls()).toBe(2)

    // B was cached, but its event says its runs changed. Selecting it again
    // must refetch even though its record revision is unchanged.
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_b" })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    controller.select("mis_b")
    expect(fake.detailCalls()).toBe(3)
    fake.detailRequests[2]!.request.resolve({
      mission: detail("mis_b", "rb", { state: "done" }),
    })
    await flush()
  })

  test("a changed event invalidates cached details by coordinator session", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [
      summary("mis_a", { state: "done", revision: "ra" }),
      summary("mis_b", { state: "done", revision: "rb" }),
    ]
    controller.sync()
    await settleInitial(fake, list, {
      mis_a: { mission: detail("mis_a", "ra", { state: "done" }) },
    })
    controller.select("mis_b")
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_b", "rb", { state: "done" }),
    })
    await flush()
    controller.select("mis_a")
    expect(fake.detailCalls()).toBe(2)

    fake.emit("changed", { rootSessionID: "ses_coord_mis_b", runID: "run_b", revision: 9 })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    controller.select("mis_b")
    expect(fake.detailCalls()).toBe(3)
    fake.detailRequests[2]!.request.resolve({
      mission: detail("mis_b", "rb", { state: "done" }),
    })
    await flush()
  })

  test("a changed event matching nothing cached and not the selection ignores detail", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a", { state: "done", revision: "ra" })], {
      mis_a: { mission: detail("mis_a", "ra", { state: "done" }) },
    })
    fake.emit("changed", { rootSessionID: "ses_unknown", runID: "run_x", revision: 3 })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a", { state: "done", revision: "ra" })] })
    await flush()
    expect(fake.detailCalls()).toBe(1)
  })

  test("partial detail responses are never served from the finished cache", async () => {
    const variants: Array<Partial<MissionTimeline>> = [
      { partial: true },
      { runsTruncated: true },
    ]
    for (const variant of variants) {
      const timers = new FakeTimers()
      const fake = fakeClient()
      const controller = createRunController({
        getSession: () => session("ses_root", fake.client),
        now: () => timers.now,
        setTimer: timers.set,
        clearTimer: timers.clear,
      })
      const list = [
        summary("mis_a", { state: "done", revision: "ra" }),
        summary("mis_b", { state: "done", revision: "rb" }),
      ]
      controller.sync()
      await settleInitial(fake, list, {
        mis_a: {
          mission: detail("mis_a", "ra", { state: "done", ...variant }),
          partial: variant.partial === true,
        },
      })
      controller.select("mis_b")
      fake.detailRequests[1]!.request.resolve({
        mission: detail("mis_b", "rb", { state: "done" }),
      })
      await flush()
      // A partial detail is not a cache hit: selecting it again retries.
      controller.select("mis_a")
      expect(fake.detailCalls()).toBe(3)
      fake.detailRequests[2]!.request.resolve({
        mission: detail("mis_a", "ra", { state: "done" }),
      })
      await flush()
      controller.dispose()
    }
  })

  test("events while hidden invalidate the cache and the show refresh covers list + detail", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [summary("mis_a", { state: "done", revision: "ra" })]
    controller.sync()
    await settleInitial(fake, list, {
      mis_a: { mission: detail("mis_a", "ra", { state: "done" }) },
    })
    controller.setVisible(false)
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(2_000)
    await flush()
    expect(fake.listCalls()).toBe(1)
    expect(fake.detailCalls()).toBe(1)

    controller.setVisible(true)
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)
    // The show refresh forces detail because the event invalidated the cache.
    expect(fake.detailCalls()).toBe(2)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    expect(fake.detailCalls()).toBe(2)
  })
})


describe("review regressions", () => {
  test("stringifies a non-Error list failure", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })
    const pending = controller.refresh()
    fake.listRequests[0]!.reject("offline")
    await pending
    expect(controller.state().error).toBe("offline")
    expect(controller.state().loading).toBe(false)
  })

  test("resubscribes when the mounted session id changes on the same client", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    let id = "ses_one"
    const controller = createRunController({
      getSession: () => session(id, fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.listRequests[0]!.resolve({ missions: [] })
    await flush()

    id = "ses_two"
    controller.sync()
    fake.listRequests[1]!.resolve({ missions: [] })
    await flush()
    expect(fake.listenerCount()).toBe(2)

    fake.emit("missionChanged", { mainSessionID: "ses_one", missionID: "mis_1" })
    expect(timers.size).toBe(0)
    fake.emit("missionChanged", { mainSessionID: "ses_two", missionID: "mis_1" })
    expect(timers.size).toBe(1)
  })

  test("hide moves a queued trailing fetch to owed and starts nothing until shown", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a")], { mis_a: { mission: detail("mis_a") } })
    expect(fake.listCalls()).toBe(1)
    expect(fake.detailCalls()).toBe(1)

    // Start a slow refresh, then queue a trailing refresh while it is in flight.
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(2)
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(REFRESH_THROTTLE_MS)
    // The throttle fired; both streams turned it into their single trailing fetch.
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(2)

    controller.setVisible(false)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a")] })
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_a") })
    await flush()
    timers.advance(5_000)
    await flush()
    // Nothing new started while hidden, including the queued trailing work.
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(2)

    controller.setVisible(true)
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(3)
    expect(fake.detailCalls()).toBe(3)
    fake.listRequests[2]!.resolve({ missions: [summary("mis_a")] })
    fake.detailRequests[2]!.request.resolve({ mission: detail("mis_a") })
    await flush()
    timers.advance(5_000)
    expect(fake.listCalls()).toBe(3)
    expect(fake.detailCalls()).toBe(3)
  })

  test("a target change during a detail fetch clears flights and resolves refresh()", async () => {
    const oldClient = fakeClient()
    const newClient = fakeClient()
    let current = session("ses_one", oldClient.client)
    const controller = createRunController({ getSession: () => current })

    controller.sync()
    oldClient.listRequests[0]!.resolve({ missions: [summary("mis_a")] })
    await flush()
    // The detail fetch is still open.
    expect(oldClient.detailCalls()).toBe(1)
    const pending = controller.refresh()
    oldClient.listRequests[1]!.resolve({ missions: [summary("mis_a")] })
    await flush()

    // Switch to a target whose list is empty while the old detail is unsettled.
    current = session("ses_two", newClient.client)
    controller.sync()
    newClient.listRequests[0]!.resolve({ missions: [] })
    await pending
    await flush()

    expect(controller.state().missions).toEqual([])
    expect(controller.state().detail).toBeUndefined()

    // The old detail response must still be dropped.
    oldClient.detailRequests[0]!.request.resolve({ mission: detail("mis_a") })
    await flush()
    expect(controller.state().detail).toBeUndefined()
  })

  test("changed while the selected detail is still loading queues a detail refetch", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    fake.listRequests[0]!.resolve({ missions: [summary("mis_a")] })
    await flush()
    expect(fake.detailCalls()).toBe(1)

    // The coordinator id is not known yet because the detail has not resolved.
    fake.emit("changed", { rootSessionID: "ses_coord_mis_a", runID: "run_1", revision: 1 })
    timers.advance(REFRESH_LEADING_MS)
    expect(fake.listCalls()).toBe(2)

    // The first detail resolves; the queued event refresh starts a second one.
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_a") })
    await flush()
    expect(fake.detailCalls()).toBe(2)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a")] })
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_a") })
    await flush()
    expect(controller.state().detail?.id).toBe("mis_a")
  })

  test("a stale detail response never renders under a newly selected mission", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })
    controller.sync()
    fake.listRequests[0]!.resolve({
      missions: [summary("mis_a"), summary("mis_b")],
    })
    await flush()
    expect(fake.detailCalls()).toBe(1)
    expect(fake.requestedMissionIDs).toEqual(["mis_a"])

    controller.select("mis_b")
    expect(fake.requestedMissionIDs).toEqual(["mis_a", "mis_b"])
    expect(controller.state().selectedMissionID).toBe("mis_b")

    // A resolves after the selection moved; it must not publish.
    fake.detailRequests[0]!.request.resolve({
      mission: detail("mis_a", "rev-a", { goal: "stale A" }),
    })
    await flush()
    expect(controller.state().detail?.id).not.toBe("mis_a")

    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_b", "rev-b") })
    await flush()
    expect(controller.state().detail?.id).toBe("mis_b")
    expect(fake.detailCalls()).toBe(2)
  })
})

describe("detail error handling", () => {
  test("a detail refresh failure keeps the last timeline and reports the error", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    controller.sync()
    await settleInitial(fake, [summary("mis_a")], { mis_a: { mission: detail("mis_a") } })
    expect(controller.state().detail?.id).toBe("mis_a")

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_a" })
    timers.advance(REFRESH_LEADING_MS)
    fake.listRequests[1]!.resolve({ missions: [summary("mis_a")] })
    fake.detailRequests[1]!.request.reject(new Error("detail down"))
    await flush()

    expect(controller.state().detail?.id).toBe("mis_a")
    expect(controller.state().detailError).toBe("detail down")
  })
})

describe("all missions view", () => {
  function allController(fake: FakeClient, timers = new FakeTimers()) {
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      initialView: "all",
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    return { controller, timers }
  }

  test("opens on All with one detail read for the active mission and none for 19 finished", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    const missions = [
      summary("mis_active", { state: "running" }),
      ...Array.from({ length: 19 }, (_, index) =>
        summary(`mis_done_${index}`, { state: "done", revision: `done-${index}` }),
      ),
    ]
    const pending = controller.refresh()
    expect(controller.state().view).toBe("all")
    expect(controller.state().selectedMissionID).toBeUndefined()
    fake.listRequests[0]!.resolve({ missions })
    await flush()

    expect(fake.detailCalls()).toBe(1)
    expect(fake.requestedMissionIDs).toEqual(["mis_active"])
    expect(controller.state().expandedMissionIDs).toEqual(["mis_active"])
    fake.detailRequests[0]!.request.resolve({
      mission: detail("mis_active", "rev-1"),
    })
    await pending
    expect(controller.state().details.mis_active?.detail?.id).toBe("mis_active")
  })

  test("a finished mission fetches only when expanded and is then served from cache", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    const missions = [
      summary("mis_active", { state: "running" }),
      summary("mis_done", { state: "done", revision: "done-1" }),
    ]
    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({ missions })
    await flush()
    expect(fake.detailCalls()).toBe(1)
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await pending

    controller.toggleMission("mis_done")
    expect(fake.detailCalls()).toBe(2)
    expect(fake.requestedMissionIDs.at(-1)).toBe("mis_done")
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_done", "done-1", { state: "done" }),
    })
    await flush()
    expect(controller.state().details.mis_done?.detail?.state).toBe("done")

    controller.toggleMission("mis_done")
    expect(fake.detailCalls()).toBe(2)
    expect(controller.state().expandedMissionIDs).toEqual(["mis_active"])

    // Reopening a collapsed mission is a cache hit, not a new call.
    controller.toggleMission("mis_done")
    expect(fake.detailCalls()).toBe(2)
    expect(controller.state().details.mis_done?.detail?.id).toBe("mis_done")
  })

  test("an active mission cannot be collapsed and its head stays expanded", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    controller.sync()
    fake.listRequests[0]!.resolve({ missions: [summary("mis_active", { state: "running" })] })
    await flush()
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await flush()
    expect(controller.state().expandedMissionIDs).toEqual(["mis_active"])
    controller.toggleMission("mis_active")
    expect(controller.state().expandedMissionIDs).toEqual(["mis_active"])
    expect(fake.detailCalls()).toBe(1)
  })

  test("refreshing the All view costs one list and one detail for one active mission", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    const missions = [
      summary("mis_active", { state: "running" }),
      ...Array.from({ length: 19 }, (_, index) =>
        summary(`mis_done_${index}`, { state: "done", revision: `done-${index}` }),
      ),
    ]
    const first = controller.refresh()
    fake.listRequests[0]!.resolve({ missions })
    await flush()
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await first

    const beforeList = fake.listCalls()
    const beforeDetail = fake.detailCalls()
    const second = controller.refresh()
    fake.listRequests[1]!.resolve({ missions })
    await flush()
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_active") })
    await second
    expect(fake.listCalls() - beforeList).toBe(1)
    expect(fake.detailCalls() - beforeDetail).toBe(1)
  })

  test("concurrent expanded details are bounded", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    controller.setVisible(true)
    const missions = Array.from({ length: 4 }, (_, index) =>
      summary(`mis_run_${index}`, { state: "running", revision: `r${index}` }),
    )
    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({ missions })
    await flush()
    expect(fake.detailCalls()).toBe(2)

    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_run_0", "r0") })
    await flush()
    expect(fake.detailCalls()).toBe(3)
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_run_1", "r1") })
    await flush()
    expect(fake.detailCalls()).toBe(4)
    for (const request of fake.detailRequests.slice(2)) {
      request.request.resolve({
        mission: detail(request.missionID, missions.find((mission) => mission.id === request.missionID)?.revision),
      })
    }
    await pending
    expect(controller.state().details).toHaveProperty("mis_run_3")
  })

  test("missionChanged for a collapsed mission never reads its detail", async () => {
    const fake = fakeClient()
    const { controller, timers } = allController(fake)
    const missions = [
      summary("mis_active", { state: "running" }),
      summary("mis_done", { state: "done", revision: "done-1" }),
    ]
    controller.sync()
    fake.listRequests[0]!.resolve({ missions })
    await flush()
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await flush()
    const detailsBefore = fake.detailCalls()

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_done" })
    timers.advance(REFRESH_THROTTLE_MS)
    expect(fake.listCalls()).toBe(2)
    expect(fake.detailCalls()).toBe(detailsBefore)
    fake.listRequests[1]!.resolve({ missions })
    await flush()
    expect(fake.detailCalls()).toBe(detailsBefore)
  })

  test("selecting a mission leaves All; selecting All returns to the default view", async () => {
    const fake = fakeClient()
    const { controller } = allController(fake)
    const missions = [summary("mis_active", { state: "running" }), summary("mis_done", { state: "done" })]
    const pending = controller.refresh()
    fake.listRequests[0]!.resolve({ missions })
    await flush()
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await pending

    controller.select("mis_done")
    expect(controller.state().view).toBe("mission")
    expect(controller.state().selectedMissionID).toBe("mis_done")
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_done", "rev-1", { state: "done" }) })
    await flush()
    expect(controller.state().detail?.id).toBe("mis_done")

    controller.selectAll()
    expect(controller.state().view).toBe("all")
    expect(controller.state().selectedMissionID).toBeUndefined()
    expect(controller.state().detail).toBeUndefined()
    expect(controller.state().expandedMissionIDs).toEqual(["mis_active"])
  })
})

describe("all missions view refresh edges", () => {
  function allController(fake: FakeClient, timers = new FakeTimers()) {
    return {
      controller: createRunController({
        getSession: () => session("ses_root", fake.client),
        initialView: "all",
        now: () => timers.now,
        setTimer: timers.set,
        clearTimer: timers.clear,
      }),
      timers,
    }
  }

  test("a forced refresh during an in-flight detail becomes one trailing read", async () => {
    const fake = fakeClient()
    const { controller, timers } = allController(fake)
    const list = [summary("mis_active", { state: "running" })]
    controller.sync()
    fake.listRequests[0]!.resolve({ missions: list })
    await flush()
    expect(fake.detailCalls()).toBe(1)

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_active" })
    timers.advance(REFRESH_THROTTLE_MS)
    expect(fake.listCalls()).toBe(2)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    // The forced detail request arrived while the first read was in flight: no
    // parallel duplicate, one trailing read after it settles.
    expect(fake.detailCalls()).toBe(1)
    fake.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await flush()
    expect(fake.detailCalls()).toBe(2)
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_active") })
    await flush()
    expect(controller.state().details.mis_active?.detail?.id).toBe("mis_active")
  })

  test("running to done costs one trailing detail read, then zero, and stays collapsed", async () => {
    const fake = fakeClient()
    const { controller, timers } = allController(fake)
    controller.sync()
    fake.listRequests[0]!.resolve({
      missions: [summary("mis_transition", { state: "running", revision: "running-1" })],
    })
    await flush()
    expect(fake.detailCalls()).toBe(1)
    fake.detailRequests[0]!.request.resolve({
      mission: detail("mis_transition", "running-1", { state: "running" }),
    })
    await flush()
    expect(controller.state().expandedMissionIDs).toEqual(["mis_transition"])

    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_transition" })
    timers.advance(REFRESH_THROTTLE_MS)
    const doneSummary = summary("mis_transition", {
      state: "done",
      revision: "done-1",
      final: { outcome: "verified", at: 2 },
    })
    fake.listRequests[1]!.resolve({ missions: [doneSummary] })
    await flush()
    expect(fake.detailCalls()).toBe(2)
    expect(controller.state().expandedMissionIDs).toEqual([])
    fake.detailRequests[1]!.request.resolve({
      mission: detail("mis_transition", "done-1", {
        state: "done",
        final: { outcome: "verified", at: 2 },
        runs: [
          {
            id: "run_1",
            createdAt: 1,
            orders: [
              {
                id: "O1",
                goal: "finish",
                agent: "orca-builder",
                stage: "verified",
                createdAt: 1,
                startedAt: 1,
                returnedAt: 2,
                verdict: "verified",
              },
            ],
          },
        ],
        total: { cost: 0.25, includesCoordinator: true, estimated: false, listPrice: false, partial: false },
      }),
    })
    await flush()
    expect(controller.state().facts.mis_transition).toEqual({
      workerCount: 1,
      total: { cost: 0.25, includesCoordinator: true, estimated: false, listPrice: false, partial: false },
    })

    // A later list refresh has the same finished revision: no transition read,
    // no re-expansion, no detail call.
    const before = fake.detailCalls()
    fake.emit("missionChanged", { mainSessionID: "ses_root", missionID: "mis_transition" })
    timers.advance(REFRESH_THROTTLE_MS)
    fake.listRequests[2]!.resolve({ missions: [doneSummary] })
    await flush()
    expect(fake.detailCalls()).toBe(before)
    expect(controller.state().expandedMissionIDs).toEqual([])
  })
})

describe("all missions expansion memory", () => {
  test("expansion survives a same-session daemon restart but clears on a new session", async () => {
    const one = fakeClient()
    let current = session("ses_root", one.client)
    const controller = createRunController({
      getSession: () => current,
      initialView: "all",
    })
    const list = [
      summary("mis_active", { state: "running" }),
      summary("mis_done", { state: "done", revision: "done-1" }),
    ]
    controller.sync()
    one.listRequests[0]!.resolve({ missions: list })
    await flush()
    one.detailRequests[0]!.request.resolve({ mission: detail("mis_active") })
    await flush()
    controller.toggleMission("mis_done")
    one.detailRequests[1]!.request.resolve({
      mission: detail("mis_done", "done-1", { state: "done" }),
    })
    await flush()
    expect(controller.state().expandedMissionIDs).toContain("mis_done")

    // Same session id, new client: the daemon restarted but the human's choice
    // for this mission is still theirs.
    const two = fakeClient()
    current = session("ses_root", two.client)
    controller.sync()
    two.listRequests[0]!.resolve({ missions: list })
    await flush()
    expect(controller.state().expandedMissionIDs).toContain("mis_done")

    // A different session is a different panel: choices start clean.
    const three = fakeClient()
    current = session("ses_other", three.client)
    controller.sync()
    three.listRequests[0]!.resolve({ missions: list })
    await flush()
    expect(controller.state().expandedMissionIDs).not.toContain("mis_done")
    controller.dispose()
  })
})

describe("all missions detail retry backoff", () => {
  test("a failing detail is not retried by every list refresh", async () => {
    const fake = fakeClient()
    const timers = new FakeTimers()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      initialView: "all",
      now: () => timers.now,
      setTimer: timers.set,
      clearTimer: timers.clear,
    })
    const list = [summary("mis_active", { state: "running" })]
    controller.sync()
    fake.listRequests[0]!.resolve({ missions: list })
    await flush()
    expect(fake.detailCalls()).toBe(1)
    fake.detailRequests[0]!.request.reject(new Error("detail down"))
    await flush()
    expect(controller.state().details.mis_active?.error).toBe("detail down")

    // A plain list refresh inside the backoff window does not retry.
    controller.scheduleRefresh("list")
    timers.advance(REFRESH_THROTTLE_MS)
    fake.listRequests[1]!.resolve({ missions: list })
    await flush()
    expect(fake.detailCalls()).toBe(1)

    // An explicit refresh is allowed to try again.
    const pending = controller.refresh()
    fake.listRequests[2]!.resolve({ missions: list })
    await flush()
    fake.detailRequests[1]!.request.resolve({ mission: detail("mis_active") })
    await pending
    expect(fake.detailCalls()).toBe(2)
    controller.dispose()
  })
})
