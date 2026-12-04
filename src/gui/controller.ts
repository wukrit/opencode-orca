import type { Orca } from "../rpc.ts"
import type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
  TimelineTotal,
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
/** Bound on concurrent detail reads when several All-view missions are expanded. */
export const MAX_DETAIL_REQUESTS = 2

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

/** "all" is the default panel view; "mission" is the unchanged single-mission view. */
export type RunPanelView = "all" | "mission"

/** Summary facts already known from a cached detail, with no extra read. */
export interface MissionFactView {
  workerCount?: number
  reviewed?: boolean
  total?: TimelineTotal
}

/** One expanded mission's detail, used by the All view. */
export interface MissionDetailView {
  detail?: MissionTimeline
  loading: boolean
  partial: boolean
  error: string
}

export interface RunPanelState {
  missions: MissionSummary[]
  missionsTruncated: boolean
  partial: boolean
  error: string
  loading: boolean
  view: RunPanelView
  selectedMissionID?: string
  /** The selected mission's full timeline, when loaded (mission view). */
  detail?: MissionTimeline
  detailLoading: boolean
  detailPartial: boolean
  detailError: string
  /** Details for the missions the All view draws expanded. */
  details: Record<string, MissionDetailView>
  /** Active missions plus the finished missions the human expanded. */
  expandedMissionIDs: string[]
  /** Cached facts, including missions that are currently collapsed. */
  facts: Record<string, MissionFactView>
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
  /** Which view a fresh controller opens in. The panel passes "all". */
  initialView?: RunPanelView
  /** Bound on concurrent detail reads for expanded All-view missions. */
  maxDetailRequests?: number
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
  /** Choose the mission whose detail is fetched and cached (switches to mission view). */
  select(missionID: string | undefined): void
  /** Return to the default All-missions view. */
  selectAll(): void
  /** Remember an explicit expand/collapse choice for a finished mission. */
  toggleMission(missionID: string): void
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

function emptyDetailView(): MissionDetailView {
  return { loading: false, partial: false, error: "" }
}

function emptyState(view: RunPanelView): RunPanelState {
  return {
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: false,
    view,
    detailLoading: false,
    detailPartial: false,
    detailError: "",
    details: {},
    expandedMissionIDs: [],
    facts: {},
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
 * A click on an active mission's head is a no-op: it is always expanded. A
 * finished mission flips its remembered choice; undefined means "no change".
 */
function nextExpansionChoice(
  summary: MissionSummary,
  choices: ReadonlyMap<string, boolean>,
): boolean | undefined {
  if (isActive(summary)) return undefined
  return !(choices.get(summary.id) === true)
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
  const maxDetailRequests = Math.max(1, options.maxDetailRequests ?? MAX_DETAIL_REQUESTS)

  let state: RunPanelState = emptyState(options.initialView ?? "mission")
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

  // ── All-missions detail pipeline ──────────────────────────────────
  // The human's explicit choices for finished missions. Active missions are
  // always expanded and never need an entry. Kept for the panel's lifetime.
  const expansionChoices = new Map<string, boolean>()
  // Detail reads for expanded All-view missions, bounded by maxDetailRequests.
  const allFlights = new Map<string, DetailFlight>()
  let allSeq = 0
  let allQueue: string[] = []
  let allQueued = new Set<string>()
  let allForce = new Set<string>()
  // A forced refresh that arrives while this mission's detail is in flight is
  // remembered and run once the flight settles (the single view's trailing read).
  let allTrailing = new Set<string>()
  // A failed detail read backs off instead of being retried by every list
  // refresh. A new revision, an explicit expand or a change event clears it.
  const allFailures = new Map<
    string,
    { revision: string | undefined; attempts: number; nextAt: number }
  >()
  // A finished mission that was expanded only because it was active gets one
  // read of its final detail so the collapsed summary can use its facts.
  let transitionReads = new Set<string>()
  // Expansion choices survive a daemon restart on the same session id.
  let expansionSessionID: string | undefined
  // An explicit refresh (or an event refresh with detail) refetches everything
  // expanded once, instead of reusing revision-matched cache entries.
  let forceAllNext = false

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
    allFailures.delete(missionID)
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

  /** Facts a cached detail already holds, without touching the LRU order. */
  function factsForSummary(summary: MissionSummary): MissionFactView | undefined {
    const entry = cache.get(summary.id)
    if (!entry || entry.revision !== summary.revision) return undefined
    const detail = entry.detail
    const complete =
      !detail.runsTruncated && !detail.runs.some((run) => run.ordersTruncated === true)
    const workerCount = complete
      ? detail.runs.reduce((count, run) => count + run.orders.length, 0)
      : undefined
    const reviewed = detail.runs.some((run) => run.verdict === "reviewed")
    if (workerCount === undefined && !reviewed && detail.total === undefined) return undefined
    return {
      ...(workerCount !== undefined ? { workerCount } : {}),
      ...(reviewed ? { reviewed: true } : {}),
      ...(detail.total !== undefined ? { total: detail.total } : {}),
    }
  }

  function publishCachedFacts(): void {
    const facts: Record<string, MissionFactView> = {}
    for (const summary of state.missions) {
      const fact = factsForSummary(summary)
      if (fact !== undefined) facts[summary.id] = fact
    }
    publish({ facts })
  }

  /** Active missions plus the human's explicit finished-mission choices. */
  function expandedIDsFor(missions: readonly MissionSummary[]): string[] {
    return missions
      .filter(
        (mission) => isActive(mission) || expansionChoices.get(mission.id) === true,
      )
      .map((mission) => mission.id)
  }

  function isExpanded(missionID: string): boolean {
    return state.expandedMissionIDs.includes(missionID)
  }

  function allBusy(): boolean {
    return allFlights.size > 0 || allQueue.length > 0
  }

  /** Drop every in-flight and queued All-view detail (they cannot publish). */
  function abortAllDetails(): void {
    allSeq++
    allFlights.clear()
    allQueue = []
    allQueued = new Set()
    allForce = new Set()
    allTrailing = new Set()
    allFailures.clear()
    forceAllNext = false
  }

  function enqueueAllDetail(missionID: string): void {
    if (allFlights.has(missionID) || allQueued.has(missionID)) return
    allQueued.add(missionID)
    allQueue.push(missionID)
  }

  function startAllDetailFlight(missionID: string): void {
    if (disposed || state.view !== "all" || !visible) return
    const summary = summaryFor(missionID)
    if (!summary) return
    const session = options.getSession()
    const requestGeneration = generation
    const seq = ++allSeq
    const requestedRevision = summary.revision
    if (isExpanded(missionID)) {
      publish({
        details: {
          ...state.details,
          [missionID]: {
            ...(state.details[missionID] ?? emptyDetailView()),
            loading: true,
            error: "",
          },
        },
      })
    }

    const promise: Promise<void> = (async () => {
      try {
        const next = await session.client
          .rpc(ORCA_GUI_DEFINITION)
          .missionDetail({ mainSessionID: session.id, missionID })
        if (
          disposed ||
          requestGeneration !== generation ||
          seq !== allSeq ||
          state.view !== "all"
        ) {
          return
        }
        const detail = next?.mission
        const partial =
          next?.partial === true || detail?.partial === true || detail?.runsTruncated === true
        if (!detail) {
          cache.delete(missionID)
          if (!isExpanded(missionID)) return
          publish({
            details: {
              ...state.details,
              [missionID]: {
                loading: false,
                partial,
                error: "",
              },
            },
          })
          return
        }
        coordinatorByMission.set(missionID, detail.coordinatorSessionID)
        allFailures.delete(missionID)
        const entry: CacheEntry = {
          revision: detail.revision ?? requestedRevision,
          detail,
          partial,
        }
        if (partial) cache.delete(missionID)
        else cacheSet(missionID, entry)
        publishCachedFacts()
        // A collapse while this read was in flight may have removed the
        // segment; keep the cache but do not publish an unrendered detail.
        if (!isExpanded(missionID)) return
        publish({
          details: {
            ...state.details,
            [missionID]: {
              detail,
              loading: false,
              partial,
              error: "",
            },
          },
        })
      } catch (cause) {
        if (
          disposed ||
          requestGeneration !== generation ||
          seq !== allSeq ||
          state.view !== "all"
        ) {
          return
        }
        if (!isExpanded(missionID)) return
        const previous = allFailures.get(missionID)
        const attempts = previous?.revision === requestedRevision ? previous.attempts + 1 : 1
        allFailures.set(missionID, {
          revision: requestedRevision,
          attempts,
          nextAt: clock() + Math.min(30_000, 1_000 * 2 ** (attempts - 1)),
        })
        publish({
          details: {
            ...state.details,
            [missionID]: {
              ...(state.details[missionID] ?? emptyDetailView()),
              loading: false,
              error: cause instanceof Error ? cause.message : String(cause),
            },
          },
        })
      }
    })().finally(() => {
      const flight = allFlights.get(missionID)
      if (flight?.seq === seq) allFlights.delete(missionID)
      transitionReads.delete(missionID)
      if (allTrailing.delete(missionID) && isExpanded(missionID)) {
        allForce.add(missionID)
        enqueueAllDetail(missionID)
      }
      pumpAllDetails()
      settleIdle()
    })

    allFlights.set(missionID, {
      generation: requestGeneration,
      seq,
      missionID,
      promise,
    })
  }

  function pumpAllDetails(): void {
    if (disposed || !visible || state.view !== "all") return
    while (allFlights.size < maxDetailRequests && allQueue.length > 0) {
      const missionID = allQueue.shift()!
      allQueued.delete(missionID)
      if (!isExpanded(missionID) && !transitionReads.has(missionID)) continue
      startAllDetailFlight(missionID)
    }
  }

  /**
   * Make the rendered detail set match the mission list. Only expanded missions
   * are considered: an unexpanded finished mission causes zero detail calls.
   */
  function ensureAllDetails(): void {
    if (disposed || state.view !== "all") return
    const missions = state.missions
    const expandedIDs = expandedIDsFor(missions)
    const kept: Record<string, MissionDetailView> = {}
    for (const missionID of expandedIDs) {
      const previous = state.details[missionID]
      if (previous !== undefined) kept[missionID] = previous
    }
    publish({ expandedMissionIDs: expandedIDs, details: kept })

    for (const missionID of expandedIDs) {
      const summary = summaryFor(missionID)
      if (!summary) continue
      const forced = forceAllNext || allForce.has(missionID)
      const failure = allFailures.get(missionID)
      if (
        !forced &&
        failure !== undefined &&
        failure.revision === summary.revision &&
        clock() < failure.nextAt
      ) {
        allForce.delete(missionID)
        continue
      }
      const cached = forced ? undefined : cachedDetail(summary)
      if (cached !== undefined) {
        publish({
          details: {
            ...state.details,
            [missionID]: {
              detail: cached.detail,
              loading: false,
              partial: cached.partial,
              error: "",
            },
          },
        })
        allForce.delete(missionID)
        continue
      }
      const shown = state.details[missionID]?.detail
      if (
        !forced &&
        shown !== undefined &&
        shown.revision !== undefined &&
        shown.revision === summary.revision &&
        state.details[missionID]?.error === ""
      ) {
        allForce.delete(missionID)
        continue
      }
      publish({
        details: {
          ...state.details,
          [missionID]: {
            ...(state.details[missionID] ?? emptyDetailView()),
            loading: true,
            error: "",
          },
        },
      })
      if (allFlights.has(missionID)) {
        if (forced) allTrailing.add(missionID)
      } else {
        enqueueAllDetail(missionID)
      }
      allForce.delete(missionID)
    }
    for (const missionID of [...allForce]) {
      if (!expandedIDs.includes(missionID)) allForce.delete(missionID)
    }
    publishCachedFacts()
    forceAllNext = false
    pumpAllDetails()
  }

  /** Refetch every expanded mission once, or only the ones flagged for force. */
  function refreshAllDetails(force: boolean): void {
    if (state.view !== "all") return
    if (force) for (const missionID of state.expandedMissionIDs) allForce.add(missionID)
    ensureAllDetails()
  }

  function setView(next: RunPanelView) {
    if (state.view === next) return
    if (next === "all") {
      selectedID = undefined
      publish({
        view: "all",
        selectedMissionID: undefined,
        detail: undefined,
        detailLoading: false,
        detailPartial: false,
        detailError: "",
        details: {},
        expandedMissionIDs: [],
      })
      ensureAllDetails()
      return
    }
    abortAllDetails()
    publish({
      view: "mission",
      details: {},
      expandedMissionIDs: [],
    })
    settleIdle()
  }

  function settleIdle() {
    if (
      listFlight !== undefined ||
      detailFlight !== undefined ||
      listTrailing ||
      detailTrailing ||
      allBusy()
    ) {
      return
    }
    const waiter = idle
    idle = undefined
    waiter?.resolve()
  }

  function waitForIdle(): Promise<void> {
    if (
      listFlight === undefined &&
      detailFlight === undefined &&
      !listTrailing &&
      !detailTrailing &&
      !allBusy()
    ) {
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
        const previousStates = new Map(
          state.missions.map((mission) => [mission.id, mission.state]),
        )
        const nextMissions = Array.isArray(next?.missions) ? next.missions : []
        publish({
          missions: nextMissions,
          missionsTruncated: next?.missionsTruncated === true,
          partial: next?.partial === true,
          error: "",
          loading: false,
        })
        // An active mission that just finished gets one read of its final
        // detail so a later collapsed segment can use cached facts. It is not
        // re-expanded; a mission already in flight gets one trailing read.
        if (state.view === "all") {
          for (const mission of nextMissions) {
            const before = previousStates.get(mission.id)
            if (
              before === undefined ||
              !isActive({ state: before }) ||
              mission.state !== "done" && mission.state !== "failed"
            ) {
              continue
            }
            const summary = summaryFor(mission.id)
            if (!summary) continue
            if (cachedDetail(summary) !== undefined) continue
            if (allFlights.has(mission.id)) allTrailing.add(mission.id)
            else {
              transitionReads.add(mission.id)
              enqueueAllDetail(mission.id)
            }
          }
        }
        publishCachedFacts()
        if (state.view === "all") ensureAllDetails()
        else ensureSelection()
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
        allFailures.delete(missionID)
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
    if (state.view !== "mission") {
      abortAllDetails()
      publish({ view: "mission", details: {}, expandedMissionIDs: [] })
    }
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

  function selectAll() {
    if (disposed) return
    if (state.view === "all" && selectedID === undefined) {
      ensureAllDetails()
      return
    }
    setView("all")
  }

  function toggleMission(missionID: string) {
    if (disposed || state.view !== "all") return
    const summary = summaryFor(missionID)
    if (!summary) return
    const next = nextExpansionChoice(summary, expansionChoices)
    if (next === undefined) return
    if (next) expansionChoices.set(missionID, true)
    else expansionChoices.delete(missionID)
    ensureAllDetails()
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
      if (state.view === "all") {
        refreshAllDetails(false)
        tasks.push(waitForIdle())
      } else {
        tasks.push(fetchSelectedDetail(true))
      }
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
      if (state.view === "all") {
        if (data.missionID === undefined) {
          for (const missionID of state.expandedMissionIDs) allForce.add(missionID)
          scheduleRefresh("detail")
        } else if (isExpanded(data.missionID)) {
          // Force only the mission whose event this is; the rest of the
          // expanded set can keep its revision-matched detail.
          allForce.add(data.missionID)
          scheduleRefresh("detail")
        }
        return
      }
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
        if (state.view === "all") {
          for (const missionID of state.expandedMissionIDs) allForce.add(missionID)
        }
        scheduleRefresh("detail")
        return
      }
      if (root === session.id) return
      if (state.view === "all") {
        // Refetch exactly the expanded missions this run belongs to. A
        // coordinator id we have not learned yet is unknown, so any expanded
        // mission without one is a candidate for a forced read.
        let affected = false
        for (const missionID of state.expandedMissionIDs) {
          const known = coordinatorByMission.get(missionID)
          if (known === undefined || known === root) {
            allForce.add(missionID)
            affected = true
          }
        }
        if (affected) scheduleRefresh("detail")
        return
      }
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
    abortAllDetails()
    selectedID = undefined
    if (expansionSessionID !== session.id) {
      expansionChoices.clear()
      expansionSessionID = session.id
    }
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
      details: {},
      expandedMissionIDs: [],
      facts: {},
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
      if (state.view === "all" ? state.expandedMissionIDs.length > 0 : selectedID !== undefined) {
        owed.add("detail")
      }
      return Promise.resolve()
    }
    lastRefreshAt = clock()
    const tasks: Array<Promise<void>> = []
    if (state.view === "all") {
      // The list handler expands the new list and refetches the expanded set.
      forceAllNext = true
    }
    if (listFlight?.generation === generation) {
      listTrailing = true
      tasks.push(waitForIdle())
    } else {
      startListFetch()
      tasks.push(waitForIdle())
    }
    if (state.view === "all") {
      if (state.expandedMissionIDs.length > 0) tasks.push(waitForIdle())
    } else {
      tasks.push(fetchSelectedDetail(true))
    }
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
    abortAllDetails()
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
    selectAll,
    toggleMission,
    setVisible,
    isVisible: () => visible,
    dispose,
    state: () => state,
  }
}
