import {
  For,
  Index,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { usePanel, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type { MissionSummary, MissionTimeline } from "./contract.ts"
import {
  createRunController,
  type RunClient,
  type RunPanelState,
} from "./controller.ts"
import {
  formatCoordinatorCost,
  formatDuration,
  formatMissionTotalCost,
  formatOrderCost,
  formatOrderCostLabel,
  formatUsage,
  truncateMiddle,
} from "./format.ts"
import { LAYOUT_CSS_VARIABLES, SCROLL_END_SLOP_PX } from "./layout.ts"
import {
  EVENT_ROW_GAP,
  buildTimeline,
  canOpenWorker,
  laneRailX,
  overflowBadgeLeft,
  overflowBadgeWidth,
  pickMissionSummary,
  timelineLayout,
  wakeupConnector,
  workerBarLeft,
  workerOutcome,
  type LaneHeader,
  type TimelineEvent,
  type TimelineModel,
  type TimelineWait,
  type TimelineWorkerBar,
} from "./timeline-model.ts"

/** The small slice of `ctx.ui` the panel renders. Structural, so a fixture can stand in. */
export interface PanelUi {
  Icon(props: { name: string; size?: "small" | "normal" | "large"; class?: string }): JSX.Element
  Loader(props: { size?: "small" | "normal" | "large"; class?: string }): JSX.Element
  Button(props: {
    children: JSX.Element
    variant?: "neutral" | "contrast" | "submit" | "ghost" | "ghost-muted" | "danger"
    size?: "small" | "normal" | "large"
    busy?: boolean
    disabled?: boolean
    icon?: string
    class?: string
    onClick?: (event: MouseEvent) => void
  }): JSX.Element
}

/** What a panel render needs from the plugin context. */
export interface PanelPlugin {
  t(key: string, params?: Record<string, string | number | boolean>): string
  plural(key: string, count: number, params?: Record<string, string | number | boolean>): string
  ui: PanelUi
}

export interface MissionPanelContentProps {
  missions: readonly MissionSummary[]
  missionsTruncated?: boolean
  partial?: boolean
  loading: boolean
  error: string
  now: number
  selectedMissionID?: string
  /** Scopes per-mission scroll memory; a session change clears it. */
  sessionID?: string
  detail?: MissionTimeline
  detailLoading?: boolean
  detailPartial?: boolean
  detailError?: string
  plugin: PanelPlugin
  onSelectMission(id: string): void
  onRetry(): void
  onOpenSession(sessionID: string): void
}

interface MissionStatus {
  key: string
  glyph: string
  tone: "progress" | "attention" | "warning" | "success" | "muted"
}

function missionStatus(state: MissionTimeline["state"]): MissionStatus {
  switch (state) {
    case "running":
      return { key: "state.running", glyph: "●", tone: "progress" }
    case "needs-decision":
      return { key: "state.needsDecision", glyph: "?", tone: "warning" }
    case "done":
      return { key: "state.done", glyph: "✓", tone: "success" }
    case "failed":
      return { key: "state.failed", glyph: "×", tone: "attention" }
    case "stalled":
      return { key: "state.stalled", glyph: "!", tone: "warning" }
  }
}

function workerStatus(bar: TimelineWorkerBar, plugin: PanelPlugin): { label: string; tone: string } {
  switch (workerOutcome(bar)) {
    case "stale":
      return { label: plugin.t("status.stale"), tone: "attention" }
    case "queued":
      return { label: plugin.t("status.queued"), tone: "muted" }
    case "running":
      return { label: plugin.t("status.running"), tone: "progress" }
    case "report":
      return { label: plugin.t("status.report"), tone: "reviewed" }
    case "returned":
      return { label: plugin.t("status.returned"), tone: "warning" }
    case "verifying":
      return { label: plugin.t("status.verifying"), tone: "progress" }
    case "verified":
      return { label: plugin.t("status.verified"), tone: "success" }
    case "reviewed":
      return { label: plugin.t("status.reviewed"), tone: "reviewed" }
    case "failed":
      return { label: plugin.t("status.failed"), tone: "attention" }
    case "needs-input":
      return { label: plugin.t("status.needsInput"), tone: "warning" }
  }
}

function roleLabel(role: string, plugin: PanelPlugin): string {
  const known = ["builder", "reviewer", "general", "worker", "researcher"]
  return known.includes(role) ? plugin.t(`role.${role}`) : role
}

function laneModelText(header: LaneHeader, plugin: PanelPlugin): string {
  if (header.model.kind === "unknown") return plugin.t("model.unknown")
  const base = header.model.kind === "mixed" ? plugin.t("model.mixed") : header.model.name
  return header.model.someUnknown ? `${base}, ${plugin.t("model.someUnknown")}` : base
}

function waitLabel(wait: TimelineWait, plugin: PanelPlugin): string {
  const duration = formatDuration(wait.durationMs)
  const kind = plugin.t(wait.kind === "waiting-on-workers" ? "waiting.onWorkers" : "waiting")
  return duration ? `${kind} ${duration}` : kind
}

function dispatchLabel(event: TimelineEvent, plugin: PanelPlugin): string {
  const count = event.count ?? 1
  if (event.mixedRoles || !event.role) return plugin.plural("dispatch.mixed", count)
  return plugin.plural("dispatch.role", count, { role: roleLabel(event.role, plugin) })
}

function verdictLabel(verdict: string | undefined, plugin: PanelPlugin): string {
  switch (verdict) {
    case "verified":
      return plugin.t("verdict.verified")
    case "unverified":
      return plugin.t("verdict.unverified")
    case "failed":
      return plugin.t("verdict.failed")
    case "reviewed":
      return plugin.t("verdict.reviewed")
    default:
      return plugin.t("verdict.unknown")
  }
}

function eventMark(event: TimelineEvent): string {
  switch (event.kind) {
    case "delegated":
      return "↳"
    case "dispatched":
      return "⋯"
    case "returned":
      return "↩"
    case "verify":
      if (event.fanout) return "⇢"
      return event.verdict === "verified"
        ? "✓"
        : event.verdict === "reviewed"
          ? "◎"
          : event.verdict === "failed"
            ? "×"
            : "!"
    case "decision-asked":
      return "?"
    case "decision-answered":
      return "✓"
    case "resumed":
      return "↻"
    case "stalled":
      return "!"
    case "failed":
      return "×"
    case "final":
      return event.outcome === "verified" ? "■" : event.outcome === "failed" ? "×" : "!"
  }
}

function eventTone(event: TimelineEvent): string {
  if (event.kind === "failed" || event.kind === "stalled") return "attention"
  if (event.kind === "decision-asked") return "warning"
  if (event.kind === "verify") {
    if (event.verdict === "verified") return "success"
    if (event.verdict === "reviewed") return "reviewed"
    if (event.verdict === "failed") return "attention"
    // A read-only fan-out is not unverified proof; it stays neutral.
    return event.fanout ? "muted" : "warning"
  }
  if (event.kind === "final") {
    if (event.outcome === "verified") return "success"
    if (event.outcome === "failed") return "attention"
    return "warning"
  }
  if (event.kind === "resumed" || event.kind === "decision-answered") return "success"
  return "muted"
}

function summaryCost(summary: MissionSummary | undefined, plugin: PanelPlugin): string {
  return formatMissionTotalCost(summary?.total, (key, params) =>
    plugin.t(key, params),
  )
}

interface EventText {
  main: string
  detail?: string
  title?: string
}

/**
 * Event copy as plain strings. Keeping the row's DOM structure static and
 * letting only these strings update means an unchanged event's label is not
 * recreated when another part of the mission changes.
 */
function eventText(
  event: TimelineEvent,
  model:
    | { orders: Map<string, TimelineWorkerBar>; decisions: Map<string, { question: string }> }
    | undefined,
  plugin: PanelPlugin,
  narrow: boolean,
): EventText {
  switch (event.kind) {
    case "delegated":
      return { main: plugin.t("event.delegated") }
    case "dispatched":
      return { main: dispatchLabel(event, plugin) }
    case "returned": {
      const bar = event.orderID ? model?.orders.get(event.orderID) : undefined
      return {
        main: plugin.t("event.returned"),
        ...(bar ? { detail: bar.goal, title: bar.goal } : {}),
      }
    }
    case "verify": {
      if (event.fanout) {
        return {
          main: narrow ? plugin.t("event.fanoutShort") : plugin.t("event.fanout"),
          ...(event.verdict !== undefined ? { detail: verdictLabel(event.verdict, plugin) } : {}),
        }
      }
      return {
        main: plugin.t("event.verify"),
        detail: verdictLabel(event.verdict, plugin),
      }
    }
    case "decision-asked": {
      const decision = event.decisionID ? model?.decisions.get(event.decisionID) : undefined
      return {
        main: plugin.t("event.decisionAsked"),
        ...(decision ? { detail: decision.question, title: decision.question } : {}),
      }
    }
    case "decision-answered":
      return { main: plugin.t("event.decisionAnswered") }
    case "resumed":
      return { main: plugin.t("event.resumed") }
    case "stalled":
      return { main: plugin.t("event.stalled") }
    case "failed":
      return { main: plugin.t("event.failed") }
    case "final":
      return { main: plugin.t("event.final"), detail: verdictLabel(event.outcome, plugin) }
  }
}

/** The always-mounted timeline shell while a detail loads or none is selected. */
const EMPTY_TIMELINE: TimelineModel = {
  missionID: "",
  events: [],
  bars: [],
  waits: [],
  headers: [],
  scale: { points: [], top: 0, toY: () => 0 },
  lastEventAt: 0,
  lastEventY: 0,
  height: 0,
  columns: 0,
  overflowCount: 0,
  eventsTruncated: 0,
}

export function MissionPanelView(props: MissionPanelContentProps) {
  const plugin = () => props.plugin
  const UiIcon = (iconProps: Parameters<PanelUi["Icon"]>[0]) => props.plugin.ui.Icon(iconProps)
  const UiLoader = (loaderProps: Parameters<PanelUi["Loader"]>[0]) => props.plugin.ui.Loader(loaderProps)
  const UiButton = (buttonProps: Parameters<PanelUi["Button"]>[0]) => props.plugin.ui.Button(buttonProps)

  const [missionRows, setMissionRows] = createStore<MissionSummary[]>([])
  createEffect(() => {
    setMissionRows(reconcile([...props.missions], { key: "id" }))
  })

  const selectedSummary = createMemo(() => pickMissionSummary(missionRows, props.selectedMissionID))
  const detailMission = createMemo(() => {
    const detail = props.detail
    if (!detail) return undefined
    if (props.selectedMissionID !== undefined && detail.id !== props.selectedMissionID) return undefined
    return detail
  })
  // The view model only rebuilds when the selected mission's detail changes.
  // Summaries are not part of it, so a non-selected mission's cost update does
  // not touch the timeline.
  const viewModel = createMemo(() => {
    const mission = detailMission()
    if (!mission) return undefined
    const orders = new Map<string, TimelineWorkerBar>()
    const timeline = buildTimeline(mission, { now: mission.updatedAt })
    for (const bar of timeline.bars) orders.set(bar.orderID, bar)
    const decisions = new Map(mission.decisions.map((decision) => [decision.id, decision]))
    return { mission, timeline, orders, decisions }
  })
  // Rows are stores fed by reconcile(key: "id"), and every list is rendered by
  // keyed <For>. An unchanged mission row or timeline event keeps its object
  // identity, so its DOM node is patched only when a field really changed.
  const [eventRows, setEventRows] = createStore<TimelineEvent[]>([])
  const [barRows, setBarRows] = createStore<TimelineWorkerBar[]>([])
  const [waitRows, setWaitRows] = createStore<TimelineWait[]>([])
  createEffect(() => {
    setEventRows(reconcile(viewModel()?.timeline.events ?? [], { key: "id" }))
  })
  createEffect(() => {
    setBarRows(reconcile(viewModel()?.timeline.bars ?? [], { key: "id" }))
  })
  createEffect(() => {
    setWaitRows(reconcile(viewModel()?.timeline.waits ?? [], { key: "id" }))
  })

  const hasModel = createMemo(() => viewModel() !== undefined)
  const columns = createMemo(() => viewModel()?.timeline.columns ?? 0)
  const liveNowY = createMemo(() => {    const current = viewModel()
    if (!current || current.mission.state !== "running") return undefined
    return Math.max(
      current.timeline.scale.toY(props.now),
      current.timeline.lastEventY + EVENT_ROW_GAP,
    )
  })
  const timelineHeight = createMemo(() => {
    const current = viewModel()
    if (!current) return 0
    const nowY = liveNowY()
    return Math.max(current.timeline.height, nowY === undefined ? 0 : nowY + 18)
  })

  // The rail gutter is derived from the real timeline width: a 20px pitch floor
  // in the sidebar and a 34px cap that uses the room of a wide panel. The
  // timeline region has a stable scrollbar gutter, so clientWidth never jumps
  // when the scrollbar appears and the sticky lane headers stay aligned.
  const [measuredWidth, setMeasuredWidth] = createSignal(0)
  const [timelineClientHeight, setTimelineClientHeight] = createSignal(0)
  const [shortPanel, setShortPanel] = createSignal(false)
  const missionsTitleID = createUniqueId()
  let panelObserver: ResizeObserver | undefined
  const observePanel = (element: HTMLDivElement | undefined) => {
    panelObserver?.disconnect()
    panelObserver = undefined
    if (!element) return
    const update = () => setShortPanel(element.clientHeight < 330)
    update()
    panelObserver = new ResizeObserver(update)
    panelObserver.observe(element)
  }
  onCleanup(() => panelObserver?.disconnect())
  let timelineObserver: ResizeObserver | undefined
  let timelineRegionElement: HTMLDivElement | undefined
  const observeTimeline = (element: HTMLDivElement | undefined) => {
    timelineRegionElement = element
    timelineObserver?.disconnect()
    timelineObserver = undefined
    if (!element) return
    const update = () => {
      setMeasuredWidth(element.clientWidth)
      setTimelineClientHeight(element.clientHeight)
    }
    update()
    timelineObserver = new ResizeObserver(update)
    timelineObserver.observe(element)
  }
  onCleanup(() => timelineObserver?.disconnect())

  const layout = createMemo(() => {
    return timelineLayout(measuredWidth() || 260, columns())
  })
  const labelLeft = createMemo(() => layout().labelLeft)
  /** A returned event sits on the sub-column of its own bar, not always column 0. */
  const eventNodeCenter = (event: TimelineEvent): number => {
    if (event.lane !== "workers") return laneRailX(layout(), event.lane)
    return workerBarLeft(layout(), event.nodeColumn ?? 0) + layout().barWidth / 2
  }
  const eventNodeLeft = (event: TimelineEvent) => eventNodeCenter(event) - layout().nodeSize / 2
  const eventLink = (event: TimelineEvent): { left: number; width: number; dir: "left" | "right" } | undefined => {
    const current = layout()
    const coordinatorLeft = current.coordinatorX - current.nodeSize / 2
    const coordinatorRight = current.coordinatorX + current.nodeSize / 2
    switch (event.kind) {
      case "delegated": {
        const start = current.mainX + current.nodeSize / 2
        return { left: start, width: Math.max(0, coordinatorLeft - start), dir: "right" }
      }
      case "dispatched": {
        const target = workerBarLeft(current, 0)
        return { left: coordinatorRight, width: Math.max(0, target - coordinatorRight), dir: "right" }
      }
      case "returned": {
        const start = eventNodeCenter(event) - current.nodeSize / 2
        return { left: coordinatorRight, width: Math.max(0, start - coordinatorRight), dir: "left" }
      }
      default:
        return undefined
    }
  }

  // ── Mission list scrolling ────────────────────────────────────────
  let missionsScroll: HTMLDivElement | undefined
  let scrolledSelection: string | undefined
  createEffect(() => {
    const id = props.selectedMissionID
    if (id === undefined) {
      scrolledSelection = undefined
      return
    }
    // Only a selection change or the first load moves the list; later refreshes
    // never yank the user's scroll position.
    if (id === scrolledSelection) return
    scrolledSelection = id
    queueMicrotask(() => {
      const container = missionsScroll
      if (!container) return
      const row = container.querySelector<HTMLElement>('[data-selected="true"]')
      row?.scrollIntoView({ block: "nearest", inline: "nearest" })
    })
  })

  // ── Timeline scrolling: per-mission position, stick to the running end ──
  const scrollState = new Map<string, { top: number; follow: boolean }>()
  let scrollSession: string | undefined
  let restoredMission: string | undefined
  createEffect(() => {
    const session = props.sessionID
    if (session === scrollSession) return
    scrollSession = session
    scrollState.clear()
    restoredMission = undefined
  })
  const onTimelineScroll = () => {
    const element = timelineRegionElement
    const id = props.selectedMissionID
    if (!element || id === undefined) return
    const nearEnd =
      element.scrollHeight - element.scrollTop - element.clientHeight <= SCROLL_END_SLOP_PX
    scrollState.set(id, { top: element.scrollTop, follow: nearEnd })
  }
  createEffect(() => {
    const id = props.selectedMissionID
    if (id === undefined) {
      restoredMission = undefined
      return
    }
    const mission = detailMission()
    // Wait for the real detail: restoring against the empty shell would record
    // follow:false and lose the end position before the timeline arrives.
    if (mission === undefined || mission.id !== id) return
    if (id === restoredMission) return
    restoredMission = id
    queueMicrotask(() => {
      const element = timelineRegionElement
      if (!element) return
      const saved = scrollState.get(id)
      if (saved) {
        element.scrollTop = saved.top
        return
      }
      const follow = mission.state === "running" || mission.state === "needs-decision"
      element.scrollTop = follow ? element.scrollHeight : 0
      scrollState.set(id, { top: element.scrollTop, follow })
    })
  })
  createEffect(() => {
    // Read the height and the live tick so an appended event or a running clock
    // follows the end; a user who scrolled away has follow=false and is never yanked.
    void timelineHeight()
    // A details open/close or a panel resize changes the timeline viewport
    // without changing its content height; follow the end again in that case.
    void timelineClientHeight()
    void props.now
    const id = props.selectedMissionID
    if (id === undefined) return
    queueMicrotask(() => {
      const element = timelineRegionElement
      if (!element) return
      if (scrollState.get(id)?.follow) element.scrollTop = element.scrollHeight
    })
  })

  const [goalExpanded, setGoalExpanded] = createSignal(false)
  const [workersOpen, setWorkersOpen] = createSignal(false)
  let goalMission: string | undefined
  createEffect(() => {
    const id = detailMission()?.id ?? selectedSummary()?.id
    if (id === goalMission) return
    goalMission = id
    setGoalExpanded(false)
    setWorkersOpen(false)
  })

  /** Arrow/Page/Home/End scroll the expanded goal, which is a focusable button. */
  const scrollGoalBy = (event: KeyboardEvent) => {
    if (!goalExpanded()) return
    const text = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
      ".orca-goal-text",
    )
    if (!text) return
    const page = Math.max(16, text.clientHeight - 16)
    switch (event.key) {
      case "ArrowDown":
        text.scrollTop += 16
        break
      case "ArrowUp":
        text.scrollTop -= 16
        break
      case "PageDown":
        text.scrollTop += page
        break
      case "PageUp":
        text.scrollTop -= page
        break
      case "Home":
        text.scrollTop = 0
        break
      case "End":
        text.scrollTop = text.scrollHeight
        break
      default:
        return
    }
    event.preventDefault()
  }

  const openWorker = (bar: TimelineWorkerBar) => {
    if (canOpenWorker(bar)) props.onOpenSession(bar.childSessionID!)
  }

  const eventLabelText = (event: TimelineEvent): EventText =>
    eventText(event, viewModel(), plugin(), (measuredWidth() || 260) < 300)

  const allUsage = (usage: ReturnType<typeof formatUsage>, p: PanelPlugin, parts: string[]) => {
    if (!usage) return
    if (usage.input !== undefined) parts.push(`${p.t("tokens.in")} ${usage.input}`)
    if (usage.output !== undefined) parts.push(`${p.t("tokens.out")} ${usage.output}`)
    if (usage.reasoning !== undefined) parts.push(`${p.t("tokens.reasoning")} ${usage.reasoning}`)
    if (usage.cacheRead !== undefined) parts.push(`${p.t("tokens.cached")} ${usage.cacheRead}`)
    if (usage.cacheWrite !== undefined) parts.push(`${p.t("tokens.cacheWrite")} ${usage.cacheWrite}`)
  }

  const workerMeta = (bar: TimelineWorkerBar): string[] => {
    const p = plugin()
    const parts: string[] = []
    const duration = formatDuration(bar.durationMs)
    if (duration) parts.push(duration)
    const usage = formatUsage(bar.usage)
    if (usage) {
      allUsage(usage, p, parts)
    } else {
      parts.push(p.t("tokens.unknown"))
    }
    const cost = formatOrderCost(bar.cost, bar.costSource, bar.costBasis)
    const label = formatOrderCostLabel(cost, (key, params) => p.t(key, params))
    if (label) {
      parts.push(label)
    } else {
      parts.push(p.t("cost.unknown"))
    }
    return parts
  }

  const barTitle = (bar: TimelineWorkerBar): string => {
    const p = plugin()
    const status = workerStatus(bar, p)
    return [
      bar.goal,
      `${p.t("worker.agent")}: ${bar.agent}`,
      `${p.t("worker.status")}: ${status.label}`,
      ...(workerOutcome(bar) === "report" ? [p.t("status.reportHint")] : []),
      ...workerMeta(bar),
      canOpenWorker(bar) ? p.t("openChild") : p.t("session.unavailable"),
    ].join("\n")
  }

  return (
    <div
      class="orca-run"
      ref={observePanel}
      style={LAYOUT_CSS_VARIABLES}
      role="region"
      aria-label={plugin().t("panel.title")}
      aria-busy={props.loading}
      data-short-panel={shortPanel() ? "true" : undefined}
      data-details-open={workersOpen() ? "true" : undefined}
      data-missions-min={missionRows.length > 2 ? "true" : undefined}
    >
      <header class="orca-header">
        <h1 class="orca-title">{plugin().t("panel.title")}</h1>
        <span class="orca-header-spacer" />
        <Show when={props.loading && missionRows.length > 0}>
          <UiLoader size="small" class="orca-refreshing" />
        </Show>
      </header>

      <Show when={props.error}>
        <div class="orca-error" role="alert" title={props.error}>
          <UiIcon name="circle-exclamation" size="small" />
          <span class="orca-error-text">{props.error}</span>
          <UiButton variant="neutral" size="small" busy={props.loading} onClick={props.onRetry}>
            {plugin().t("retry")}
          </UiButton>
        </div>
      </Show>

      <Show when={props.loading && missionRows.length === 0 && !props.error}>
        <div class="orca-loading" role="status">
          <UiLoader size="small" />
          <span>{plugin().t("status.loading")}</span>
        </div>
      </Show>

      <Show when={!props.loading && !props.error && missionRows.length === 0}>
        <div class="orca-empty">
          <UiIcon name="sessions-stack" size="large" />
          <p class="orca-empty-title">{plugin().t("empty.title")}</p>
          <p class="orca-empty-body">{plugin().t("empty.body")}</p>
        </div>
      </Show>

      <Show when={missionRows.length > 0}>
        <section class="orca-missions" role="region" aria-labelledby={missionsTitleID}>
          <div
            class="orca-missions-scroll"
            ref={missionsScroll}
            tabIndex={0}
            role="group"
            aria-label={plugin().t("missions.title")}
            data-region="missions"
          >
            <div class="orca-section-head">
              <h2 class="orca-section-title" id={missionsTitleID}>
                {plugin().t("missions.title")}
              </h2>
              <span class="orca-section-count">{missionRows.length}</span>
              <span class="orca-section-rule" />
            </div>
            <ul class="orca-mission-list">
              <For each={missionRows}>
                {(mission) => {
                  const status = () => missionStatus(mission.state)
                  const cost = () => summaryCost(mission, plugin())
                  const selected = () => props.selectedMissionID === mission.id
                  return (
                    <li>
                      <button
                        type="button"
                        class="orca-mission"
                        data-selected={selected() ? "true" : undefined}
                        aria-current={selected() ? "true" : undefined}
                        title={mission.goal}
                        onClick={() => props.onSelectMission(mission.id)}
                      >
                        <span class="orca-mission-state" data-tone={status().tone}>
                          <span class="orca-glyph" aria-hidden="true">
                            {status().glyph}
                          </span>
                          <span>{plugin().t(status().key)}</span>
                        </span>
                        <span class="orca-mission-goal">{mission.goal}</span>
                        <span class="orca-mission-cost" title={cost()}>
                          {cost()}
                        </span>
                      </button>
                    </li>
                  )
                }}
              </For>
            </ul>
          </div>
        </section>
      </Show>

      <Show when={selectedSummary()}>
        {(summary) => {
          const current = () => viewModel()
          const detail = () => detailMission()
          const missionTotal = () =>
            detail()?.total !== undefined ? detail()!.total : summary().total
          const cost = () => formatMissionTotalCost(missionTotal(), (key, params) => plugin().t(key, params))
          const worktree = () => (detail()?.isolation === "worktree" ? detail()?.worktree : undefined)
          const worktreePath = () => {
            const tree = worktree()
            if (!tree) return ""
            const width = measuredWidth() || 260
            const limit = width < 320 ? 18 : width < 480 ? 36 : 64
            return truncateMiddle(tree.directory, limit)
          }
          const worktreeText = () => {
            const tree = worktree()
            if (!tree) return ""
            const parts = [plugin().t("worktree.aria", { branch: tree.branch, path: tree.directory })]
            if (tree.commitsAhead !== undefined) {
              parts.push(plugin().plural("worktree.ahead", tree.commitsAhead))
            }
            if (tree.uncommitted) parts.push(plugin().t("worktree.uncommitted"))
            return parts.join(", ")
          }
          const coordinatorCost = () =>
            formatCoordinatorCost(detail()?.coordinator, (key, params) => plugin().t(key, params))
          const hintParts = () => {
            const parts: string[] = []
            const timeline = current()?.timeline
            if (detail()?.decisionsTruncated) parts.push(plugin().t("hint.decisions"))
            if (detail()?.runs.some((run) => run.ordersTruncated)) parts.push(plugin().t("hint.orders"))
            if (detail()?.runsTruncated) parts.push(plugin().t("hint.runs"))
            if (props.missionsTruncated) parts.push(plugin().t("hint.missions"))
            if (detail()?.partial || props.partial || props.detailPartial) parts.push(plugin().t("hint.partial"))
            if (timeline !== undefined && timeline.eventsTruncated > 0) {
              parts.push(plugin().plural("hint.events", timeline.eventsTruncated))
            }
            return parts
          }
          const state = () => missionStatus(detail()?.state ?? summary().state)
          const goal = () => detail()?.goal ?? summary().goal
          return (
            <section
              class="orca-detail"
              role="region"
              aria-label={plugin().t("mission.aria", { goal: goal() })}
            >
              <div
                class="orca-detail-head"
                tabIndex={0}
                role="group"
                aria-label={plugin().t("mission.aria", { goal: goal() })}
              >
                <div class="orca-mission-head">
                <span class="orca-mission-state" data-tone={state().tone}>
                  <span class="orca-glyph" aria-hidden="true">
                    {state().glyph}
                  </span>
                  <span>{plugin().t(state().key)}</span>
                </span>
                <span class="orca-mission-cost" title={cost()}>
                  {cost()}
                </span>
              </div>
              <button
                type="button"
                class="orca-goal"
                aria-expanded={goalExpanded()}
                title={goal()}
                onClick={() => setGoalExpanded((value) => !value)}
                onKeyDown={scrollGoalBy}
              >
                <span class="orca-goal-text" data-expanded={goalExpanded() ? "true" : undefined}>
                  {goal()}
                </span>
                <span class="orca-goal-more" aria-hidden="true">
                  {goalExpanded() ? "⌃" : "⌄"}
                </span>
              </button>

              <Show when={worktree()}>
                <p class="orca-worktree" title={worktreeText()} aria-label={worktreeText()}>
                  <span class="orca-sr-only">{worktreeText()}</span>
                  <span class="orca-worktree-branch" aria-hidden="true">
                    {worktree()!.branch}
                  </span>
                  <span class="orca-worktree-path" aria-hidden="true">
                    {worktreePath()}
                  </span>
                  <Show when={worktree()!.commitsAhead !== undefined}>
                    <span class="orca-worktree-meta" aria-hidden="true">
                      {plugin().plural("worktree.ahead", worktree()!.commitsAhead!)}
                    </span>
                  </Show>
                  <Show when={worktree()!.uncommitted}>
                    <span class="orca-worktree-meta" data-dirty="true" aria-hidden="true">
                      {plugin().t("worktree.uncommitted")}
                    </span>
                  </Show>
                </p>
              </Show>

              <Show when={detail()?.coordinator}>
                <p class="orca-coordinator-cost" title={coordinatorCost()} aria-label={coordinatorCost()}>
                  <span class="orca-coordinator-label">{plugin().t("cost.coordinator")}</span>
                  <span class="orca-coordinator-value">{coordinatorCost()}</span>
                </p>
              </Show>

              <Show when={barRows.length > 0}>
                <details
                  class="orca-workers"
                  onToggle={(event) => setWorkersOpen(event.currentTarget.open)}
                >
                  <summary>
                    <span class="orca-workers-summary">
                      {plugin().plural("workers", barRows.length)}
                    </span>
                    <span class="orca-summary-hint">{plugin().t("workers.detail")}</span>
                    <span class="orca-disclosure-chevron" aria-hidden="true">⌄</span>
                  </summary>
                  <ul class="orca-worker-list" data-region="workers" tabIndex={0} role="group" aria-label={plugin().plural("workers", barRows.length)}>
                    <For each={barRows}>
                      {(bar) => {
                        const status = () => workerStatus(bar, plugin())
                        const meta = createMemo(() => workerMeta(bar).join(" · "))
                        return (
                          <li>
                            <Show
                              when={canOpenWorker(bar)}
                              fallback={
                                <div class="orca-worker" aria-disabled="true">
                                  <span class="orca-worker-goal">{bar.goal}</span>
                                  <span class="orca-worker-status" data-tone={status().tone}>
                                    {status().label}
                                  </span>
                                  <span class="orca-worker-meta">{meta()}</span>
                                  <span class="orca-worker-unavailable">
                                    {plugin().t("session.unavailable")}
                                  </span>
                                </div>
                              }
                            >
                              <button
                                type="button"
                                class="orca-worker"
                                title={`${bar.goal}\n${plugin().t("openChild")}`}
                                onClick={() => openWorker(bar)}
                              >
                                <span class="orca-worker-goal">{bar.goal}</span>
                                <span class="orca-worker-status" data-tone={status().tone}>
                                  {status().label}
                                </span>
                                <span class="orca-worker-meta">{meta()}</span>
                              </button>
                            </Show>
                          </li>
                        )
                      }}
                    </For>
                  </ul>
                  <Show when={current() && current()!.timeline.overflowCount > 0}>
                    <p class="orca-hint">
                      {plugin().plural("workers.overflowHint", current()!.timeline.overflowCount)}
                    </p>
                  </Show>
                </details>
              </Show>

              <Show when={hasModel() && props.detailError}>
                <p class="orca-detail-error" role="alert" title={props.detailError}>
                  {props.detailError}
                </p>
              </Show>

              <Show when={hintParts().length > 0}>
                <p class="orca-hint orca-hints" title={hintParts().join(" · ")}>
                  {hintParts().join(" · ")}
                </p>
              </Show>
              </div>

              <div
                class="orca-timeline-region"
                ref={observeTimeline}
                tabIndex={0}
                role="group"
                aria-label={plugin().t("timeline.aria")}
                data-region="timeline"
                onScroll={onTimelineScroll}
              >
                {(() => {
                    // Rendered once: the timeline shell stays mounted across
                    // refreshes, and each binding updates on its own. A keyed
                    // <Show when={object}> would recreate the whole subtree.
                    const timeline = () => viewModel()?.timeline ?? EMPTY_TIMELINE
                    const coordinatorHeader = () =>
                      timeline().headers.find((header) => header.lane === "coordinator")
                    return (
                      <>
                        <div
                          class="orca-lane-heads"
                          role="group"
                          aria-label={plugin().t("lanes.aria")}
                          style={{ height: `${timeline().headers.length * 24 + 2}px` }}
                        >
                          <Index each={timeline().headers}>
                            {(headerItem, index) => {
                              const header = () => headerItem()
                              const modelText = () => laneModelText(header(), plugin())
                              const label = () => `${plugin().t(`lane.${header().role}`)} · ${modelText()}`
                              const headStyle = () => {
                                const currentLayout = layout()
                                const x = laneRailX(currentLayout, header().lane)
                                return {
                                  top: `${index * 24}px`,
                                  left: `${x - 5}px`,
                                  "max-width": `${Math.max(48, (measuredWidth() || 260) - x + 5 - 4)}px`,
                                }
                              }
                              const content = () => (
                                <>
                                  <span
                                    class="orca-lane-swatch"
                                    data-lane={header().lane}
                                    aria-hidden="true"
                                  />
                                  <span class="orca-lane-role">{plugin().t(`lane.${header().role}`)}</span>
                                  <span class="orca-lane-model">{modelText()}</span>
                                  <span
                                    class="orca-lane-leader"
                                    aria-hidden="true"
                                    style={{
                                      height: `${(timeline().headers.length - 1 - index) * 24 + 11}px`,
                                    }}
                                  />
                                </>
                              )
                              return (
                                <Show
                                  when={header().lane === "coordinator"}
                                  fallback={
                                    <span
                                      class="orca-lane-head"
                                      data-lane={header().lane}
                                      style={headStyle()}
                                      title={label()}
                                    >
                                      {content()}
                                    </span>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="orca-lane-head orca-lane-button"
                                    data-lane={header().lane}
                                    style={headStyle()}
                                    title={`${label()}\n${plugin().t("openCoordinator")}`}
                                    aria-label={`${plugin().t("openCoordinator")} · ${label()}`}
                                    onClick={() =>
                                      props.onOpenSession(
                                        viewModel()?.mission.coordinatorSessionID ?? "",
                                      )
                                    }
                                  >
                                    {content()}
                                  </button>
                                </Show>
                              )
                            }}
                          </Index>
                        </div>

                        <div
                          class="orca-timeline"
                          style={{ height: `${timelineHeight()}px` }}
                        >
                          <span
                            class="orca-workers-track"
                            style={{
                              left: `${layout().workerLaneLeft}px`,
                              width: `${layout().workerLaneWidth}px`,
                            }}
                            aria-hidden="true"
                          />
                          <span
                            class="orca-rail"
                            data-lane="workers"
                            style={{
                              left: `${layout().workersX - layout().railWidths.workers / 2}px`,
                              width: `${layout().railWidths.workers}px`,
                            }}
                            aria-hidden="true"
                          />
                          <span
                            class="orca-rail"
                            data-lane="main"
                            style={{
                              left: `${layout().mainX - layout().railWidths.main / 2}px`,
                              width: `${layout().railWidths.main}px`,
                            }}
                            aria-hidden="true"
                          />
                          <span
                            class="orca-rail"
                            data-lane="coordinator"
                            style={{
                              left: `${layout().coordinatorX - layout().railWidths.coordinator / 2}px`,
                              width: `${layout().railWidths.coordinator}px`,
                            }}
                            aria-hidden="true"
                          />
                          <Show when={coordinatorHeader()}>
                            <button
                              type="button"
                              class="orca-rail-hit"
                              tabIndex={-1}
                              style={{
                                left: `${layout().coordinatorX - 10}px`,
                                width: "20px",
                              }}
                              aria-label={`${plugin().t("openCoordinator")} · ${plugin().t("lane.coordinator")} · ${laneModelText(
                                coordinatorHeader()!,
                                plugin(),
                              )}`}
                              onClick={() =>
                                props.onOpenSession(
                                  viewModel()?.mission.coordinatorSessionID ?? "",
                                )
                              }
                            />
                          </Show>

                          <For each={waitRows}>
                            {(wait) => (
                              <span
                                class="orca-wait"
                                data-kind={wait.kind}
                                style={{
                                  top: `${wait.startY}px`,
                                  height: `${Math.max(4, wait.endY - wait.startY)}px`,
                                  left: `${layout().coordinatorX - layout().railWidths.coordinator / 2}px`,
                                  width: `${layout().railWidths.coordinator}px`,
                                }}
                                title={`${waitLabel(wait, plugin())} · ${plugin().t("waiting.hint")}`}
                                aria-hidden="true"
                              >
                                <Show when={wait.labelY !== undefined}>
                                  <span
                                    class="orca-wait-label"
                                    style={{
                                      top: `${wait.labelY! - wait.startY}px`,
                                      left: `${labelLeft() - layout().coordinatorX + layout().railWidths.coordinator / 2 - 3}px`,
                                      "max-width": `${Math.max(48, (measuredWidth() || 260) - labelLeft() - 4)}px`,
                                    }}
                                  >
                                    {waitLabel(wait, plugin())}
                                  </span>
                                </Show>
                              </span>
                            )}
                          </For>

                          <ol class="orca-event-list" aria-label={plugin().t("timeline.events")}>
                            <For each={eventRows}>
                              {(event) => {
                                const link = () => eventLink(event)
                                const wake = () => wakeupConnector(layout())
                                const text = createMemo(() => eventLabelText(event))
                                return (
                                  <li class="orca-event-row" style={{ top: `${event.y}px` }}>
                                    <Show when={event.wakeup}>
                                      <span
                                        class="orca-wakeup"
                                        style={{
                                          left: `${wake().lineLeft}px`,
                                          width: `${wake().lineWidth}px`,
                                        }}
                                        aria-hidden="true"
                                      />
                                      <span
                                        class="orca-wakeup-arrow"
                                        style={{
                                          left: `${wake().arrowLeft}px`,
                                          "border-right-width": `${wake().arrowWidth}px`,
                                        }}
                                        aria-hidden="true"
                                      />
                                      <span
                                        class="orca-main-node"
                                        style={{
                                          left: `${layout().mainX - layout().wakeNodeSize / 2}px`,
                                          width: `${layout().wakeNodeSize}px`,
                                          height: `${layout().wakeNodeSize}px`,
                                        }}
                                        aria-hidden="true"
                                      />
                                    </Show>
                                    <Show when={link()}>
                                      <span
                                        class="orca-link"
                                        data-kind={event.kind}
                                        data-dir={link()!.dir}
                                        style={{
                                          left: `${link()!.left}px`,
                                          width: `${link()!.width}px`,
                                        }}
                                        aria-hidden="true"
                                      />
                                    </Show>
                                    <span
                                      class="orca-node"
                                      data-lane={event.lane}
                                      data-tone={eventTone(event)}
                                      style={{
                                        left: `${eventNodeLeft(event)}px`,
                                        width: `${layout().nodeSize}px`,
                                        height: `${layout().nodeSize}px`,
                                      }}
                                      aria-hidden="true"
                                    >
                                      {eventMark(event)}
                                    </span>
                                    <span class="orca-sr-only">{plugin().t(`lane.${event.lane}`)}: </span>
                                    <span
                                      class="orca-event"
                                      data-tone={eventTone(event)}
                                      data-lane={event.lane}
                                      style={{ left: `${labelLeft()}px` }}
                                    >
                                      <span
                                        class="orca-event-text"
                                        title={text().title}
                                      >
                                        {text().main}
                                        <Show when={text().detail}>
                                          {(detail) => (
                                            <span class="orca-event-detail"> · {detail()}</span>
                                          )}
                                        </Show>
                                      </span>
                                    </span>
                                    <Show when={event.wakeup}>
                                      <span class="orca-sr-only"> · {plugin().t("event.wakesMain")}</span>
                                    </Show>
                                  </li>
                                )
                              }}
                            </For>
                          </ol>

                          <For each={barRows}>
                            {(bar) => {
                              const status = () => workerStatus(bar, plugin())
                              const title = createMemo(() => barTitle(bar))
                              return (
                                <button
                                  type="button"
                                  class="orca-bar"
                                  tabIndex={-1}
                                  aria-label={title()}
                                  data-tone={status().tone}
                                  data-status={bar.status}
                                  data-overflow={bar.overflow ? "true" : undefined}
                                  style={{
                                    top: `${bar.startY}px`,
                                    height: `${Math.max(3, bar.endY - bar.startY)}px`,
                                    left: `${workerBarLeft(layout(), bar.column)}px`,
                                    width: `${layout().barWidth}px`,
                                  }}
                                  disabled={!canOpenWorker(bar)}
                                  title={title()}
                                  onClick={() => openWorker(bar)}
                                />
                              )
                            }}
                          </For>

                          <Show when={timeline().overflowCount > 0}>
                            <span
                              class="orca-overflow"
                              role="img"
                              aria-label={plugin().plural(
                                "workers.overflowHint",
                                timeline().overflowCount,
                              )}
                              title={plugin().plural("workers.overflowHint", timeline().overflowCount)}
                              style={{
                                top: `${Math.max(0, (timeline().overflowY ?? 0) - 20)}px`,
                                left: `${overflowBadgeLeft(layout(), timeline().overflowCount)}px`,
                                width: `${overflowBadgeWidth(timeline().overflowCount)}px`,
                              }}
                            >
                              +{timeline().overflowCount}
                            </span>
                          </Show>

                          <Show when={liveNowY() !== undefined}>
                            <span class="orca-now" style={{ top: `${liveNowY()}px` }} aria-hidden="true">
                              <span
                                class="orca-now-dot"
                                style={{ left: `${layout().coordinatorX - 2.5}px` }}
                              />
                              <span class="orca-now-label">{plugin().t("now")}</span>
                            </span>
                          </Show>

                          <ul class="orca-sr-only" aria-label={plugin().t("timeline.notes")}>
                            <For each={waitRows}>
                              {(wait) => <li>{waitLabel(wait, plugin())}</li>}
                            </For>
                            <Show when={liveNowY() !== undefined}>
                              <li>{plugin().t("now")}</li>
                            </Show>
                          </ul>
                        </div>
                      </>
                    )
                  })()}
                <Show when={!hasModel()}>
                  <Show
                    when={props.detailError}
                    fallback={
                      <div class="orca-detail-status" role="status">
                        {props.detailLoading
                          ? plugin().t("status.loading")
                          : plugin().t("session.unavailable")}
                      </div>
                    }
                  >
                    <div class="orca-detail-status" role="alert">
                      {props.detailError}
                    </div>
                  </Show>
                </Show>
              </div>

            </section>
          )
        }}
      </Show>
    </div>
  )
}

/** Host-bound content: reads the plugin context and hands the view a small API. */
export function RunPanelContent(props: Omit<MissionPanelContentProps, "plugin">) {
  const plugin = usePlugin()
  return <MissionPanelView {...props} plugin={plugin as unknown as PanelPlugin} />
}

/** Prefer the SDK's panel visibility; fall back to a plain visible accessor. */
function usePanelVisible(): () => boolean {
  let panel: ReturnType<typeof usePanel> | undefined
  try {
    panel = usePanel()
  } catch {
    return () => true
  }
  return () => {
    try {
      return panel!.visible()
    } catch {
      return true
    }
  }
}

/**
 * The desktop Orca Run panel: this chat's missions, the selected mission as a
 * three-rail timeline, and native child/coordinator session navigation. The
 * chat report stays the source of truth on mobile.
 *
 * Visibility comes from the host's `usePanel().visible()`, which knows exactly
 * when the tab's pane is on screen (including a closed side region or a moved
 * bottom pane). `document.visibilityState` is ANDed in for a minimized window.
 * A hidden panel spends no RPC calls and refreshes once when it returns.
 */
export function RunPanel(props: { session: MountedSession }) {
  const plugin = usePlugin()
  const panelVisible = usePanelVisible()
  const [state, setState] = createSignal<RunPanelState>({
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: true,
    detailLoading: false,
    detailPartial: false,
    detailError: "",
  })
  const [documentVisible, setDocumentVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  )
  const [now, setNow] = createSignal(Date.now())

  // Read the session's daemon each time: the desktop can be talking to a remote server.
  const currentSession = () => {
    const session = props.session
    return { id: session.id, client: session.server.client as unknown as RunClient }
  }

  const controller = createRunController({
    getSession: currentSession,
    onChange: setState,
  })

  onMount(() => {
    const update = () => setDocumentVisible(document.visibilityState !== "hidden")
    update()
    document.addEventListener("visibilitychange", update)
    onCleanup(() => document.removeEventListener("visibilitychange", update))
  })

  // Visibility first: a panel that mounts hidden must not spend the initial
  // fetch. Then follow the mounted session's own server; reading props.session
  // and its client here keeps the effect reactive, so a restarted or
  // re-authenticated daemon re-subscribes and refetches.
  createEffect(() => controller.setVisible(panelVisible() && documentVisible()))
  createEffect(() => controller.sync())

  // The live now marker only ticks while the shown mission is actually running.
  createEffect(() => {
    const detail = state().detail
    if (detail?.state !== "running") return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 15_000)
    onCleanup(() => clearInterval(tick))
  })
  onCleanup(() => controller.dispose())

  const openSession = (sessionID: string) => {
    if (!sessionID) return
    const detail = state().detail
    // Only ids present in the current, already-cleared target may open a tab.
    const known =
      detail !== undefined &&
      (detail.coordinatorSessionID === sessionID ||
        detail.runs.some((run) =>
          run.orders.some((order) => order.childSessionID === sessionID),
        ))
    if (!known) return
    plugin.tabs.open({ server: props.session.server.id, id: sessionID }, { focus: true })
  }

  return (
    <RunPanelContent
      missions={state().missions}
      missionsTruncated={state().missionsTruncated}
      partial={state().partial}
      loading={state().loading}
      error={state().error}
      now={now()}
      selectedMissionID={state().selectedMissionID}
      sessionID={props.session.id}
      detail={state().detail}
      detailLoading={state().detailLoading}
      detailPartial={state().detailPartial}
      detailError={state().detailError}
      onSelectMission={(id) => controller.select(id)}
      onRetry={() => void controller.refresh()}
      onOpenSession={openSession}
    />
  )
}
