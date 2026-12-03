import {
  For,
  Index,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type JSX,
} from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type { MissionTimeline } from "./contract.ts"
import { createRunController, type RunClient } from "./controller.ts"
import {
  formatCoordinatorCost,
  formatDuration,
  formatMissionTotalCost,
  formatOrderCost,
  formatOrderCostLabel,
  formatUsage,
  truncateMiddle,
} from "./format.ts"
import {
  EVENT_ROW_GAP,
  buildTimeline,
  canOpenWorker,
  laneRailX,
  overflowBadgeLeft,
  overflowBadgeWidth,
  pickMission,
  pickPinnedMission,
  timelineLayout,
  wakeupConnector,
  workerBarLeft,
  workerOutcome,
  type LaneHeader,
  type TimelineEvent,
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
  missions: readonly MissionTimeline[]
  missionsTruncated?: boolean
  partial?: boolean
  loading: boolean
  error: string
  now: number
  selectedMissionID?: string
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
  const base =
    header.model.kind === "mixed"
      ? plugin.t("model.mixed")
      : header.model.name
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

export function MissionPanelView(props: MissionPanelContentProps) {
  const plugin = () => props.plugin
  const UiIcon = (iconProps: Parameters<PanelUi["Icon"]>[0]) => props.plugin.ui.Icon(iconProps)
  const UiLoader = (loaderProps: Parameters<PanelUi["Loader"]>[0]) => props.plugin.ui.Loader(loaderProps)
  const UiButton = (buttonProps: Parameters<PanelUi["Button"]>[0]) => props.plugin.ui.Button(buttonProps)
  const selected = createMemo(() => pickMission(props.missions, props.selectedMissionID))
  // The model only rebuilds when the mission changes. The live now marker is a
  // separate position calculated from the model's scale, so the 15s tick never
  // recreates event or worker rows.
  const context = createMemo(() => {
    const mission = selected()
    if (!mission) return undefined
    const orders = new Map<string, TimelineWorkerBar>()
    const timeline = buildTimeline(mission, { now: mission.updatedAt })
    for (const bar of timeline.bars) orders.set(bar.orderID, bar)
    const decisions = new Map(mission.decisions.map((decision) => [decision.id, decision]))
    return { mission, timeline, orders, decisions }
  })
  const liveNowY = createMemo(() => {
    const current = context()
    if (!current || current.mission.state !== "running") return undefined
    return Math.max(
      current.timeline.scale.toY(props.now),
      current.timeline.lastEventY + EVENT_ROW_GAP,
    )
  })
  const timelineHeight = createMemo(() => {
    const current = context()
    if (!current) return 0
    const nowY = liveNowY()
    return Math.max(current.timeline.height, nowY === undefined ? 0 : nowY + 18)
  })
  // The rail gutter is derived from the real panel width: a 20px pitch floor in
  // the sidebar and a 34px cap that uses the room of a wide panel.
  const [measuredWidth, setMeasuredWidth] = createSignal(0)
  let timelineObserver: ResizeObserver | undefined
  // A ref callback observes the timeline whenever it mounts, not only on the
  // first render: the panel often mounts empty and receives missions later.
  const observeTimeline = (element: HTMLDivElement | undefined) => {
    timelineObserver?.disconnect()
    timelineObserver = undefined
    if (!element) return
    const update = () => setMeasuredWidth(element.clientWidth)
    update()
    timelineObserver = new ResizeObserver(update)
    timelineObserver.observe(element)
  }
  onCleanup(() => timelineObserver?.disconnect())
  const layout = createMemo(() => {
    const current = context()
    return timelineLayout(measuredWidth() || 260, current?.timeline.columns ?? 0)
  })
  const labelLeft = createMemo(() => layout().labelLeft)
  /** A returned event sits on the sub-column of its own bar, not always column 0. */
  const eventNodeCenter = (event: TimelineEvent): number => {
    if (event.lane !== "workers") return laneRailX(layout(), event.lane)
    const bar = event.orderID ? context()?.orders.get(event.orderID) : undefined
    return workerBarLeft(layout(), bar?.column ?? 0) + layout().barWidth / 2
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

  const openWorker = (bar: TimelineWorkerBar) => {
    if (canOpenWorker(bar)) props.onOpenSession(bar.childSessionID!)
  }

  const eventLabel = (event: TimelineEvent): JSX.Element => {
    const current = context()
    if (!current) return null
    const p = plugin()
    switch (event.kind) {
      case "delegated":
        return <span class="orca-event-text">{p.t("event.delegated")}</span>
      case "dispatched":
        return <span class="orca-event-text">{dispatchLabel(event, p)}</span>
      case "returned": {
        const bar = event.orderID ? current.orders.get(event.orderID) : undefined
        return (
          <span class="orca-event-text" title={bar?.goal}>
            {p.t("event.returned")}
            <Show when={bar}>
              <span class="orca-event-detail"> · {bar!.goal}</span>
            </Show>
          </span>
        )
      }
      case "verify": {
        if (event.fanout) {
          const label =
            (measuredWidth() || 260) < 300
              ? p.t("event.fanoutShort")
              : p.t("event.fanout")
          return (
            <span class="orca-event-text">
              {label}
              <Show when={event.verdict !== undefined}>
                <span class="orca-event-detail"> · {verdictLabel(event.verdict, p)}</span>
              </Show>
            </span>
          )
        }
        return (
          <span class="orca-event-text">
            {p.t("event.verify")}
            <span class="orca-event-detail"> · {verdictLabel(event.verdict, p)}</span>
          </span>
        )
      }
      case "decision-asked": {
        const decision = event.decisionID ? current.decisions.get(event.decisionID) : undefined
        return (
          <span class="orca-event-text" title={decision?.question}>
            {p.t("event.decisionAsked")}
            <Show when={decision}>
              <span class="orca-event-detail"> · {decision!.question}</span>
            </Show>
          </span>
        )
      }
      case "decision-answered":
        return <span class="orca-event-text">{p.t("event.decisionAnswered")}</span>
      case "resumed":
        return <span class="orca-event-text">{p.t("event.resumed")}</span>
      case "stalled":
        return <span class="orca-event-text">{p.t("event.stalled")}</span>
      case "failed":
        return <span class="orca-event-text">{p.t("event.failed")}</span>
      case "final":
        return (
          <span class="orca-event-text">
            {p.t("event.final")}
            <span class="orca-event-detail"> · {verdictLabel(event.outcome, p)}</span>
          </span>
        )
    }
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

  const allUsage = (usage: ReturnType<typeof formatUsage>, p: PanelPlugin, parts: string[]) => {
    if (!usage) return
    if (usage.input !== undefined) parts.push(`${p.t("tokens.in")} ${usage.input}`)
    if (usage.output !== undefined) parts.push(`${p.t("tokens.out")} ${usage.output}`)
    if (usage.reasoning !== undefined) parts.push(`${p.t("tokens.reasoning")} ${usage.reasoning}`)
    if (usage.cacheRead !== undefined) parts.push(`${p.t("tokens.cached")} ${usage.cacheRead}`)
    if (usage.cacheWrite !== undefined) parts.push(`${p.t("tokens.cacheWrite")} ${usage.cacheWrite}`)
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
      role="region"
      aria-label={plugin().t("panel.title")}
      aria-busy={props.loading}
    >
      <header class="orca-header">
        <h1 class="orca-title">{plugin().t("panel.title")}</h1>
        <span class="orca-header-spacer" />
        <Show when={props.loading && props.missions.length > 0}>
          <UiLoader size="small" class="orca-refreshing" />
        </Show>
      </header>

      <Show when={props.error}>
        <div class="orca-error" role="alert">
          <UiIcon name="circle-exclamation" size="small" />
          <span class="orca-error-text">{props.error}</span>
          <UiButton variant="neutral" size="small" busy={props.loading} onClick={props.onRetry}>
            {plugin().t("retry")}
          </UiButton>
        </div>
      </Show>

      <Show when={props.loading && props.missions.length === 0 && !props.error}>
        <div class="orca-loading" role="status">
          <UiLoader size="small" />
          <span>{plugin().t("status.loading")}</span>
        </div>
      </Show>

      <Show when={!props.loading && !props.error && props.missions.length === 0}>
        <div class="orca-empty">
          <UiIcon name="sessions-stack" size="large" />
          <p class="orca-empty-title">{plugin().t("empty.title")}</p>
          <p class="orca-empty-body">{plugin().t("empty.body")}</p>
        </div>
      </Show>

      <Show when={props.missions.length > 0}>
        <section class="orca-missions" aria-labelledby="orca-missions-title">
          <div class="orca-section-head">
            <h2 class="orca-section-title" id="orca-missions-title">
              {plugin().t("missions.title")}
            </h2>
            <span class="orca-section-count">{props.missions.length}</span>
            <span class="orca-section-rule" />
          </div>
          <ul class="orca-mission-list">
            <Index each={props.missions}>
              {(mission) => {
                const status = () => missionStatus(mission().state)
                const cost = () => formatMissionTotalCost(mission().total, (key, params) => plugin().t(key, params))
                return (
                  <li>
                    <button
                      type="button"
                      class="orca-mission"
                      aria-pressed={selected()?.id === mission().id}
                      title={mission().goal}
                      onClick={() => props.onSelectMission(mission().id)}
                    >
                      <span class="orca-mission-state" data-tone={status().tone}>
                        <span class="orca-glyph" aria-hidden="true">
                          {status().glyph}
                        </span>
                        <span>{plugin().t(status().key)}</span>
                      </span>
                      <span class="orca-mission-goal">{mission().goal}</span>
                      <span class="orca-mission-cost" title={cost()}>
                        {cost()}
                      </span>
                    </button>
                  </li>
                )
              }}
            </Index>
          </ul>
        </section>
      </Show>

      <Show when={context()}>
        {(current) => {
          const mission = () => current().mission
          const timeline = () => current().timeline
          const cost = () => formatMissionTotalCost(mission().total, (key, params) => plugin().t(key, params))
          const worktree = () =>
            mission().isolation === "worktree" ? mission().worktree : undefined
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
            formatCoordinatorCost(mission().coordinator, (key, params) => plugin().t(key, params))
          const hintParts = () => {
            const parts: string[] = []
            if (mission().decisionsTruncated) parts.push(plugin().t("hint.decisions"))
            if (mission().runs.some((run) => run.ordersTruncated)) parts.push(plugin().t("hint.orders"))
            if (mission().runsTruncated) parts.push(plugin().t("hint.runs"))
            if (props.missionsTruncated) parts.push(plugin().t("hint.missions"))
            if (mission().partial || props.partial) parts.push(plugin().t("hint.partial"))
            if (timeline().eventsTruncated > 0) {
              parts.push(plugin().plural("hint.events", timeline().eventsTruncated))
            }
            return parts
          }
          return (
            <section class="orca-detail" aria-label={plugin().t("mission.aria", { goal: mission().goal })}>
              <div class="orca-mission-head">
                <span class="orca-mission-state" data-tone={missionStatus(mission().state).tone}>
                  <span class="orca-glyph" aria-hidden="true">
                    {missionStatus(mission().state).glyph}
                  </span>
                  <span>{plugin().t(missionStatus(mission().state).key)}</span>
                </span>
                <span class="orca-mission-cost" title={cost()}>
                  {cost()}
                </span>
              </div>
              <p class="orca-goal">{mission().goal}</p>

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

              <Show when={mission().coordinator}>
                <p class="orca-coordinator-cost" title={coordinatorCost()} aria-label={coordinatorCost()}>
                  <span class="orca-coordinator-label">{plugin().t("cost.coordinator")}</span>
                  <span class="orca-coordinator-value">{coordinatorCost()}</span>
                </p>
              </Show>

              <Show when={timeline().bars.length > 0}>
                <details class="orca-workers">
                  <summary>
                    <span class="orca-workers-summary">
                      {plugin().plural("workers", timeline().bars.length)}
                    </span>
                    <span class="orca-summary-hint">{plugin().t("workers.detail")}</span>
                    <span class="orca-disclosure-chevron" aria-hidden="true">⌄</span>
                  </summary>
                  <ul class="orca-worker-list">
                    <Index each={timeline().bars}>
                      {(barItem) => {
                        const bar = () => barItem()
                        const status = () => workerStatus(bar(), plugin())
                        return (
                          <li>
                            <Show
                              when={canOpenWorker(bar())}
                              fallback={
                                <div class="orca-worker" aria-disabled="true">
                                  <span class="orca-worker-goal">{bar().goal}</span>
                                  <span class="orca-worker-status" data-tone={status().tone}>
                                    {status().label}
                                  </span>
                                  <span class="orca-worker-meta">{workerMeta(bar()).join(" · ")}</span>
                                  <span class="orca-worker-unavailable">
                                    {plugin().t("session.unavailable")}
                                  </span>
                                </div>
                              }
                            >
                              <button
                                type="button"
                                class="orca-worker"
                                title={`${bar().goal}\n${plugin().t("openChild")}`}
                                onClick={() => openWorker(bar())}
                              >
                                <span class="orca-worker-goal">{bar().goal}</span>
                                <span class="orca-worker-status" data-tone={status().tone}>
                                  {status().label}
                                </span>
                                <span class="orca-worker-meta">{workerMeta(bar()).join(" · ")}</span>
                              </button>
                            </Show>
                          </li>
                        )
                      }}
                    </Index>
                  </ul>
                  <Show when={timeline().overflowCount > 0}>
                    <p class="orca-hint">
                      {plugin().plural("workers.overflowHint", timeline().overflowCount)}
                    </p>
                  </Show>
                </details>
              </Show>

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
                      const current = layout()
                      const x = laneRailX(current, header().lane)
                      return {
                        top: `${index * 24}px`,
                        left: `${x - 5}px`,
                        "max-width": `${Math.max(48, (measuredWidth() || 260) - x + 5 - 4)}px`,
                      }
                    }
                    const content = () => (
                      <>
                        <span class="orca-lane-swatch" data-lane={header().lane} aria-hidden="true" />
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
                          onClick={() => props.onOpenSession(mission().coordinatorSessionID)}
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
                ref={(element) => {
                  observeTimeline(element)
                }}
                style={{ height: `${timelineHeight()}px` }}
                role="group"
                aria-label={plugin().t("timeline.aria")}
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
                <button
                  type="button"
                  class="orca-rail-hit"
                  tabIndex={-1}
                  style={{
                    left: `${layout().coordinatorX - 10}px`,
                    width: "20px",
                  }}
                  aria-label={`${plugin().t("openCoordinator")} · ${plugin().t("lane.coordinator")} · ${laneModelText(
                    timeline().headers.find((header) => header.lane === "coordinator")!,
                    plugin(),
                  )}`}
                  onClick={() => props.onOpenSession(mission().coordinatorSessionID)}
                />

                <For each={timeline().waits}>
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
                  <Index each={timeline().events}>
                    {(eventItem) => {
                      const event = () => eventItem()
                      const link = () => eventLink(event())
                      const wake = () => wakeupConnector(layout())
                      return (
                        <li class="orca-event-row" style={{ top: `${event().y}px` }}>
                          <Show when={event().wakeup}>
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
                              data-kind={event().kind}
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
                            data-lane={event().lane}
                            data-tone={eventTone(event())}
                            style={{
                              left: `${eventNodeLeft(event())}px`,
                              width: `${layout().nodeSize}px`,
                              height: `${layout().nodeSize}px`,
                            }}
                            aria-hidden="true"
                          >
                            {eventMark(event())}
                          </span>
                          <span class="orca-sr-only">{plugin().t(`lane.${event().lane}`)}: </span>
                          <span
                            class="orca-event"
                            data-tone={eventTone(event())}
                            data-lane={event().lane}
                            style={{ left: `${labelLeft()}px` }}
                          >
                            {eventLabel(event())}
                          </span>
                          <Show when={event().wakeup}>
                            <span class="orca-sr-only">
                              {" "}
                              · {plugin().t("event.wakesMain")}
                            </span>
                          </Show>
                        </li>
                      )
                    }}
                  </Index>
                </ol>

                <Index each={timeline().bars}>
                  {(barItem) => {
                    const bar = () => barItem()
                    const status = () => workerStatus(bar(), plugin())
                    return (
                      <button
                        type="button"
                        class="orca-bar"
                        tabIndex={-1}
                        aria-hidden="true"
                        data-tone={status().tone}
                        data-status={bar().status}
                        data-overflow={bar().overflow ? "true" : undefined}
                        style={{
                          top: `${bar().startY}px`,
                          height: `${Math.max(3, bar().endY - bar().startY)}px`,
                          left: `${workerBarLeft(layout(), bar().column)}px`,
                          width: `${layout().barWidth}px`,
                        }}
                        disabled={!canOpenWorker(bar())}
                        title={barTitle(bar())}
                        onClick={() => openWorker(bar())}
                      />
                    )
                  }}
                </Index>

                <Show when={timeline().overflowCount > 0}>
                  <span
                    class="orca-overflow"
                    role="img"
                    aria-label={plugin().plural("workers.overflowHint", timeline().overflowCount)}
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
                  <For each={timeline().waits}>
                    {(wait) => <li>{waitLabel(wait, plugin())}</li>}
                  </For>
                  <Show when={liveNowY() !== undefined}>
                    <li>{plugin().t("now")}</li>
                  </Show>
                </ul>
              </div>

              <Show when={hintParts().length > 0}>
                <p class="orca-hint">{hintParts().join(" · ")}</p>
              </Show>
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
  return (
    <MissionPanelView
      {...props}
      plugin={plugin as unknown as PanelPlugin}
    />
  )
}

/**
 * The desktop Orca Run panel: this chat's missions, the selected mission as a
 * three-rail timeline, and native child/coordinator session navigation. The
 * chat report stays the source of truth on mobile.
 */
export function RunPanel(props: { session: MountedSession }) {
  const plugin = usePlugin()
  const [missions, setMissions] = createSignal<MissionTimeline[]>([])
  const [missionsTruncated, setMissionsTruncated] = createSignal(false)
  const [partial, setPartial] = createSignal(false)
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [selected, setSelected] = createSignal<string | undefined>()
  const [pinned, setPinned] = createSignal<string | undefined>()
  const [now, setNow] = createSignal(Date.now())

  // Read the session's daemon each time: the desktop can be talking to a remote server.
  const currentSession = () => {
    const session = props.session
    return { id: session.id, client: session.server.client as unknown as RunClient }
  }

  const controller = createRunController({
    getSession: currentSession,
    onChange: (state) => {
      setMissions(state.missions)
      setMissionsTruncated(state.missionsTruncated)
      setPartial(state.partial)
      setError(state.error)
      setLoading(state.loading)
    },
  })

  // A target change is a new world: clear the explicit and pinned selection
  // immediately, before a stale mission id can be clicked under the new server.
  let lastTargetID: string | undefined
  let lastTargetClient: unknown
  createEffect(() => {
    const sessionID = props.session.id
    const client = props.session.server.client
    if (lastTargetID !== undefined && (lastTargetID !== sessionID || lastTargetClient !== client)) {
      setSelected(undefined)
      setPinned(undefined)
    }
    lastTargetID = sessionID
    lastTargetClient = client
  })

  // Follow the mounted session's own server. Reading props.session and its
  // client here keeps the effect reactive, so a restarted or re-authenticated
  // daemon re-subscribes and refetches.
  createEffect(() => controller.sync())

  // Pin the default once. A newly started mission appears in the list but does
  // not steal the view until the pinned mission disappears or the user picks.
  createEffect(() => {
    const list = missions()
    const current = pinned()
    if (current && list.some((mission) => mission.id === current)) return
    setPinned(pickMission(list)?.id)
  })

  // The live now marker only ticks while the shown mission is actually running.
  createEffect(() => {
    const current = pickPinnedMission(missions(), pinned(), selected())
    if (current?.state !== "running") return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 15_000)
    onCleanup(() => clearInterval(tick))
  })
  onCleanup(() => controller.dispose())

  const selectedMissionID = () => {
    const explicit = selected()
    if (explicit && missions().some((mission) => mission.id === explicit)) return explicit
    const current = pinned()
    if (current && missions().some((mission) => mission.id === current)) return current
    return pickMission(missions())?.id
  }

  const openSession = (sessionID: string) => {
    if (!sessionID) return
    // Only ids present in the current, already-cleared target may open a tab.
    const known = missions().some(
      (mission) =>
        mission.coordinatorSessionID === sessionID ||
        mission.runs.some((run) => run.orders.some((order) => order.childSessionID === sessionID)),
    )
    if (!known) return
    plugin.tabs.open({ server: props.session.server.id, id: sessionID }, { focus: true })
  }

  return (
    <RunPanelContent
      missions={missions()}
      missionsTruncated={missionsTruncated()}
      partial={partial()}
      loading={loading()}
      error={error()}
      now={now()}
      selectedMissionID={selectedMissionID()}
      onSelectMission={setSelected}
      onRetry={() => void controller.refresh()}
      onOpenSession={openSession}
    />
  )
}
