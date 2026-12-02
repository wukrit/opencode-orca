import { describe, expect, test } from "bun:test"
import {
  DIAGNOSTICS_COPY_LIMIT,
  REFRESH_COALESCE_MS,
  createDiagnosticActions,
  createRunController,
  type DiagnosticActionOptions,
  type DiagnosticsActionOutcome,
  type DoctorActionOutcome,
  type RunClient,
  type RunSession,
  type TimerHandle,
} from "../src/gui/controller.ts"
import type { DiagnosticsExport, DiagnosticsExportFilter } from "../src/orca/diagnostics.ts"
import type { DoctorReport } from "../src/orca/doctor.ts"
import type { RunView } from "../src/orca/types.ts"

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

function run(id = "run-1"): RunView {
  return {
    id,
    rootSessionID: "ses_root",
    revision: 1,
    updatedAt: 0,
    orders: [],
    decisions: [],
    unattributed: [],
  }
}

interface FakeClient {
  client: RunClient
  requests: Array<Deferred<{ runs?: RunView[] }>>
  doctorRequests: Array<Deferred<DoctorReport>>
  doctorInputs: Array<Record<string, never>>
  diagnosticsRequests: Array<Deferred<DiagnosticsExport>>
  diagnosticsInputs: DiagnosticsExportFilter[]
  requestedSessions: string[]
  emit(data: unknown): void
  listenerCount(): number
}

/** A fake RPC client that records state calls and lets the test answer each one by hand. */
function fakeClient(): FakeClient {
  const requests: Array<Deferred<{ runs?: RunView[] }>> = []
  const doctorRequests: Array<Deferred<DoctorReport>> = []
  const doctorInputs: Array<Record<string, never>> = []
  const diagnosticsRequests: Array<Deferred<DiagnosticsExport>> = []
  const diagnosticsInputs: DiagnosticsExportFilter[] = []
  const requestedSessions: string[] = []
  const listeners = new Set<(event: { data?: unknown }) => void>()

  const client: RunClient = {
    rpc() {
      return {
        state(input) {
          requestedSessions.push(input.rootSessionID)
          const request = deferred<{ runs?: RunView[] }>()
          requests.push(request)
          return request.promise
        },
        doctor(input) {
          doctorInputs.push(input)
          const request = deferred<DoctorReport>()
          doctorRequests.push(request)
          return request.promise
        },
        diagnosticsExport(input) {
          diagnosticsInputs.push(input)
          const request = deferred<DiagnosticsExport>()
          diagnosticsRequests.push(request)
          return request.promise
        },
        events: {
          on(_event, handler) {
            listeners.add(handler)
            return () => {
              listeners.delete(handler)
            }
          },
        },
      }
    },
  }

  return {
    client,
    requests,
    doctorRequests,
    doctorInputs,
    diagnosticsRequests,
    diagnosticsInputs,
    requestedSessions,
    emit(data) {
      for (const listener of [...listeners]) listener({ data })
    },
    listenerCount: () => listeners.size,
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

function doctorReport(overrides: Partial<DoctorReport> = {}): DoctorReport {
  return { ok: true, checks: [], ...overrides }
}

function diagnosticsReport(overrides: Partial<DiagnosticsExport> = {}): DiagnosticsExport {
  return {
    v: 1,
    enabled: true,
    order: "oldest",
    events: [],
    total: 0,
    truncated: false,
    dropped: 0,
    ...overrides,
  }
}

interface ActionHarness {
  actions: ReturnType<typeof createDiagnosticActions>
  copied: string[]
  doctorOutcomes: DoctorActionOutcome[]
  diagnosticsOutcomes: DiagnosticsActionOutcome[]
}

function actionHarness(
  fake: FakeClient,
  copy: (text: string) => Promise<void> = async () => {},
): ActionHarness {
  const copied: string[] = []
  const doctorOutcomes: DoctorActionOutcome[] = []
  const diagnosticsOutcomes: DiagnosticsActionOutcome[] = []
  const actions = createDiagnosticActions({
    getSession: () => session("ses_root", fake.client),
    copy: async (text) => {
      copied.push(text)
      await copy(text)
    },
    onDoctor: (outcome) => doctorOutcomes.push(outcome),
    onDiagnostics: (outcome) => diagnosticsOutcomes.push(outcome),
  })
  return { actions, copied, doctorOutcomes, diagnosticsOutcomes }
}

describe("createRunController", () => {
  test("reports loading, then the fetched runs, and clears loading", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    expect(controller.state()).toEqual({ runs: [], error: "", loading: true })

    fake.requests[0].resolve({ runs: [run()] })
    await pending

    expect(controller.state()).toEqual({ runs: [run()], error: "", loading: false })
  })

  test("an empty RPC response is an empty, successful state", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const pending = controller.refresh()
    fake.requests[0].resolve({})
    await pending

    expect(controller.state()).toEqual({ runs: [], error: "", loading: false })
  })

  test("turns an RPC failure into an error state and keeps the last runs", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
    })

    const first = controller.refresh()
    fake.requests[0].resolve({ runs: [run("kept")] })
    await first

    const second = controller.refresh()
    fake.requests[1].reject(new Error("daemon down"))
    await second

    expect(controller.state()).toEqual({
      runs: [run("kept")],
      error: "daemon down",
      loading: false,
    })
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

    fake.requests[0].resolve({ runs: [run("first")] })
    await flush()

    // The second call never ran in parallel: it became a single trailing fetch.
    expect(fake.requests).toHaveLength(2)
    expect(controller.state().runs).toEqual([run("first")])

    fake.requests[1].resolve({ runs: [run("trailing")] })
    await Promise.all([first, second])
    expect(controller.state().runs).toEqual([run("trailing")])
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

    // Single-flight: the new target waits for the old request to settle.
    expect(oldClient.requests).toHaveLength(1)
    expect(newClient.requests).toHaveLength(0)
    expect(oldClient.listenerCount()).toBe(0)
    expect(newClient.listenerCount()).toBe(1)

    oldClient.requests[0].resolve({ runs: [run("stale")] })
    await flush()
    // The old response was dropped; only the new target's fetch ran.
    expect(controller.state().runs).toEqual([])
    expect(newClient.requests).toHaveLength(1)

    newClient.requests[0].resolve({ runs: [run("fresh")] })
    await first
    expect(controller.state()).toEqual({ runs: [run("fresh")], error: "", loading: false })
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

    newClient.requests[0].resolve({ runs: [run("fresh")] })
    await first
    expect(controller.state()).toEqual({ runs: [run("fresh")], error: "", loading: false })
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

    // Every event names the same target while the first fetch is still running.
    for (let revision = 1; revision <= 5; revision += 1) {
      fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision })
      timers.advance(REFRESH_COALESCE_MS)
    }
    expect(fake.requests).toHaveLength(1)

    fake.requests[0].resolve({ runs: [run("first")] })
    await flush()
    // The whole burst turned into exactly one trailing fetch.
    expect(fake.requests).toHaveLength(2)

    fake.requests[1].resolve({ runs: [run("trailing")] })
    await flush()
    expect(fake.requests).toHaveLength(2)
    expect(controller.state().runs).toEqual([run("trailing")])
    expect(timers.size).toBe(0)
  })

  test("an unchanged target does not refetch when the effect re-runs", async () => {
    const fake = fakeClient()
    const controller = createRunController({
      // A fresh wrapper each read, but the same server and session.
      getSession: () => ({ id: "ses_root", client: fake.client }),
    })

    controller.sync()
    fake.requests[0].resolve({ runs: [run()] })
    await flush()
    expect(fake.requests).toHaveLength(1)
    expect(fake.listenerCount()).toBe(1)

    // Reactivity may re-run the mount effect for unrelated inputs; that is not a new target.
    controller.sync()
    controller.sync()
    expect(fake.requests).toHaveLength(1)
    expect(fake.listenerCount()).toBe(1)
  })

  test("a failed fetch keeps the last runs and a later event recovers", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.requests[0].resolve({ runs: [run("kept")] })
    await flush()

    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 1 })
    timers.advance(REFRESH_COALESCE_MS)
    fake.requests[1].reject(new Error("daemon down"))
    await flush()
    expect(controller.state()).toEqual({
      runs: [run("kept")],
      error: "daemon down",
      loading: false,
    })

    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 2 })
    timers.advance(REFRESH_COALESCE_MS)
    fake.requests[2].resolve({ runs: [run("recovered")] })
    await flush()
    expect(controller.state()).toEqual({
      runs: [run("recovered")],
      error: "",
      loading: false,
    })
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
    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 1 })
    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(1)

    controller.dispose()
    // Unmount must not leave a caller (or the panel) waiting on a fetch that never lands.
    await pending

    fake.requests[0].resolve({ runs: [run("late")] })
    await flush()
    expect(fake.requests).toHaveLength(1)
    expect(controller.state().runs).toEqual([])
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

  test("follows only change events for the mounted session and coalesces them", async () => {
    const timers = new FakeTimers()
    const fake = fakeClient()
    const controller = createRunController({
      getSession: () => session("ses_root", fake.client),
      setTimer: timers.set,
      clearTimer: timers.clear,
    })

    controller.sync()
    fake.requests[0].resolve({ runs: [] })
    await tick()
    expect(fake.listenerCount()).toBe(1)

    fake.emit({ rootSessionID: "ses_other", runID: "run-1", revision: 1 })
    fake.emit({})
    fake.emit(undefined)
    expect(timers.size).toBe(0)

    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 2 })
    fake.emit({ rootSessionID: "ses_root", runID: "run-2", revision: 3 })
    expect(timers.size).toBe(1)

    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(2)
    expect(fake.requestedSessions).toEqual(["ses_root", "ses_root"])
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
    first.requests[0].resolve({ runs: [run("old")] })
    await tick()
    expect(first.listenerCount()).toBe(1)
    expect(controller.state().runs).toEqual([run("old")])

    // The daemon restarted: the session ref now carries a new client.
    current = session("ses_root", second.client)
    controller.sync()

    expect(first.listenerCount()).toBe(0)
    expect(second.listenerCount()).toBe(1)
    expect(second.requestedSessions).toEqual(["ses_root"])

    second.requests[0].resolve({ runs: [run("new")] })
    await tick()
    expect(controller.state().runs).toEqual([run("new")])

    // The old client is no longer followed.
    first.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 4 })
    expect(timers.size).toBe(0)

    second.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 5 })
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
    fake.requests[0].resolve({ runs: [] })
    await tick()

    id = "ses_two"
    controller.sync()
    fake.requests[1].resolve({ runs: [] })
    await tick()
    expect(fake.listenerCount()).toBe(1)

    fake.emit({ rootSessionID: "ses_one", runID: "run-1", revision: 1 })
    expect(timers.size).toBe(0)

    fake.emit({ rootSessionID: "ses_two", runID: "run-1", revision: 1 })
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
    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 1 })
    expect(timers.size).toBe(1)

    controller.dispose()
    expect(fake.listenerCount()).toBe(0)
    expect(timers.size).toBe(0)

    timers.advance(REFRESH_COALESCE_MS)
    expect(fake.requests).toHaveLength(1)

    const before = controller.state()
    inFlight.resolve({ runs: [run("late")] })
    await tick()
    expect(controller.state()).toEqual(before)

    // Dispose is idempotent and late events have nowhere to go.
    controller.dispose()
    fake.emit({ rootSessionID: "ses_root", runID: "run-1", revision: 2 })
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

describe("createDiagnosticActions", () => {
  test("doctor reports overall health when every check passes", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.runDoctor()
    expect(fake.doctorInputs).toEqual([{}])

    fake.doctorRequests[0].resolve(doctorReport({ checks: [{ name: "storage", ok: true }] }))
    expect(await pending).toEqual({ status: "ok" })
    expect(harness.doctorOutcomes).toEqual([{ status: "ok" }])
  })

  test("doctor presents only the failed check names and codes", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.runDoctor()
    fake.doctorRequests[0].resolve(
      doctorReport({
        ok: false,
        checks: [
          { name: "storage", ok: true },
          { name: "agents", ok: false, code: "agent_missing" },
          { name: "skill", ok: false, code: "skill_unreadable" },
        ],
      }),
    )

    expect(await pending).toEqual({
      status: "unhealthy",
      failed: [
        { name: "agents", code: "agent_missing" },
        { name: "skill", code: "skill_unreadable" },
      ],
    })
    expect(harness.doctorOutcomes).toEqual([
      {
        status: "unhealthy",
        failed: [
          { name: "agents", code: "agent_missing" },
          { name: "skill", code: "skill_unreadable" },
        ],
      },
    ])
  })

  test("doctor maps an RPC failure to a bare error outcome", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.runDoctor()
    fake.doctorRequests[0].reject(new Error("/home/user/secret prompt"))
    expect(await pending).toEqual({ status: "error" })
    // The raw failure text never reaches the panel.
    expect(harness.doctorOutcomes).toEqual([{ status: "error" }])
  })

  test("copy diagnostics exports a bounded oldest window and copies its JSON", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)
    const report = diagnosticsReport({
      total: 41,
      events: [
        {
          v: 1,
          ts: 1,
          level: "info",
          event: "setup.ok",
          subsystem: "setup",
          outcome: "ok",
        },
      ],
    })

    const pending = harness.actions.copyDiagnostics()
    expect(fake.diagnosticsInputs).toEqual([{ limit: DIAGNOSTICS_COPY_LIMIT, order: "oldest" }])

    fake.diagnosticsRequests[0].resolve(report)
    expect(await pending).toEqual({ status: "copied" })
    expect(harness.copied).toEqual([JSON.stringify(report)])
    expect(JSON.parse(harness.copied[0])).toEqual(report)
    expect(harness.diagnosticsOutcomes).toEqual([{ status: "copied" }])
  })

  test("copy diagnostics does not touch the clipboard when diagnostics are disabled", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.copyDiagnostics()
    fake.diagnosticsRequests[0].resolve(diagnosticsReport({ enabled: false }))

    expect(await pending).toEqual({ status: "disabled" })
    expect(harness.copied).toEqual([])
    expect(harness.diagnosticsOutcomes).toEqual([{ status: "disabled" }])
  })

  test("copy diagnostics maps an RPC failure without copying or exposing the error", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.copyDiagnostics()
    fake.diagnosticsRequests[0].reject(new Error("daemon down at /home/user"))
    expect(await pending).toEqual({ status: "error", stage: "rpc" })
    expect(harness.copied).toEqual([])
    expect(harness.diagnosticsOutcomes).toEqual([{ status: "error", stage: "rpc" }])
  })

  test("copy diagnostics maps a clipboard failure to a clipboard-stage error", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake, async () => {
      throw new Error("clipboard denied")
    })

    const pending = harness.actions.copyDiagnostics()
    fake.diagnosticsRequests[0].resolve(diagnosticsReport())
    expect(await pending).toEqual({ status: "error", stage: "clipboard" })
    expect(harness.diagnosticsOutcomes).toEqual([{ status: "error", stage: "clipboard" }])
  })

  test("a disposed doctor call drops its late result", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.runDoctor()
    harness.actions.dispose()
    fake.doctorRequests[0].resolve(doctorReport({ ok: false, checks: [] }))

    expect(await pending).toBeUndefined()
    expect(harness.doctorOutcomes).toEqual([])
  })

  test("a disposed diagnostics call neither copies nor reports its late export", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const pending = harness.actions.copyDiagnostics()
    harness.actions.dispose()
    fake.diagnosticsRequests[0].resolve(diagnosticsReport())

    expect(await pending).toBeUndefined()
    expect(harness.copied).toEqual([])
    expect(harness.diagnosticsOutcomes).toEqual([])
  })

  test("a newer doctor call overtakes an older result", async () => {
    const fake = fakeClient()
    const harness = actionHarness(fake)

    const first = harness.actions.runDoctor()
    const second = harness.actions.runDoctor()

    fake.doctorRequests[1].resolve(doctorReport())
    expect(await second).toEqual({ status: "ok" })

    fake.doctorRequests[0].resolve(doctorReport({ ok: false, checks: [] }))
    expect(await first).toBeUndefined()
    expect(harness.doctorOutcomes).toEqual([{ status: "ok" }])
  })
})
