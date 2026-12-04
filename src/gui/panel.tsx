import {
  ErrorBoundary,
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
  type MissionDetailView,
  type MissionFactView,
  type RunClient,
  type RunPanelState,
  type RunPanelView,
} from "./controller.ts"
import {
  formatCoordinatorCost,
  formatCostValue,
  formatDuration,
  formatMissionTotalCost,
  formatOrderCost,
  formatOrderCostLabel,
  formatUsage,
  truncateMiddle,
} from "./format.ts"
import { LAYOUT_CSS_VARIABLES, SCROLL_END_SLOP_PX } from "./layout.ts"
import { pluralCopy } from "./i18n.ts"
import {
  ALL_WORKER_COLUMNS,
  EXPANDED_MIN_PX,
  allMissionLaneLayout,
  allMissionsLayout,
  buildAllMissions,
  followScrollTop,
  isActiveState,
  isNearEnd,
  missionOutcome,
  missionRailsTimeline,
  type AllMissionSegment,
  type AllMissionsLayout,
} from "./all-model.ts"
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
  type TimelineLayout,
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
  /** A missing view means All when nothing is selected, else that mission. */
  view?: RunPanelView
  selectedMissionID?: string
  /** Scopes per-mission scroll memory; a session change clears it. */
  sessionID?: string
  detail?: MissionTimeline
  detailLoading?: boolean
  detailPartial?: boolean
  detailError?: string
  /** Expanded details for the All view, keyed by mission id. */
  details?: Record<string, MissionDetailView>
  expandedMissionIDs?: string[]
  /** Cached facts for collapsed missions; never causes a read. */
  facts?: Record<string, MissionFactView>
  plugin: PanelPlugin
  onSelectMission(id: string): void
  onSelectAll?(): void
  onToggleMission?(id: string): void
  onRetry(): void
  onOpenSession(sessionID: string): void
}

interface MissionStatus {
  key: string
  glyph: string
  tone: "progress" | "attention" | "warning" | "success" | "muted"
}

/**
 * Copy that predates an i18n key falls back to the English literal. The panel's
 * plugin `t` returns the key when a host bundle has no entry, so an older host
 * still gets readable copy for the All view.
 */
function copy(
  plugin: PanelPlugin,
  key: string,
  fallback: string,
  params?: Record<string, string | number | boolean>,
): string {
  const value = plugin.t(key, params)
  return value === key ? fallback : value
}

function copyPlural(
  plugin: PanelPlugin,
  key: string,
  count: number,
  one: string,
  other: string,
  params: Record<string, string | number | boolean> = {},
): string {
  return pluralCopy(plugin.plural.bind(plugin), key, count, one, other, params)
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

/** The node centre of one event: a rail, or the sub-column of its own bar. */
function timelineEventNodeCenter(layout: TimelineLayout, event: TimelineEvent): number {
  if (event.lane !== "workers") return laneRailX(layout, event.lane)
  return workerBarLeft(layout, event.nodeColumn ?? 0) + layout.barWidth / 2
}

/** The short link from a rail node to its target, in the timeline's local x. */
function timelineEventLink(
  layout: TimelineLayout,
  event: TimelineEvent,
): { left: number; width: number; dir: "left" | "right" } | undefined {
  const coordinatorLeft = layout.coordinatorX - layout.nodeSize / 2
  const coordinatorRight = layout.coordinatorX + layout.nodeSize / 2
  switch (event.kind) {
    case "delegated": {
      const start = layout.mainX + layout.nodeSize / 2
      return { left: start, width: Math.max(0, coordinatorLeft - start), dir: "right" }
    }
    case "dispatched": {
      const target = workerBarLeft(layout, 0)
      return { left: coordinatorRight, width: Math.max(0, target - coordinatorRight), dir: "right" }
    }
    case "returned": {
      const start =
        timelineEventNodeCenter(layout, event) - layout.nodeSize / 2
      return { left: coordinatorRight, width: Math.max(0, start - coordinatorRight), dir: "left" }
    }
    default:
      return undefined
  }
}

/** One worker's duration, usage and cost, all as strings ready to join. */
function workerMetaParts(bar: TimelineWorkerBar, plugin: PanelPlugin): string[] {
  const p = plugin
  const parts: string[] = []
  const duration = formatDuration(bar.durationMs)
  if (duration) parts.push(duration)
  const usage = formatUsage(bar.usage)
  if (usage) {
    if (usage.input !== undefined) parts.push(`${p.t("tokens.in")} ${usage.input}`)
    if (usage.output !== undefined) parts.push(`${p.t("tokens.out")} ${usage.output}`)
    if (usage.reasoning !== undefined) parts.push(`${p.t("tokens.reasoning")} ${usage.reasoning}`)
    if (usage.cacheRead !== undefined) parts.push(`${p.t("tokens.cached")} ${usage.cacheRead}`)
    if (usage.cacheWrite !== undefined) parts.push(`${p.t("tokens.cacheWrite")} ${usage.cacheWrite}`)
  } else {
    parts.push(p.t("tokens.unknown"))
  }
  const cost = formatOrderCost(bar.cost, bar.costSource, bar.costBasis)
  const label = formatOrderCostLabel(cost, (key, params) => p.t(key, params))
  parts.push(label ?? p.t("cost.unknown"))
  return parts
}

/** One worker bar's tooltip and accessible name. */
function workerBarTitle(bar: TimelineWorkerBar, plugin: PanelPlugin): string {
  const p = plugin
  const status = workerStatus(bar, p)
  return [
    bar.goal,
    `${p.t("worker.agent")}: ${bar.agent}`,
    `${p.t("worker.status")}: ${status.label}`,
    ...(workerOutcome(bar) === "report" ? [p.t("status.reportHint")] : []),
    ...workerMetaParts(bar, p),
    canOpenWorker(bar) ? p.t("openChild") : p.t("session.unavailable"),
  ].join("\n")
}

function openWorkerSession(bar: TimelineWorkerBar, onOpenSession: (sessionID: string) => void): void {
  if (canOpenWorker(bar)) onOpenSession(bar.childSessionID!)
}

/** One expanded mission's rails inside the All view, using the single view's geometry and marks. */
function AllMissionRails(props: {
  segment: AllMissionSegment
  layout: AllMissionsLayout
  plugin: PanelPlugin
  now: number
  onOpenSession(sessionID: string): void
}) {
  const timeline = createMemo(() => missionRailsTimeline(props.segment, props.now))
  // The shared view layout, moved onto this mission's coordinator lane. Main,
  // the workers track and the text column are identical to every other segment.
  const layout = createMemo(() => allMissionLaneLayout(props.layout, props.segment.lane))
  const labelLeft = () => props.layout.labelLeft
  const decisions = createMemo(
    () => new Map((props.segment.detail?.decisions ?? []).map((decision) => [decision.id, decision])),
  )
  const orders = createMemo(
    () => new Map(timeline().bars.map((bar) => [bar.orderID, bar])),
  )
  const [eventRows, setEventRows] = createStore<TimelineEvent[]>([])
  const [barRows, setBarRows] = createStore<TimelineWorkerBar[]>([])
  const [waitRows, setWaitRows] = createStore<TimelineWait[]>([])
  createEffect(() => setEventRows(reconcile(timeline().events, { key: "id" })))
  createEffect(() => setBarRows(reconcile(timeline().bars, { key: "id" })))
  createEffect(() => setWaitRows(reconcile(timeline().waits, { key: "id" })))
  const eventNodeCenter = (event: TimelineEvent): number =>
    timelineEventNodeCenter(layout(), event)
  const eventLink = (event: TimelineEvent) => timelineEventLink(layout(), event)
  const workerMeta = (bar: TimelineWorkerBar): string[] =>
    workerMetaParts(bar, props.plugin)
  const barTitle = (bar: TimelineWorkerBar): string =>
    workerBarTitle(bar, props.plugin)
  const openWorker = (bar: TimelineWorkerBar) => openWorkerSession(bar, props.onOpenSession)
  const nowY = () => {
    if (props.segment.summary.state !== "running") return undefined
    return Math.max(timeline().scale.toY(props.now), timeline().lastEventY + EVENT_ROW_GAP)
  }
  // The coordinator rail exists only between the delegation and the rejoin:
  // exactly the branch and final wake-up points of this mission's timeline.
  const branchY = () => {
    const delegated = timeline().events.find((event) => event.kind === "delegated")
    return delegated?.y ?? 0
  }
  const rejoinY = () => {
    let final: TimelineEvent | undefined
    for (const event of timeline().events) {
      if (event.kind === "final") final = event
    }
    return final?.y ?? nowY() ?? timeline().lastEventY ?? branchY()
  }
  const railTop = () => Math.min(branchY(), rejoinY())
  const railHeight = () => Math.max(2, rejoinY() - branchY())
  return (
    <div class="orca-timeline orca-all-rails" style={{ height: `${timeline().height}px` }}>
      <span
        class="orca-rail orca-all-coordinator-rail"
        data-lane="coordinator"
        aria-hidden="true"
        style={{
          top: `${railTop()}px`,
          height: `${railHeight()}px`,
          bottom: "auto",
          left: `${layout().coordinatorX - layout().railWidths.coordinator / 2}px`,
          width: `${layout().railWidths.coordinator}px`,
        }}
      />
      <Show when={props.segment.detail?.coordinatorSessionID}>
        <button
          type="button"
          class="orca-rail-hit orca-all-coordinator-hit"
          aria-label={props.plugin.t("openCoordinator")}
          style={{
            top: `${railTop()}px`,
            height: `${railHeight()}px`,
            bottom: "auto",
            left: `${layout().coordinatorX - 9}px`,
            width: "18px",
          }}
          onClick={() => props.onOpenSession(props.segment.detail!.coordinatorSessionID)}
        />
      </Show>
      <For each={waitRows}>
        {(wait) => (
          <span
            class="orca-wait"
            data-kind={wait.kind}
            aria-hidden="true"
            title={`${waitLabel(wait, props.plugin)} · ${props.plugin.t("waiting.hint")}`}
            style={{
              top: `${wait.startY}px`,
              height: `${Math.max(4, wait.endY - wait.startY)}px`,
              left: `${layout().coordinatorX - layout().railWidths.coordinator / 2}px`,
              width: `${layout().railWidths.coordinator}px`,
            }}
          >
            <Show when={wait.labelY !== undefined}>
              <span
                class="orca-wait-label"
                style={{
                  top: `${wait.labelY! - wait.startY}px`,
                  left: `${labelLeft() - layout().coordinatorX + layout().railWidths.coordinator / 2 - 3}px`,
                  "max-width": `${Math.max(48, props.layout.width - labelLeft() - 4)}px`,
                }}
              >
                {waitLabel(wait, props.plugin)}
              </span>
            </Show>
          </span>
        )}
      </For>
      <ol class="orca-event-list" aria-label={props.plugin.t("timeline.events")}>
        <For each={eventRows}>
          {(event) => {
            const text = () =>
              eventText(
                event,
                { orders: orders(), decisions: decisions() },
                props.plugin,
                props.layout.width < 300,
              )
            const link = () => eventLink(event)
            const wake = () => wakeupConnector(layout())
            return (
              <li class="orca-event-row" data-kind={event.kind} style={{ top: `${event.y}px` }}>
                <Show when={event.wakeup}>
                  <span
                    class="orca-wakeup"
                    aria-hidden="true"
                    style={{
                      left: `${wake().lineLeft}px`,
                      width: `${wake().lineWidth}px`,
                    }}
                  />
                  <span
                    class="orca-wakeup-arrow"
                    aria-hidden="true"
                    style={{
                      left: `${wake().arrowLeft}px`,
                      "border-right-width": `${wake().arrowWidth}px`,
                    }}
                  />
                  <span
                    class="orca-main-node"
                    aria-hidden="true"
                    style={{
                      left: `${layout().mainX - layout().wakeNodeSize / 2}px`,
                      width: `${layout().wakeNodeSize}px`,
                      height: `${layout().wakeNodeSize}px`,
                    }}
                  />
                </Show>
                <Show when={link()}>
                  <span
                    class="orca-link"
                    data-kind={event.kind}
                    data-dir={link()!.dir}
                    aria-hidden="true"
                    style={{ left: `${link()!.left}px`, width: `${link()!.width}px` }}
                  />
                </Show>
                <span
                  class="orca-node"
                  data-lane={event.lane}
                  data-tone={eventTone(event)}
                  aria-hidden="true"
                  style={{
                    left: `${eventNodeCenter(event) - layout().nodeSize / 2}px`,
                    width: `${layout().nodeSize}px`,
                    height: `${layout().nodeSize}px`,
                  }}
                >
                  {eventMark(event)}
                </span>
                <span class="orca-sr-only">{props.plugin.t(`lane.${event.lane}`)}: </span>
                <span
                  class="orca-event"
                  data-tone={eventTone(event)}
                  data-lane={event.lane}
                  style={{ left: `${labelLeft()}px` }}
                >
                  <span class="orca-event-text" title={text().title}>
                    {text().main}
                    <Show when={text().detail}>
                      {(detail) => <span class="orca-event-detail"> · {detail()}</span>}
                    </Show>
                  </span>
                </span>
              </li>
            )
          }}
        </For>
      </ol>
      <For each={barRows}>
        {(bar) => {
          const status = () => workerStatus(bar, props.plugin)
          const title = () => barTitle(bar)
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
          aria-label={props.plugin.plural("workers.overflowHint", timeline().overflowCount)}
          style={{
            top: `${Math.max(0, (timeline().overflowY ?? 0) - 20)}px`,
            left: `${overflowBadgeLeft(layout(), timeline().overflowCount)}px`,
            width: `${overflowBadgeWidth(timeline().overflowCount)}px`,
          }}
        >
          +{timeline().overflowCount}
        </span>
      </Show>
    </div>
  )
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

  const view = (): RunPanelView =>
    props.view ?? (props.selectedMissionID === undefined ? "all" : "mission")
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

  /**
   * The All view's one model. Collapsed segments read summaries; a detail only
   * joins when the controller has already fetched it for an expanded mission.
   */
  const allModel = createMemo(() => {
    const expanded = new Map<string, boolean>()
    for (const missionID of props.expandedMissionIDs ?? []) expanded.set(missionID, true)
    const details = new Map<string, MissionTimeline>()
    for (const [missionID, entry] of Object.entries(props.details ?? {})) {
      if (entry.detail !== undefined) details.set(missionID, entry.detail)
    }
    const summaries = missionRows.map((mission) => {
      const fact = props.facts?.[mission.id]
      if (!fact) return mission
      const extras = {
        ...(mission.workerCount === undefined && fact.workerCount !== undefined
          ? { workerCount: fact.workerCount }
          : {}),
        ...(mission.reviewed === undefined && fact.reviewed !== undefined
          ? { reviewed: fact.reviewed }
          : {}),
        ...(mission.total === undefined && fact.total !== undefined
          ? { total: fact.total }
          : {}),
      }
      return Object.keys(extras).length > 0 ? { ...mission, ...extras } : mission
    })
    return buildAllMissions(summaries, details, {
      now: props.now,
      expanded,
    })
  })
  // Keyed store: an unrelated mission's update patches its own segment in
  // place instead of replacing all twenty DOM subtrees.
  const [allSegmentRows, setAllSegmentRows] = createStore<AllMissionSegment[]>([])
  createEffect(() => {
    // The single-mission view never pays for the All model.
    if (view() !== "all") {
      setAllSegmentRows([])
      return
    }
    setAllSegmentRows(reconcile(allModel().segments, { key: "id" }))
  })
  const allCostText = createMemo(() => {
    const cost = allModel().cost
    if (cost.total === undefined) return plugin().t("cost.unknown")
    const value = formatCostValue(cost.total) ?? plugin().t("cost.unknown")
    const head = cost.listPrice
      ? `${plugin().t("cost.approx", { value })} ${plugin().t("cost.listPrice")}`
      : cost.estimated > 0
        ? `${plugin().t("cost.approx", { value })} ${plugin().t("cost.estimatedLong")}`
        : value
    const unknown = cost.unknown > 0 ? plugin().t("cost.someUnknown") : ""
    const base = unknown ? `${head} · ${unknown}` : head
    return cost.partial ? `${base} · ${plugin().t("cost.partial")}` : base
  })
  const allSummaryText = createMemo(() => {
    const counts = allModel().stateCounts
    const parts = [copyPlural(plugin(), "all.missions", missionRows.length, "{{count}} mission", "{{count}} missions")]
    if (counts.running > 0) parts.push(`${counts.running} ${plugin().t("state.running").toLowerCase()}`)
    if (counts["needs-decision"] > 0) {
      parts.push(`${counts["needs-decision"]} ${plugin().t("state.needsDecision").toLowerCase()}`)
    }
    if (counts.stalled > 0) parts.push(`${counts.stalled} ${plugin().t("state.stalled").toLowerCase()}`)
    if (counts.done > 0) parts.push(`${counts.done} ${plugin().t("state.done").toLowerCase()}`)
    if (counts.failed > 0) parts.push(`${counts.failed} ${plugin().t("state.failed").toLowerCase()}`)
    parts.push(allCostText())
    if (props.missionsTruncated) parts.push(plugin().t("hint.missions"))
    if (props.partial) parts.push(plugin().t("hint.partial"))
    return parts.join(" · ")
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
  // One geometry for the whole All view: one measured width, one lane count,
  // one constant worker band. Every segment, rail and pinned header reads it.
  const allLayout = createMemo(() =>
    allMissionsLayout(
      measuredWidth() || 260,
      Math.max(0, allModel().laneCount - 1),
      ALL_WORKER_COLUMNS,
    ),
  )
  const laneNames = () =>
    [
      plugin().t("lane.main"),
      ...Array.from({ length: allLayout().laneCount }, (_, index) =>
        `${plugin().t("lane.coordinator")} ${index + 1}`,
      ),
      plugin().t("lane.workers"),
    ].join(", ")
  const labelLeft = createMemo(() => layout().labelLeft)
  /** A returned event sits on the sub-column of its own bar, not always column 0. */
  const eventNodeCenter = (event: TimelineEvent): number =>
    timelineEventNodeCenter(layout(), event)
  const eventNodeLeft = (event: TimelineEvent) => eventNodeCenter(event) - layout().nodeSize / 2
  const eventLink = (event: TimelineEvent) => timelineEventLink(layout(), event)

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

  // ── All missions: follow the newest end while the human is at the bottom ──
  const [allFollowing, setAllFollowing] = createSignal(true)
  const [allRestored, setAllRestored] = createSignal(false)
  let allSession: string | undefined
  // Programmatic scrolls (follow, jump, anchoring) must not be mistaken for a
  // human scrolling away; a smooth jump keeps the follow effect from fighting it.
  let programmaticUntil = 0
  let anchoring = false
  const programmatic = () => performance.now() < programmaticUntil
  const suppressFollow = () => {
    anchoring = true
  }
  const releaseFollowAfterAnchor = () => {
    anchoring = false
    const element = timelineRegionElement
    if (!element) return
    setAllFollowing(
      isNearEnd(element.scrollTop, element.scrollHeight, element.clientHeight, SCROLL_END_SLOP_PX),
    )
  }
  let allScrollTop = 0
  let allScrollHeight = 0
  const rememberScroll = () => {
    const element = timelineRegionElement
    if (!element) return
    allScrollTop = element.scrollTop
    allScrollHeight = element.scrollHeight
  }
  const onAllScroll = () => {
    if (programmatic()) return
    const element = timelineRegionElement
    if (!element) return
    const top = element.scrollTop
    const height = element.scrollHeight
    const grew = height > allScrollHeight
    const moved = Math.abs(top - allScrollTop) > 0.5
    allScrollTop = top
    allScrollHeight = height
    // Content growth (a detail arriving, a final report) can fire a scroll
    // event without the human moving anything; it must not end following.
    if (!moved && grew) return
    setAllFollowing(
      isNearEnd(top, height, element.clientHeight, SCROLL_END_SLOP_PX),
    )
  }
  const scrollAllToNow = (smooth: boolean) => {
    const element = timelineRegionElement
    if (!element) return
    const top = followScrollTop(true, element.scrollHeight, element.clientHeight)
    if (top === undefined) return
    const reduce =
      typeof matchMedia === "function" &&
      matchMedia("(prefers-reduced-motion: reduce)").matches
    if (smooth && !reduce) {
      // A smooth jump must not be cancelled by the follow effect mid-flight.
      programmaticUntil = performance.now() + 900
      element.scrollTo({ top, behavior: "smooth" })
    } else {
      element.scrollTop = top
    }
    rememberScroll()
  }
  const jumpToNow = () => {
    setAllFollowing(true)
    setAllRestored(true)
    scrollAllToNow(true)
    timelineRegionElement?.focus({ preventScroll: true })
  }
  createEffect(() => {
    if (props.sessionID !== allSession) {
      allSession = props.sessionID
      setAllRestored(false)
      setAllFollowing(true)
    }
  })
  createEffect(() => {
    if (view() !== "all") {
      setAllRestored(false)
      setAllFollowing(true)
      return
    }
    // Read the content height, the viewport height and the live tick so an
    // appended mission, worker report or final follows only when at the end.
    void allModel().height
    void timelineClientHeight()
    void measuredWidth()
    void props.now
    if (!allRestored()) {
      setAllRestored(true)
      setAllFollowing(true)
      queueMicrotask(() => scrollAllToNow(false))
      return
    }
    // A toggle owns the scroll position until its head is re-anchored.
    if (anchoring) return
    // Do not cancel an in-flight smooth jump with an immediate correction.
    if (programmatic()) return
    const element = timelineRegionElement
    if (allFollowing()) {
      queueMicrotask(() => scrollAllToNow(false))
      return
    }
    // Content can shrink (a mission finishes and collapses) or the viewport can
    // grow; if that puts the end back in view, following resumes and Jump goes.
    if (
      element !== undefined &&
      isNearEnd(element.scrollTop, element.scrollHeight, element.clientHeight, SCROLL_END_SLOP_PX)
    ) {
      setAllFollowing(true)
    }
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

  const openWorker = (bar: TimelineWorkerBar) => openWorkerSession(bar, props.onOpenSession)

  const eventLabelText = (event: TimelineEvent): EventText =>
    eventText(event, viewModel(), plugin(), (measuredWidth() || 260) < 300)

  const workerMeta = (bar: TimelineWorkerBar): string[] =>
    workerMetaParts(bar, plugin())

  const barTitle = (bar: TimelineWorkerBar): string =>
    workerBarTitle(bar, plugin())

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
              <li>
                <button
                  type="button"
                  class="orca-mission orca-mission-all"
                  data-selected={view() === "all" ? "true" : undefined}
                  aria-current={view() === "all" ? "true" : undefined}
                  onClick={() => props.onSelectAll?.()}
                >
                  <span class="orca-mission-state" data-tone="muted">
                    <span class="orca-glyph" aria-hidden="true">
                      ≡
                    </span>
                    <span>{copy(plugin(), "all.short", "All")}</span>
                  </span>
                  <span class="orca-mission-goal">
                    {copy(plugin(), "all.title", "All missions")}
                  </span>
                  <span class="orca-mission-cost" title={allSummaryText()}>
                    {missionRows.length}
                  </span>
                </button>
              </li>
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

      <Show when={view() === "all" && missionRows.length > 0}>
        <section
          class="orca-all"
          role="region"
          aria-label={copy(plugin(), "all.aria", "All missions in this session")}
        >
          <div class="orca-all-summary" title={allSummaryText()}>
            <span class="orca-all-summary-title">
              {copy(plugin(), "all.title", "All missions")}
            </span>
            <span class="orca-all-summary-text">{allSummaryText()}</span>
          </div>
          <div
            class="orca-timeline-region orca-all-region"
            ref={observeTimeline}
            tabIndex={0}
            role="group"
            aria-label={copy(plugin(), "all.timeline", "All mission timelines")}
            data-region="timeline"
            onScroll={onAllScroll}
          >
            <div
              class="orca-all-lane-heads"
              role="group"
              aria-label={laneNames()}
            >
              <span
                class="orca-all-lane-head"
                data-lane="main"
                data-label="main"
                role="img"
                aria-label={plugin().t("lane.main")}
                title={plugin().t("lane.main")}
                style={{ left: `${allLayout().mainX - 5}px` }}
              >
                <span class="orca-lane-swatch" data-lane="main" aria-hidden="true">
                  M
                </span>
              </span>
              <Index each={allLayout().laneX}>
                {(x, index) => (
                  <span
                    class="orca-all-lane-head"
                    data-lane="coordinator"
                    data-label={`coordinator-${index + 1}`}
                    role="img"
                    aria-label={`${plugin().t("lane.coordinator")} ${index + 1}`}
                    title={`${plugin().t("lane.coordinator")} ${index + 1}`}
                    data-lane-count={allLayout().laneCount}
                    style={{ left: `${x() - (allLayout().laneCount > 1 ? 6 : 5)}px` }}
                  >
                    <span class="orca-lane-swatch" data-lane="coordinator" aria-hidden="true">
                      <Show when={allLayout().laneCount > 1} fallback="C">
                        {`C${index + 1}`}
                      </Show>
                    </span>
                  </span>
                )}
              </Index>
              <span
                class="orca-all-lane-head"
                data-lane="workers"
                data-label="workers"
                role="img"
                aria-label={plugin().t("lane.workers")}
                title={plugin().t("lane.workers")}
                style={{ left: `${allLayout().workersX - 5}px` }}
              >
                <span class="orca-lane-swatch" data-lane="workers" aria-hidden="true">
                  W
                </span>
              </span>
              <Show when={allModel().overflowCount > 0}>
                <span class="orca-all-lane-overflow" aria-hidden="true">
                  +{allModel().overflowCount}
                </span>
              </Show>
            </div>
            <div class="orca-all-rail-wrap">
              <span
                class="orca-workers-track orca-all-workers-track"
                aria-hidden="true"
                style={{
                  left: `${allLayout().workerLaneLeft}px`,
                  width: `${allLayout().workerLaneWidth}px`,
                }}
              />
              <span
                class="orca-rail orca-all-workers-rail"
                data-lane="workers"
                aria-hidden="true"
                style={{
                  left: `${allLayout().workersX - allLayout().railWidths.workers / 2}px`,
                  width: `${allLayout().railWidths.workers}px`,
                }}
              />
              <span
                class="orca-rail orca-all-main-rail"
                data-lane="main"
                aria-hidden="true"
                style={{
                  left: `${allLayout().mainX - allLayout().railWidths.main / 2}px`,
                  width: `${allLayout().railWidths.main}px`,
                }}
              />
              <ol
                class="orca-all-timeline"
                aria-label={copy(plugin(), "all.list", "All missions, oldest first")}
              >
              <For each={allSegmentRows}>
                {(segment) => {
                  const canToggle = () => !isActiveState(segment.summary.state)
                  const entry = () => props.details?.[segment.summary.id]
                  const detailID = () => `orca-all-detail-${segment.summary.id}`
                  const status = () => missionStatus(segment.summary.state)
                  const outcome = () =>
                    missionOutcome(segment.summary, segment.detail)
                  const workerText = () => {
                    if (segment.workerCount !== undefined) {
                      return copyPlural(
                        plugin(),
                        "workers",
                        segment.workerCount,
                        "{{count}} worker",
                        "{{count}} workers",
                      )
                    }
                    return copy(plugin(), "all.workersUnknown", "workers unknown")
                  }
                  const duration = () => formatDuration(segment.durationMs)
                  const cost = () =>
                    formatMissionTotalCost(segment.summary.total, (key, params) =>
                      plugin().t(key, params),
                    )
                  const stateLabel = () => plugin().t(status().key)
                  const outcomeLabel = () => {
                    const value = outcome()
                    return value === undefined ? undefined : verdictLabel(value, plugin())
                  }
                  const laneLabel = () =>
                    allModel().laneCount > 1
                      ? `${copy(plugin(), "all.lane", "lane")} ${segment.lane + 1}`
                      : undefined
                  const metaParts = (compact: boolean): string[] => {
                    const parts: string[] = [stateLabel()]
                    const verdict = outcomeLabel()
                    if (
                      verdict !== undefined &&
                      (!compact || verdict.toLowerCase() !== stateLabel().toLowerCase())
                    ) {
                      parts.push(verdict)
                    }
                    if (!compact || segment.workerCount !== undefined) parts.push(workerText())
                    if (duration() !== undefined) parts.push(duration()!)
                    if (!compact || segment.summary.total !== undefined) parts.push(cost())
                    return parts
                  }
                  const meta = (compact = false) => metaParts(compact).join(" · ")
                  const headLabel = () =>
                    [
                      segment.summary.goal,
                      stateLabel(),
                      ...(outcomeLabel() !== undefined ? [outcomeLabel()!] : []),
                      ...(laneLabel() !== undefined ? [laneLabel()!] : []),
                      meta(false),
                    ].join(" · ")
                  const hintParts = () => {
                    const parts: string[] = []
                    const detail = segment.detail
                    if (detail?.decisionsTruncated) parts.push(plugin().t("hint.decisions"))
                    if (detail?.runs.some((run) => run.ordersTruncated)) {
                      parts.push(plugin().t("hint.orders"))
                    }
                    if (detail?.runsTruncated) parts.push(plugin().t("hint.runs"))
                    if (props.missionsTruncated) parts.push(plugin().t("hint.missions"))
                    if (detail?.partial || props.partial || entry()?.partial) {
                      parts.push(plugin().t("hint.partial"))
                    }
                    const events = segment.timeline?.eventsTruncated ?? 0
                    if (events > 0) parts.push(plugin().plural("hint.events", events))
                    return parts
                  }
                  const toggle = () => {
                    if (!canToggle()) return
                    const region = timelineRegionElement
                    if (!region) {
                      props.onToggleMission?.(segment.summary.id)
                      return
                    }
                    // Anchor whatever the human is actually looking at: the
                    // toggled head when it is in view, otherwise the first head
                    // at or below the viewport. Expanding or collapsing a row
                    // above the viewport must not move the visible rows.
                    const regionBox = region.getBoundingClientRect()
                    const own = region.querySelector<HTMLElement>(
                      `[data-mission-id="${segment.summary.id}"] .orca-all-head`,
                    )
                    const heads = [
                      ...region.querySelectorAll<HTMLElement>(
                        ".orca-all-segment .orca-all-head",
                      ),
                    ]
                    const ownBox = own?.getBoundingClientRect()
                    const anchor =
                      ownBox &&
                      ownBox.top >= regionBox.top &&
                      ownBox.bottom <= regionBox.bottom
                        ? own
                        : (heads.find(
                            (head) => head.getBoundingClientRect().top >= regionBox.top,
                          ) ?? own)
                    const anchorID = anchor
                      ?.closest<HTMLElement>("[data-mission-id]")
                      ?.dataset.missionId
                    const before = anchor?.getBoundingClientRect().top
                    suppressFollow()
                    props.onToggleMission?.(segment.summary.id)
                    if (region && anchorID !== undefined && before !== undefined) {
                      queueMicrotask(() => {
                        const next = region.querySelector<HTMLElement>(
                          `[data-mission-id="${anchorID}"] .orca-all-head`,
                        )
                        if (next) {
                          const delta = next.getBoundingClientRect().top - before
                          if (Math.abs(delta) > 0.5) region.scrollTop += delta
                          rememberScroll()
                        }
                        releaseFollowAfterAnchor()
                      })
                    } else {
                      releaseFollowAfterAnchor()
                    }
                  }
                  const headMeta = () => meta(!segment.expanded)
                  const headContent = () => (
                    <>
                      <span class="orca-all-goal">{segment.summary.goal}</span>
                      <Show when={segment.lane > 0 || segment.overflow}>
                        <span class="orca-all-lane-chip" aria-hidden="true">
                          {segment.overflow
                            ? `+${allModel().overflowCount}`
                            : `${copy(plugin(), "all.lane", "lane")} ${segment.lane + 1}`}
                        </span>
                      </Show>
                      <Show when={canToggle()}>
                        <span class="orca-all-chevron" aria-hidden="true">
                          {segment.expanded ? "⌃" : "⌄"}
                        </span>
                      </Show>
                      <span class="orca-all-meta" title={meta(false)}>
                        {headMeta()}
                      </span>
                    </>
                  )
                  const collapsedPresentation = () => {
                    const value = outcome()
                    if (value === "verified") {
                      return { tone: "success", glyph: "✓", label: verdictLabel(value, plugin()) }
                    }
                    if (value === "reviewed") {
                      return { tone: "review", glyph: "◎", label: verdictLabel(value, plugin()) }
                    }
                    if (value === "unverified") {
                      return { tone: "warning", glyph: "?", label: verdictLabel(value, plugin()) }
                    }
                    if (value === "failed" || segment.summary.state === "failed") {
                      return {
                        tone: "danger",
                        glyph: "×",
                        label: verdictLabel(value ?? "failed", plugin()),
                      }
                    }
                    if (segment.summary.state === "running") {
                      return {
                        tone: "progress",
                        glyph: "•",
                        label: plugin().t("state.running"),
                      }
                    }
                    return {
                      tone: "muted",
                      glyph: "?",
                      label: plugin().t("verdict.unknown"),
                    }
                  }
                  const collapsedStubSpans = () => {
                    const current = allLayout()
                    const start = current.mainX + current.nodeSize / 2
                    const target = current.laneX[segment.lane]! - 3.5
                    if (segment.lane === 0) {
                      return [{ left: start, width: Math.max(0, target - start) }]
                    }
                    // A parallel mission's branch crosses the shared workers
                    // band. Leave a visible gap under the track instead of a
                    // line through it, so it reads as passing behind the band.
                    const gapStart = current.workerLaneLeft - 3
                    const gapEnd = current.workerLaneRight + 3
                    return [
                      ...(gapStart > start
                        ? [{ left: start, width: Math.max(0, gapStart - start) }]
                        : []),
                      ...(target > gapEnd
                        ? [{ left: gapEnd, width: Math.max(0, target - gapEnd) }]
                        : []),
                    ]
                  }
                  return (
                    <li
                      class="orca-all-segment"
                      data-expanded={segment.expanded ? "true" : undefined}
                      data-overflow={segment.overflow ? "true" : undefined}
                      data-lane={segment.lane}
                      data-state={segment.summary.state}
                      data-mission-id={segment.summary.id}
                    >
                      <Show when={!segment.expanded}>
                        <div class="orca-all-collapsed" aria-hidden="true">
                          <For each={collapsedStubSpans()}>
                            {(span) => (
                              <span
                                class="orca-all-stub"
                                style={{
                                  left: `${span.left}px`,
                                  width: `${span.width}px`,
                                }}
                              />
                            )}
                          </For>
                          <span
                            class="orca-all-branch-dot"
                            style={{ left: `${allLayout().laneX[segment.lane]}px` }}
                          />
                          <span
                            class="orca-main-node orca-all-final-node"
                            title={collapsedPresentation().label}
                            data-kind="final"
                            data-outcome={outcome() ?? segment.summary.state}
                            data-tone={collapsedPresentation().tone}
                            style={{
                              top: "50%",
                              left: `${allLayout().mainX - allLayout().nodeSize / 2}px`,
                              width: `${allLayout().nodeSize}px`,
                              height: `${allLayout().nodeSize}px`,
                            }}
                          >
                            {collapsedPresentation().glyph}
                          </span>
                        </div>
                      </Show>
                      <Show
                        when={canToggle()}
                        fallback={
                          <div
                            class="orca-all-head orca-all-head-static"
                            role="heading"
                            aria-level={3}
                            aria-controls={segment.expanded ? detailID() : undefined}
                            aria-label={headLabel()}
                            title={segment.summary.goal}
                            style={{
                              "margin-left": `${allLayout().labelLeft}px`,
                              width: `calc(100% - ${allLayout().labelLeft}px)`,
                            }}
                          >
                            {headContent()}
                          </div>
                        }
                      >
                        <button
                          type="button"
                          class="orca-all-head"
                          aria-expanded={segment.expanded}
                          aria-controls={segment.expanded ? detailID() : undefined}
                          aria-label={headLabel()}
                          title={`${segment.summary.goal}
${meta(false)}
${copy(
                            plugin(),
                            segment.expanded ? "all.collapse" : "all.expand",
                            segment.expanded ? "Collapse mission" : "Expand mission",
                          )}`}
                          style={{
                            "margin-left": `${allLayout().labelLeft}px`,
                            width: `calc(100% - ${allLayout().labelLeft}px)`,
                          }}
                          onClick={toggle}
                        >
                          {headContent()}
                        </button>
                      </Show>
                      <Show when={segment.expanded}>
                        <div
                          class="orca-all-detail"
                          id={detailID()}
                          aria-busy={entry()?.loading ? "true" : undefined}
                        >
                          <Show
                            when={entry()?.detail}
                            fallback={
                              <div
                                class="orca-all-placeholder"
                                style={{
                                  "min-height": `${EXPANDED_MIN_PX}px`,
                                  "margin-left": `${allLayout().labelLeft}px`,
                                }}
                                data-error={entry()?.error ? "true" : undefined}
                              >
                                <Show
                                  when={entry()?.error}
                                  fallback={
                                    <span>{plugin().t("status.loading")}</span>
                                  }
                                >
                                  <span>{entry()!.error}</span>
                                </Show>
                              </div>
                            }
                          >
                            {(detail) => (
                              <>
                                <AllMissionRails
                                  segment={{
                                    ...segment,
                                    detail: detail(),
                                    timeline: segment.timeline,
                                  }}
                                  layout={allLayout()}
                                  plugin={plugin()}
                                  now={props.now}
                                  onOpenSession={props.onOpenSession}
                                />
                                <Show when={entry()?.error}>
                                  <p
                                    class="orca-all-stale"
                                    data-tone="attention"
                                    title={entry()!.error}
                                    style={{ "margin-left": `${allLayout().labelLeft}px` }}
                                  >
                                    {copy(
                                      plugin(),
                                      "all.stale",
                                      "Showing the last loaded detail",
                                    )}
                                    {": "}
                                    {entry()!.error}
                                  </p>
                                </Show>
                                <Show when={hintParts().length > 0}>
                                  <p
                                    class="orca-hint orca-hints"
                                    title={hintParts().join(" · ")}
                                    style={{ "margin-left": `${allLayout().labelLeft}px` }}
                                  >
                                    {hintParts().join(" · ")}
                                  </p>
                                </Show>
                              </>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </li>
                  )
                }}
              </For>
              <li class="orca-all-now-row" aria-hidden="true">
                <span class="orca-now orca-all-now">
                  <span class="orca-now-label">{plugin().t("now")}</span>
                </span>
              </li>
              </ol>
            </div>
          </div>
          <Show when={!allFollowing()}>
            <button
              type="button"
              class="orca-jump"
              onClick={jumpToNow}
              title={copy(plugin(), "all.jump", "Jump to now")}
            >
              {copy(plugin(), "all.jump", "Jump to now")}
            </button>
          </Show>
        </section>
      </Show>

      <Show when={view() === "mission" ? selectedSummary() : undefined}>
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
                                  <li class="orca-event-row" data-kind={event.kind} style={{ top: `${event.y}px` }}>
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
  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        // A render, effect or controller failure must never leave the host
        // with a blank pane: name the error, keep it in the console, and offer
        // a retry that remounts the body from fresh state.
        console.error("Orca Run panel failed", error)
        const message = error instanceof Error ? error.message : String(error)
        return (
          <div class="orca-crash" role="alert">
            <p class="orca-crash-title">Orca Run hit an error</p>
            <p class="orca-crash-text">{message}</p>
            <button type="button" class="orca-crash-retry" onClick={reset}>
              Retry
            </button>
          </div>
        )
      }}
    >
      <RunPanelBody session={props.session} />
    </ErrorBoundary>
  )
}

/** The host-bound body; kept separate so the boundary can remount it on Retry. */
function RunPanelBody(props: { session: MountedSession }) {
  const plugin = usePlugin()
  const panelVisible = usePanelVisible()
  const [state, setState] = createSignal<RunPanelState>({
    missions: [],
    missionsTruncated: false,
    partial: false,
    error: "",
    loading: true,
    view: "all",
    detailLoading: false,
    detailPartial: false,
    detailError: "",
    details: {},
    expandedMissionIDs: [],
    facts: {},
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
    initialView: "all",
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

  // The live now marker only ticks while a shown mission is actually running.
  createEffect(() => {
    const detail = state().detail
    const running =
      detail?.state === "running" ||
      Object.values(state().details).some((entry) => entry.detail?.state === "running")
    if (!running) return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 15_000)
    onCleanup(() => clearInterval(tick))
  })
  onCleanup(() => controller.dispose())

  const openSession = (sessionID: string) => {
    if (!sessionID) return
    // Only ids present in the current, already-cleared target may open a tab.
    const known = [state().detail, ...Object.values(state().details).map((entry) => entry.detail)]
      .filter((detail): detail is MissionTimeline => detail !== undefined)
      .some(
        (detail) =>
          detail.coordinatorSessionID === sessionID ||
          detail.runs.some((run) =>
            run.orders.some((order) => order.childSessionID === sessionID),
          ),
      )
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
      view={state().view}
      selectedMissionID={state().selectedMissionID}
      sessionID={props.session.id}
      detail={state().detail}
      detailLoading={state().detailLoading}
      detailPartial={state().detailPartial}
      detailError={state().detailError}
      details={state().details}
      expandedMissionIDs={state().expandedMissionIDs}
      facts={state().facts}
      onSelectMission={(id) => controller.select(id)}
      onSelectAll={() => controller.selectAll()}
      onToggleMission={(id) => controller.toggleMission(id)}
      onRetry={() => void controller.refresh()}
      onOpenSession={openSession}
    />
  )
}
