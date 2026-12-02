import { Orca } from "../rpc.ts"
import type { DiagnosticsExport, DiagnosticsExportFilter } from "../orca/diagnostics.ts"
import type { DoctorReport } from "../orca/doctor.ts"
import type { RunView } from "../orca/types.ts"

/** Event bursts from a dispatch or a verification collapse into one refetch. */
export const REFRESH_COALESCE_MS = 50

/**
 * The export a copy takes is deliberately small: the panel explains setup, it is not a log viewer.
 * Oldest-first keeps the beginning of the session in the copied window.
 */
export const DIAGNOSTICS_COPY_LIMIT = 200

/**
 * The part of the host's RPC client the run panel needs. Kept structural so a fake client can stand in
 * for the real one in tests.
 */
export interface RunClient {
  rpc(definition: typeof Orca): {
    state(input: { rootSessionID: string }): Promise<{ runs?: RunView[] }>
    doctor(input: Record<string, never>): Promise<DoctorReport>
    diagnosticsExport(input: DiagnosticsExportFilter): Promise<DiagnosticsExport>
    events: {
      on(event: "changed", handler: (event: { data?: unknown }) => void): () => void
    }
  }
}

/** The session data needed to read and follow its runs. */
export interface RunSession {
  id: string
  client: RunClient
}

export interface RunPanelState {
  runs: RunView[]
  error: string
  loading: boolean
}

/** A timer handle from the host or from a test's deterministic clock. */
export type TimerHandle = ReturnType<typeof setTimeout> | number

export interface RunControllerOptions {
  /**
   * Read the session now. A restarted or re-authenticated daemon hands out a new client under the
   * same session, so the controller must not capture one at mount.
   */
  getSession(): RunSession
  onChange?(state: RunPanelState): void
  coalesceMs?: number
  setTimer?(run: () => void, ms: number): TimerHandle
  clearTimer?(handle: TimerHandle): void
}

export interface RunController {
  /**
   * Follow the session's current client and fetch its state. A restarted daemon re-subscribes;
   * a re-run for an unchanged target is a no-op so reactive inputs cannot refetch in a loop.
   */
  sync(): void
  /** Fetch now. While a fetch is running, this becomes its single trailing fetch. */
  refresh(): Promise<void>
  /**
   * Debounce a change event. A burst costs one refetch; a burst during a fetch costs one
   * trailing refetch, no matter how many events the same target reported.
   */
  scheduleRefresh(): void
  dispose(): void
  state(): RunPanelState
}

/**
 * The run panel's data controller: fetches the session's runs, follows its change events, and drops
 * responses that a newer request overtook. It owns no presentation and no Solid state.
 */
export function createRunController(options: RunControllerOptions): RunController {
  const coalesceMs = options.coalesceMs ?? REFRESH_COALESCE_MS
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let state: RunPanelState = { runs: [], error: "", loading: false }
  // Every target change bumps the generation; every fetch takes a sequence. A response only
  // publishes while both still match, so a restarted daemon cannot leak stale data.
  let generation = 0
  let requestSeq = 0
  // At most one state request runs at a time. Events that arrive while it runs ask for exactly
  // one follow-up, no matter how many events or which target they name.
  let inFlight: Promise<void> | undefined
  let trailing = false
  let timer: TimerHandle | undefined
  let subscription: { sessionID: string; client: RunClient; unsubscribe: () => void } | undefined
  let disposed = false
  // Callers awaiting refresh() resolve once the fetch and its single trailing fetch settle.
  let idle: { promise: Promise<void>; resolve: () => void } | undefined

  function publish(next: Partial<RunPanelState>) {
    state = { ...state, ...next }
    options.onChange?.(state)
  }

  function settleIdle() {
    if (inFlight !== undefined || trailing) return
    const waiter = idle
    idle = undefined
    waiter?.resolve()
  }

  function waitForIdle(): Promise<void> {
    if (inFlight === undefined && !trailing) return Promise.resolve()
    if (idle === undefined) {
      let resolve!: () => void
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      idle = { promise, resolve }
    }
    return idle.promise
  }

  function startFetch(): void {
    if (disposed) return
    // Read the session's daemon each time: the desktop can be talking to a remote server.
    const session = options.getSession()
    const requestGeneration = generation
    const seq = ++requestSeq
    publish({ loading: true })

    const promise: Promise<void> = (async () => {
      try {
        // The RPC's JSON Schema output reaches the client as `unknown`; narrow at this boundary.
        const next = await session.client.rpc(Orca).state({ rootSessionID: session.id })
        if (disposed || requestGeneration !== generation || seq !== requestSeq) return
        publish({ runs: next?.runs ?? [], error: "", loading: false })
      } catch (cause) {
        if (disposed || requestGeneration !== generation || seq !== requestSeq) return
        publish({ error: cause instanceof Error ? cause.message : String(cause), loading: false })
      }
    })().finally(() => {
      inFlight = undefined
      if (disposed) {
        trailing = false
        settleIdle()
        return
      }
      // Whatever arrived while this fetch ran collapses into one trailing fetch.
      if (trailing) {
        trailing = false
        startFetch()
        return
      }
      settleIdle()
    })

    inFlight = promise
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    // An immediate refresh supersedes a debounced event refresh that has not fired yet.
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    // Single-flight: a request made while one is running becomes the one trailing fetch.
    if (inFlight !== undefined) {
      trailing = true
      return waitForIdle()
    }
    startFetch()
    return waitForIdle()
  }

  function scheduleRefresh() {
    // One trailing refetch already covers this burst.
    if (disposed || trailing || timer !== undefined) return
    timer = setTimer(() => {
      timer = undefined
      void refresh()
    }, coalesceMs)
  }

  function sync() {
    if (disposed) return
    const session = options.getSession()
    // The effect can re-run for inputs that do not change the server or session. Only a real
    // target change re-subscribes and refetches; an unchanged target is already being followed.
    if (
      subscription !== undefined &&
      subscription.client === session.client &&
      subscription.sessionID === session.id
    ) {
      return
    }

    subscription?.unsubscribe()
    const unsubscribe = session.client.rpc(Orca).events.on("changed", (event) => {
      const data = event.data as { rootSessionID?: string } | undefined
      if (data?.rootSessionID === session.id) scheduleRefresh()
    })
    subscription = { sessionID: session.id, client: session.client, unsubscribe }

    // Whatever was in flight belongs to the old target: its response is stale, and a pending
    // event refresh for it is no longer useful.
    generation++
    requestSeq++
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    void refresh()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    // Drop any in-flight response, its trailing refresh, and the pending coalesced refetch.
    requestSeq++
    generation++
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    trailing = false
    subscription?.unsubscribe()
    subscription = undefined
    // A caller awaiting refresh() must not hang after unmount; late responses still drop.
    const waiter = idle
    idle = undefined
    waiter?.resolve()
  }

  return {
    sync,
    refresh,
    scheduleRefresh,
    dispose,
    state: () => state,
  }
}

/** A failed doctor check: only the closed name and code leave the report. */
export interface DoctorActionFailure {
  name: string
  code?: string
}

/**
 * What `Run doctor` concluded. Nothing here is an error message: the panel renders its own
 * localized text, so no host or path detail can leak through.
 */
export type DoctorActionOutcome =
  | { status: "ok" }
  | { status: "unhealthy"; failed: DoctorActionFailure[] }
  | { status: "error" }

/**
 * What `Copy diagnostics` concluded. `stage` separates a failed export from a failed clipboard
 * write without carrying either raw error.
 */
export type DiagnosticsActionOutcome =
  | { status: "copied" }
  | { status: "disabled" }
  | { status: "error"; stage: "rpc" | "clipboard" }

export interface DiagnosticActionOptions {
  getSession(): RunSession
  /** The host clipboard. Wired to `ctx.system.copy` in the panel. */
  copy(text: string): Promise<void>
  onDoctor?(outcome: DoctorActionOutcome): void
  onDiagnostics?(outcome: DiagnosticsActionOutcome): void
}

export interface DiagnosticActions {
  /** Run the bounded health probe and report only its overall health and failed names/codes. */
  runDoctor(): Promise<DoctorActionOutcome | undefined>
  /** Export a bounded, oldest-first window and copy its JSON without echoing it. */
  copyDiagnostics(): Promise<DiagnosticsActionOutcome | undefined>
  /** Drop in-flight results, so a closed panel never shows a toast or copies. */
  dispose(): void
}

function failedChecks(report: DoctorReport | undefined): DoctorActionFailure[] {
  const failed: DoctorActionFailure[] = []
  for (const check of report?.checks ?? []) {
    if (!check || check.ok !== false || typeof check.name !== "string") continue
    failed.push(typeof check.code === "string" ? { name: check.name, code: check.code } : { name: check.name })
  }
  return failed
}

/**
 * The run panel's explicit actions. They share the controller's rule that a restarted daemon is
 * read from the session at call time, and that a disposed or overtaken call has no effect.
 */
export function createDiagnosticActions(options: DiagnosticActionOptions): DiagnosticActions {
  let doctorSeq = 0
  let diagnosticsSeq = 0
  let disposed = false

  async function runDoctor(): Promise<DoctorActionOutcome | undefined> {
    if (disposed) return undefined
    const seq = ++doctorSeq
    try {
      const session = options.getSession()
      const report = await session.client.rpc(Orca).doctor({})
      if (disposed || seq !== doctorSeq) return undefined
      const failed = failedChecks(report)
      const outcome: DoctorActionOutcome =
        report?.ok === true && failed.length === 0 ? { status: "ok" } : { status: "unhealthy", failed }
      options.onDoctor?.(outcome)
      return outcome
    } catch {
      if (disposed || seq !== doctorSeq) return undefined
      const outcome: DoctorActionOutcome = { status: "error" }
      options.onDoctor?.(outcome)
      return outcome
    }
  }

  async function copyDiagnostics(): Promise<DiagnosticsActionOutcome | undefined> {
    if (disposed) return undefined
    const seq = ++diagnosticsSeq

    let report: DiagnosticsExport
    try {
      const session = options.getSession()
      report = await session.client.rpc(Orca).diagnosticsExport({
        limit: DIAGNOSTICS_COPY_LIMIT,
        order: "oldest",
      })
    } catch {
      if (disposed || seq !== diagnosticsSeq) return undefined
      const outcome: DiagnosticsActionOutcome = { status: "error", stage: "rpc" }
      options.onDiagnostics?.(outcome)
      return outcome
    }

    if (disposed || seq !== diagnosticsSeq) return undefined
    if (report?.enabled !== true) {
      const outcome: DiagnosticsActionOutcome = { status: "disabled" }
      options.onDiagnostics?.(outcome)
      return outcome
    }

    try {
      await options.copy(JSON.stringify(report))
    } catch {
      if (disposed || seq !== diagnosticsSeq) return undefined
      const outcome: DiagnosticsActionOutcome = { status: "error", stage: "clipboard" }
      options.onDiagnostics?.(outcome)
      return outcome
    }

    if (disposed || seq !== diagnosticsSeq) return undefined
    const outcome: DiagnosticsActionOutcome = { status: "copied" }
    options.onDiagnostics?.(outcome)
    return outcome
  }

  function dispose() {
    if (disposed) return
    disposed = true
    doctorSeq++
    diagnosticsSeq++
  }

  return { runDoctor, copyDiagnostics, dispose }
}
