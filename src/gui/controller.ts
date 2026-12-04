import type { Orca } from "../rpc.ts"
import type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
} from "./contract.ts"

/**
 * Event-driven refreshes are throttled: the first event after a quiet spell
 * fires within a few milliseconds, then at most one trailing refresh per
 * window. State changes stay prompt without letting a streaming run hammer the
 * daemon.
 */
export const REFRESH_THROTTLE_MS = 750
/** A tiny leading coalesce so events arriving in the same tick cost one round trip. */
export const REFRESH_LEADING_MS = 25
/** Bound on cached mission details; selection moves are served from this cache. */
export const DETAIL_CACHE_SIZE = 20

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
    readonly [Name in keyof Pick<OrcaMethods, "missionList" | "missionDetail">]: unknown
  }
  readonly events: {
    readonly [Name in keyof Pick<OrcaEvents, "missionChanged" | "changed">]: unknown
  }
}

const ORCA_GUI_DEFINITION: GuiRpcDefinition = {
  id: "orca",
  methods: { missionList: {}, missionDetail: {} },
  events: { changed: {}, missionChanged: {} },
}

/** The mission RPC surface the panel needs; structural so tests can fake it. */
export interface MissionsRpc {
  missionList(input: { mainSessionID: string }): Promise<MissionListOutput>
  missionDetail(input: { mainSessionID: string; missionID: string }): Promise<MissionDetailOutput>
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
  missions: MissionSummary[]
  missionsTruncated: boolean
  partial: boolean
  error: string
  loading: boolean
  selectedMissionID?: string
  /** The selected mission's full timeline, when loaded. */
  detail?: MissionTimeline
  detailLoading: boolean
  detailPartial: boolean
  detailError: string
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
  throttleMs?: number
  leadingMs?: number
  cacheSize?: number
  /** Wall clock for throttling; tests pass their fake timer's clock. */
  now?(): number
  setTimer?(run: () => void, ms: number): TimerHandle
  clearTimer?(handle: TimerHandle): void
}

/** Which RPC a scheduled refresh should run. */
export type RefreshKind = "list" | "detail" | "all"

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
   * Schedule an throttled refresh. A burst costs one leading refresh and at
   * most one trailing refresh per window. Hidden panels remember the request
   * and spend it when shown.
   */
  scheduleRefresh(kind?: RefreshKind): void
  /** Choose the mission whose detail is fetched and cached. */
  select(missionID: string | undefined): void
  /** Tell the controller whether the panel is on screen. */
  setVisible(visible: boolean): void
  isVisible(): boolean
  dispose(): void
  state(): RunPanelState
}

interface CacheEntry {
  revision: string | undefined
  detail: MissionTimeline
  partial: boolean
}

interface ListFlight {
  generation: number
  seq: number
  promise: Promise<void>
}

interface DetailFlight {
  generation: number
  seq: number
  missionID: string
  promise: Promise<void>
}

function emptyState(): RunPanelState {
  return {
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: false,
    detailLoading: false,
    detailPartial: false,
    detailError: "",
  }
}

function isActive(summary: Pick<MissionSummary, "state">): boolean {
  return (
    summary.state === "running" ||
    summary.state === "needs-decision" ||
    summary.state === "stalled"
  )
}

function defaultSelection(missions: readonly MissionSummary[]): string | undefined {
  return (missions.find(isActive) ?? missions[0])?.id
}

/**
 * The run panel's data controller.
 *
 * It reads the cheap summary list for every mission and the full detail only
 * for the selected mission. Details are cached by mission id and opaque
 * revision; a finished mission whose summary revision matches is served from
 * cache without a detail call. Event bursts are throttled, hidden panels do no
 * fetching, and every response is generation/sequence checked so a restarted
 * daemon or a session switch cannot leak stale data.
 */
export function createRunController(options: RunControllerOptions): RunController {
  const throttleMs = options.throttleMs ?? REFRESH_THROTTLE_MS
  const leadingMs = options.leadingMs ?? REFRESH_LEADING_MS
  const cacheSize = Math.max(1, options.cacheSize ?? DETAIL_CACHE_SIZE)
  const clock = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let state: RunPanelState = emptyState()
  // Every target change bumps the generation; every fetch takes a sequence. A
  // response only publishes while both still match, so a restarted daemon
  // cannot leak stale data.
  let generation = 0
  let listSeq = 0
  let detailSeq = 0
  let selectedID: string | undefined
  let listFlight: ListFlight | undefined
  let detailFlight: DetailFlight | undefined
  let listTrailing = false
  let detailTrailing = false
  let timer: TimerHandle | undefined
  let pending: Set<"list" | "detail"> = new Set()
  let owed: Set<"list" | "detail"> = new Set()
  let lastRefreshAt = Number.NEGATIVE_INFINITY
  let visible = true
  let disposed = false
  let subscription:
    | {
        sessionID: string
        client: RunClient
        unsubscribe: Array<() => void>
      }
    | undefined
  // Callers awaiting refresh() resolve once both streams and their trailing fetches settle.
  let idle: { promise: Promise<void>; resolve: () => void } | undefined

  // Least-recently-used first. Map preserves insertion order.
  const cache = new Map<string, CacheEntry>()
  // Coordinator session ids learned from successfully read details. Kept even
  // when a cache entry is invalidated or the current detail is loading/failed,
  // so `changed` can still be attributed to the selected mission.
  const coordinatorByMission = new Map<string, string>()

  function publish(next: Partial<RunPanelState>) {
    state = { ...state, ...next }
    options.onChange?.(state)
  }

  function cacheGet(missionID: string): CacheEntry | undefined {
    const entry = cache.get(missionID)
    if (entry !== undefined) {
      cache.delete(missionID)
      cache.set(missionID, entry)
    }
    return entry
  }

  function cacheSet(missionID: string, entry: CacheEntry) {
    cache.delete(missionID)
    cache.set(missionID, entry)
    while (cache.size > cacheSize) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  /** Drop one mission's detail (any state) so the next selection refetches it. */
  function invalidateMissionCache(missionID: string) {
    cache.delete(missionID)
  }

  /**
   * A run-level event names the coordinator session, which is the only link
   * from `changed` to a mission. Invalidate every cached detail it owns,
   * selected or not, so a later selection cannot serve a stale body.
   */
  function invalidateCoordinatorCache(coordinatorSessionID: string) {
    for (const [missionID, entry] of [...cache]) {
      if (entry.detail.coordinatorSessionID === coordinatorSessionID) {
        cache.delete(missionID)
      }
    }
  }

  function summaryFor(missionID: string | undefined): MissionSummary | undefined {
    if (missionID === undefined) return undefined
    return state.missions.find((mission) => mission.id === missionID)
  }

  /**
   * A cached detail is reusable when the summary still reports the same opaque
   * revision. A finished mission always is; a running mission's revision only
   * stays equal while its detail really is unchanged.
   */
  function cachedDetail(summary: MissionSummary): CacheEntry | undefined {
    const entry = cacheGet(summary.id)
    if (!entry) return undefined
    if (entry.revision === undefined || summary.revision === undefined) return undefined
    if (entry.revision !== summary.revision) return undefined
    return entry
  }

  function settleIdle() {
    if (listFlight !== undefined || detailFlight !== undefined || listTrailing || detailTrailing) return
    const waiter = idle
    idle = undefined
    waiter?.resolve()
  }

  function waitForIdle(): Promise<void> {
    if (listFlight === undefined && detailFlight === undefined && !listTrailing && !detailTrailing) {
      return Promise.resolve()
    }
    if (idle === undefined) {
      let resolve!: () => void
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      idle = { promise, resolve }
    }
    return idle.promise
  }

  function startListFetch(): void {
    if (disposed) return
    if (!visible) {
      owed.add("list")
      settleIdle()
      return
    }
    const session = options.getSession()
    const requestGeneration = generation
    const seq = ++listSeq
    publish({ loading: true })

    const promise: Promise<void> = (async () => {
      try {
        // The RPC's JSON Schema output reaches the client as `unknown`; narrow at this boundary.
        const next = await session.client
          .rpc(ORCA_GUI_DEFINITION)
          .missionList({ mainSessionID: session.id })
        if (disposed || requestGeneration !== generation || seq !== listSeq) return
        publish({
          missions: Array.isArray(next?.missions) ? next.missions : [],
          missionsTruncated: next?.missionsTruncated === true,
          partial: next?.partial === true,
          error: "",
          loading: false,
        })
        ensureSelection()
      } catch (cause) {
        if (disposed || requestGeneration !== generation || seq !== listSeq) return
        publish({ error: cause instanceof Error ? cause.message : String(cause), loading: false })
      }
    })().finally(() => {
      // A target change replaced this fetch. Its response was already dropped,
      // and it must not clear the newer generation's in-flight marker.
      if (disposed || listFlight?.generation !== requestGeneration || listFlight.seq !== seq) return
      listFlight = undefined
      if (listTrailing) {
        listTrailing = false
        if (!visible) {
          owed.add("list")
          settleIdle()
        } else {
          startListFetch()
        }
        return
      }
      settleIdle()
    })

    listFlight = { generation: requestGeneration, seq, promise }
  }

  function startDetailFetch(missionID: string): void {
    if (disposed) return
    if (!visible) {
      owed.add("detail")
      settleIdle()
      return
    }
    const summary = summaryFor(missionID)
    if (!summary) return
    const session = options.getSession()
    const requestGeneration = generation
    const seq = ++detailSeq
    const requestedRevision = summary.revision
    if (selectedID === missionID) publish({ detailLoading: true, detailError: "" })

    const promise: Promise<void> = (async () => {
      try {
        const next = await session.client
          .rpc(ORCA_GUI_DEFINITION)
          .missionDetail({ mainSessionID: session.id, missionID })
        if (disposed || requestGeneration !== generation || seq !== detailSeq) return
        if (selectedID !== missionID) return
        const detail = next?.mission
        // Output-level partial, a partial mission body, or truncated runs mean
        // the detail is incomplete: never serve it as a finished-cache hit.
        const partial =
          next?.partial === true || detail?.partial === true || detail?.runsTruncated === true
        if (!detail) {
          cache.delete(missionID)
          publish({
            detail: undefined,
            detailLoading: false,
            detailPartial: partial,
            detailError: "",
          })
          return
        }
        coordinatorByMission.set(missionID, detail.coordinatorSessionID)
        const entry: CacheEntry = {
          revision: detail.revision ?? requestedRevision,
          detail,
          partial,
        }
        if (partial) cache.delete(missionID)
        else cacheSet(missionID, entry)
        publish({
          detail,
          detailLoading: false,
          detailPartial: partial,
          detailError: "",
        })
      } catch (cause) {
        if (disposed || requestGeneration !== generation || seq !== detailSeq) return
        if (selectedID !== missionID) return
        publish({
          detailLoading: false,
          detailError: cause instanceof Error ? cause.message : String(cause),
        })
      }
    })().finally(() => {
      if (disposed || seq !== detailSeq) return
      detailFlight = undefined
      if (detailTrailing) {
        detailTrailing = false
        const trailingID = selectedID
        if (!visible) {
          owed.add("detail")
          settleIdle()
        } else if (trailingID !== undefined) {
          startDetailFetch(trailingID)
          if (detailFlight === undefined) settleIdle()
        } else {
          settleIdle()
        }
        return
      }
      settleIdle()
    })

    detailFlight = { generation: requestGeneration, seq, missionID, promise }
  }

  /** Fetch the selected mission's detail unless a valid cached copy is already shown. */
  function fetchSelectedDetail(force = false): Promise<void> {
    const missionID = selectedID
    if (missionID === undefined) return Promise.resolve()
    const summary = summaryFor(missionID)
    if (!summary) return Promise.resolve()
    if (!visible) {
      owed.add("detail")
      return Promise.resolve()
    }

    if (!force) {
      // Selection switches and list refreshes may reuse a finished mission's
      // cached detail. An event-driven refresh passes force=true and always
      // refetches: revision only covers the mission record, not run usage.
      const cached = cachedDetail(summary)
      if (cached) {
        if (state.detail !== cached.detail) {
          publish({
            detail: cached.detail,
            detailLoading: false,
            detailPartial: cached.partial,
            detailError: "",
          })
        }
        return Promise.resolve()
      }
    }

    if (detailFlight?.generation === generation) {
      if (detailFlight.missionID === missionID) {
        detailTrailing = true
        return waitForIdle()
      }
      // Selection moved while another mission's detail was in flight. The old
      // response is stale; start the new one now rather than waiting for it.
      detailSeq++
      detailFlight = undefined
      detailTrailing = false
    }
    startDetailFetch(missionID)
    return waitForIdle()
  }

  function ensureSelection() {
    const current = summaryFor(selectedID)
    if (selectedID !== undefined && current === undefined) {
      selectedID = undefined
      publish({ selectedMissionID: undefined, detail: undefined, detailLoading: false })
    }
    if (selectedID === undefined) {
      const next = defaultSelection(state.missions)
      if (next !== undefined) {
        select(next)
        return
      }
    }
    if (selectedID !== undefined) {
      const summary = summaryFor(selectedID)!
      const cached = cachedDetail(summary)
      if (cached) {
        if (state.detail !== cached.detail) {
          publish({
            detail: cached.detail,
            detailLoading: false,
            detailPartial: cached.partial,
            detailError: "",
          })
        }
        return
      }
      const detail = state.detail
      const sameRevision =
        detail !== undefined &&
        detail.id === summary.id &&
        detail.revision !== undefined &&
        detail.revision === summary.revision
      if (sameRevision) return
      if (detailFlight?.generation === generation && detailFlight.missionID === summary.id) return
      // The selected mission changed since its detail was read. Fetch it now,
      // but let the throttle still own event-driven bursts.
      void fetchSelectedDetail()
    }
  }

  function select(missionID: string | undefined) {
    if (disposed) return
    if (missionID !== undefined && summaryFor(missionID) === undefined) return
    if (missionID === selectedID) {
      if (missionID !== undefined && state.detail === undefined) void fetchSelectedDetail()
      return
    }
    selectedID = missionID
    if (missionID === undefined) {
      publish({
        selectedMissionID: undefined,
        detail: undefined,
        detailLoading: false,
        detailPartial: false,
        detailError: "",
      })
      return
    }
    const summary = summaryFor(missionID)!
    const cached = cachedDetail(summary)
    if (cached) {
      publish({
        selectedMissionID: missionID,
        detail: cached.detail,
        detailLoading: false,
        detailPartial: cached.partial,
        detailError: "",
      })
      return
    }
    publish({
      selectedMissionID: missionID,
      detail: undefined,
      detailLoading: true,
      detailPartial: false,
      detailError: "",
    })
    void fetchSelectedDetail()
  }

  function runScheduled(kinds: Set<"list" | "detail">): Promise<void> {
    const tasks: Array<Promise<void>> = []
    if (kinds.has("list")) {
      if (listFlight?.generation === generation) {
        listTrailing = true
        tasks.push(waitForIdle())
      } else {
        startListFetch()
        tasks.push(waitForIdle())
      }
    }
    if (kinds.has("detail")) {
      tasks.push(fetchSelectedDetail(true))
    }
    return Promise.all(tasks).then(() => undefined)
  }

  function armTimer() {
    if (disposed || timer !== undefined || pending.size === 0) return
    if (!visible) {
      for (const kind of pending) owed.add(kind)
      pending = new Set()
      // A queued trailing fetch must not start while hidden; spend it on show.
      if (listTrailing) {
        listTrailing = false
        owed.add("list")
      }
      if (detailTrailing) {
        detailTrailing = false
        owed.add("detail")
      }
      return
    }
    const elapsed = clock() - lastRefreshAt
    const delay = elapsed >= throttleMs ? leadingMs : throttleMs - elapsed
    timer = setTimer(() => {
      timer = undefined
      if (disposed) return
      if (!visible) {
        for (const kind of pending) owed.add(kind)
        pending = new Set()
        return
      }
      const kinds = pending
      pending = new Set()
      lastRefreshAt = clock()
      void runScheduled(kinds)
    }, Math.max(0, delay))
  }

  function scheduleRefresh(kind: RefreshKind = "all") {
    if (disposed) return
    if (kind === "all") {
      pending.add("list")
      pending.add("detail")
    } else {
      pending.add(kind)
    }
    armTimer()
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
      const data = event.data as { mainSessionID?: string; missionID?: string } | undefined
      if (data?.mainSessionID !== session.id) return
      // Invalidate even while hidden or when another mission is selected: a
      // later selection must refetch, and the show refresh sees the new state.
      if (data.missionID !== undefined) invalidateMissionCache(data.missionID)
      scheduleRefresh("list")
      if (data.missionID === undefined || data.missionID === selectedID) {
        scheduleRefresh("detail")
      }
    })
    // `changed` is the run-level event. Its root is a mission run's coordinator
    // session, so it only means this panel when it matches the selected
    // mission's coordinator (or when the root is this main session itself).
    const unsubscribeChanged = rpc.events.on("changed", (event) => {
      const data =
        event.data as { rootSessionID?: string; runID?: string; revision?: number } | undefined
      const root = data?.rootSessionID
      if (root !== undefined && root !== session.id) {
        // The record revision does not change for run-ledger updates, so drop
        // any cached detail the event touches, even when it is not selected.
        invalidateCoordinatorCache(root)
      }
      scheduleRefresh("list")
      if (root === undefined) {
        scheduleRefresh("detail")
        return
      }
      if (root === session.id) return
      const detail = state.detail
      const known =
        detail !== undefined && detail.id === selectedID
          ? detail.coordinatorSessionID
          : selectedID !== undefined
            ? coordinatorByMission.get(selectedID)
            : undefined
      // Unknown means the selected detail has not loaded yet (or failed); a
      // refetch is the only safe way to learn whether this event was its run.
      if (selectedID !== undefined && (known === undefined || known === root)) {
        scheduleRefresh("detail")
      }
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
    listSeq++
    detailSeq++
    listTrailing = false
    detailTrailing = false
    // The old flights are logically abandoned; clear the markers so a hidden
    // target change cannot leave waiters hanging on a response that will drop.
    listFlight = undefined
    detailFlight = undefined
    selectedID = undefined
    cache.clear()
    coordinatorByMission.clear()
    pending = new Set()
    owed = new Set()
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
      selectedMissionID: undefined,
      detail: undefined,
      detailLoading: false,
      detailPartial: false,
      detailError: "",
    })
    // Resolve callers that were waiting on the old target before starting anew.
    settleIdle()
    if (visible) {
      startListFetch()
    } else {
      owed.add("list")
    }
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    // An immediate refresh supersedes a throttled event refresh that has not fired yet.
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
    pending = new Set()
    if (!visible) {
      owed.add("list")
      if (selectedID !== undefined) owed.add("detail")
      return Promise.resolve()
    }
    lastRefreshAt = clock()
    const tasks: Array<Promise<void>> = []
    if (listFlight?.generation === generation) {
      listTrailing = true
      tasks.push(waitForIdle())
    } else {
      startListFetch()
      tasks.push(waitForIdle())
    }
    tasks.push(fetchSelectedDetail(true))
    return Promise.all(tasks).then(() => undefined)
  }

  function setVisible(next: boolean) {
    if (disposed) return
    if (next === visible) return
    visible = next
    if (!visible) {
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
      for (const kind of pending) owed.add(kind)
      pending = new Set()
      // A queued trailing fetch must not start while hidden; spend it on show.
      if (listTrailing) {
        listTrailing = false
        owed.add("list")
      }
      if (detailTrailing) {
        detailTrailing = false
        owed.add("detail")
      }
      return
    }
    if (owed.size === 0) return
    const kinds = owed
    owed = new Set()
    pending = new Set(kinds)
    lastRefreshAt = Number.NEGATIVE_INFINITY
    armTimer()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    // Drop any in-flight response, its trailing refresh, and the pending throttled refetch.
    seqBump()
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    listTrailing = false
    detailTrailing = false
    pending = new Set()
    owed = new Set()
    for (const unsubscribe of subscription?.unsubscribe ?? []) unsubscribe()
    subscription = undefined
    // A caller awaiting refresh() must not hang after unmount; late responses still drop.
    const waiter = idle
    idle = undefined
    waiter?.resolve()
  }

  function seqBump() {
    generation++
    listSeq++
    detailSeq++
  }

  return {
    sync,
    refresh,
    scheduleRefresh,
    select,
    setVisible,
    isVisible: () => visible,
    dispose,
    state: () => state,
  }
}
