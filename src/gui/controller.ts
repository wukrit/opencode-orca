import type { Orca } from "../rpc.ts"
import type { MissionTimeline, MissionsOutput } from "./contract.ts"

/** Event bursts from a dispatch or a verification collapse into one refetch. */
export const REFRESH_COALESCE_MS = 50

type OrcaId = (typeof Orca)["id"]
type OrcaMethods = (typeof Orca)["methods"]
type OrcaEvents = (typeof Orca)["events"]

/** The events the panel follows, extracted from the real RPC definition. */
type MissionEventName = Extract<"missionChanged" | "changed", keyof OrcaEvents & string>

/**
 * The subset of the Orca RPC definition the panel calls. The mapped keys mean a
 * renamed or removed method/event fails to compile here; only the runtime
 * schema bodies are elided so the GUI bundle does not import the server's RPC
 * module (and with it diagnostics, doctor and verification code).
 */
interface GuiRpcDefinition {
  readonly id: OrcaId
  readonly methods: {
    readonly [Name in keyof Pick<OrcaMethods, "missions">]: unknown
  }
  readonly events: {
    readonly [Name in keyof Pick<OrcaEvents, "missionChanged" | "changed">]: unknown
  }
}

const ORCA_GUI_DEFINITION: GuiRpcDefinition = {
  id: "orca",
  methods: { missions: {} },
  events: { changed: {}, missionChanged: {} },
}

/** The mission RPC surface the panel needs; structural so tests can fake it. */
export interface MissionsRpc {
  missions(input: { mainSessionID: string }): Promise<MissionsOutput>
  events: {
    on(event: MissionEventName, handler: (event: { data?: unknown }) => void): () => void
  }
}

/** The part of the host's RPC client the run panel needs. */
export interface RunClient {
  rpc(definition: GuiRpcDefinition): MissionsRpc
}

/** The session data needed to read and follow its missions. */
export interface RunSession {
  id: string
  client: RunClient
}

export interface RunPanelState {
  missions: MissionTimeline[]
  missionsTruncated: boolean
  partial: boolean
  error: string
  loading: boolean
}

/** A timer handle from the host or from a test's deterministic clock. */
export type TimerHandle = ReturnType<typeof setTimeout> | number

export interface RunControllerOptions {
  /**
   * Read the session now. A restarted or re-authenticated daemon hands out a
   * new client under the same session, so the controller must not capture one
   * at mount.
   */
  getSession(): RunSession
  onChange?(state: RunPanelState): void
  coalesceMs?: number
  setTimer?(run: () => void, ms: number): TimerHandle
  clearTimer?(handle: TimerHandle): void
}

export interface RunController {
  /**
   * Follow the session's current client and fetch its missions. A restarted
   * daemon re-subscribes; a re-run for an unchanged target is a no-op so
   * reactive inputs cannot refetch in a loop.
   */
  sync(): void
  /** Fetch now. While a fetch is running, this becomes its single trailing fetch. */
  refresh(): Promise<void>
  /**
   * Debounce a change event. A burst costs one refetch; a burst during a fetch
   * costs one trailing refetch, no matter how many events the same target
   * reported.
   */
  scheduleRefresh(): void
  dispose(): void
  state(): RunPanelState
}

function emptyState(): RunPanelState {
  return {
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: false,
  }
}

/**
 * The run panel's data controller: fetches the session's missions, follows
 * mission change events (and the older `changed` event as a harmless extra
 * trigger), and drops responses that a newer request overtook. It owns no
 * presentation and no Solid state.
 */
export function createRunController(options: RunControllerOptions): RunController {
  const coalesceMs = options.coalesceMs ?? REFRESH_COALESCE_MS
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let state: RunPanelState = emptyState()
  // Every target change bumps the generation; every fetch takes a sequence. A
  // response only publishes while both still match, so a restarted daemon
  // cannot leak stale data.
  let generation = 0
  let requestSeq = 0
  // At most one mission request per target generation runs at a time. Events
  // that arrive while it runs ask for exactly one follow-up. A target change
  // abandons the old request logically and starts the new one immediately,
  // even when the old daemon never answers.
  let inFlight: { generation: number; promise: Promise<void> } | undefined
  let trailing = false
  let timer: TimerHandle | undefined
  let subscription:
    | {
        sessionID: string
        client: RunClient
        unsubscribe: Array<() => void>
      }
    | undefined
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
        const next = await session.client
          .rpc(ORCA_GUI_DEFINITION)
          .missions({ mainSessionID: session.id })
        if (disposed || requestGeneration !== generation || seq !== requestSeq) return
        publish({
          missions: Array.isArray(next?.missions) ? next.missions : [],
          missionsTruncated: next?.missionsTruncated === true,
          partial: next?.partial === true,
          error: "",
          loading: false,
        })
      } catch (cause) {
        if (disposed || requestGeneration !== generation || seq !== requestSeq) return
        publish({ error: cause instanceof Error ? cause.message : String(cause), loading: false })
      }
    })().finally(() => {
      // A target change replaced this fetch. Its response was already dropped,
      // and it must not clear the newer generation's in-flight marker.
      if (disposed || inFlight?.generation !== requestGeneration) return
      inFlight = undefined
      // Whatever arrived while this fetch ran collapses into one trailing fetch.
      if (trailing) {
        trailing = false
        startFetch()
        return
      }
      settleIdle()
    })

    inFlight = { generation: requestGeneration, promise }
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    // An immediate refresh supersedes a debounced event refresh that has not fired yet.
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    // Single-flight within one target: a request made while its fetch runs
    // becomes the one trailing fetch. A request for a newer target starts now.
    if (inFlight?.generation === generation) {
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
    // The effect can re-run for inputs that do not change the server or
    // session. Only a real target change re-subscribes and refetches; an
    // unchanged target is already being followed.
    if (
      subscription !== undefined &&
      subscription.client === session.client &&
      subscription.sessionID === session.id
    ) {
      return
    }

    for (const unsubscribe of subscription?.unsubscribe ?? []) unsubscribe()

    const rpc = session.client.rpc(ORCA_GUI_DEFINITION)
    const unsubscribeMission = rpc.events.on("missionChanged", (event) => {
      const data = event.data as { mainSessionID?: string } | undefined
      if (data?.mainSessionID === session.id) scheduleRefresh()
    })
    // `changed` is the older run-level event. It only refreshes the same
    // mounted session, so it can help but never cross-talk.
    const unsubscribeChanged = rpc.events.on("changed", (event) => {
      const data = event.data as { rootSessionID?: string } | undefined
      if (data?.rootSessionID === undefined || data.rootSessionID === session.id) scheduleRefresh()
    })
    subscription = {
      sessionID: session.id,
      client: session.client,
      unsubscribe: [unsubscribeMission, unsubscribeChanged],
    }

    // Whatever was in flight belongs to the old target: its response is stale,
    // and a pending event refresh for it is no longer useful. Clear published
    // state now so session A's missions can never render under session B while
    // the new fetch is pending, on success or on error.
    generation++
    requestSeq++
    trailing = false
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    publish({
      missions: [],
      missionsTruncated: false,
      partial: false,
      error: "",
      loading: true,
    })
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
    for (const unsubscribe of subscription?.unsubscribe ?? []) unsubscribe()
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
