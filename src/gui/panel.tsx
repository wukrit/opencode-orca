import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { createRunController, createDiagnosticActions, type RunClient } from "./controller.ts"
import type { OrderView, RunView } from "../orca/types.ts"

/** Human labels for the ledger's stages; the panel never shows an internal stage name. */
const stageLabels: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  // A child finished its turn, but nothing has verified the work yet.
  returned: "Unverified",
  verifying: "Verifying",
  verified: "Verified",
  failed: "Failed",
  "needs-input": "Needs input",
}

export function stageLabel(stage: string): string {
  return stageLabels[stage] ?? stage
}

export type StatusTone = "attention" | "warning" | "progress" | "success" | "muted"

/** One short, readable state for a subagent. The label is never color-only. */
export interface StatusView {
  label: string
  tone: StatusTone
}

/** The stage of one subagent, with stale work called out before its old stage. */
export function subagentStatus(order: OrderView): StatusView {
  if (order.stale) return { label: "Stale", tone: "attention" }
  switch (order.stage) {
    case "failed":
      return { label: "Failed", tone: "attention" }
    case "needs-input":
      return { label: "Needs input", tone: "warning" }
    case "returned":
      return { label: "Unverified", tone: "warning" }
    case "verified":
      return { label: "Verified", tone: "success" }
    case "running":
    case "verifying":
      return { label: stageLabel(order.stage), tone: "progress" }
    case "queued":
      return { label: "Queued", tone: "muted" }
    default:
      return { label: stageLabel(order.stage), tone: "muted" }
  }
}

/** One subagent row, carrying enough run context to open the right native child session. */
export interface SubagentRow {
  key: string
  runID: string
  runUpdatedAt: number
  order: OrderView
}

export interface PanelRows {
  /** Subagents whose stage is actually `running`; nothing parent-side or waiting. */
  running: SubagentRow[]
  /** Everything not running and not queued, each with its own honest stage. */
  recent: SubagentRow[]
  /** Queued work is surfaced as a compact pending count, not as running. */
  queued: SubagentRow[]
  total: number
}

function returnedAt(row: SubagentRow): number | undefined {
  const at = row.order.returnedAt
  return typeof at === "number" && Number.isFinite(at) ? at : undefined
}

/**
 * Recent history is ordered by the child's actual return time when it has one, newest first.
 * Rows without a return time fall back to their run's update time, then stable ids.
 */
function compareRecent(left: SubagentRow, right: SubagentRow): number {
  const leftReturned = returnedAt(left)
  const rightReturned = returnedAt(right)
  if (leftReturned !== undefined && rightReturned !== undefined && leftReturned !== rightReturned) {
    return rightReturned - leftReturned
  }
  if (leftReturned !== undefined && rightReturned === undefined) return -1
  if (leftReturned === undefined && rightReturned !== undefined) return 1

  const leftAt = Number.isFinite(left.runUpdatedAt) ? left.runUpdatedAt : 0
  const rightAt = Number.isFinite(right.runUpdatedAt) ? right.runUpdatedAt : 0
  if (leftAt !== rightAt) return rightAt - leftAt

  const byRun = left.runID.localeCompare(right.runID)
  if (byRun !== 0) return byRun
  return left.order.id.localeCompare(right.order.id)
}

/**
 * Flatten every run into subagent rows. Runs are newest first, then each run's orders keep their
 * ledger order. Running is only `stage === "running"`; queued is counted separately; every other
 * stage stays in Recent with its honest status.
 */
export function panelRows(runs: readonly RunView[]): PanelRows {
  const running: SubagentRow[] = []
  const recent: SubagentRow[] = []
  const queued: SubagentRow[] = []
  const sorted = [...runs].sort((left, right) => {
    const leftAt = Number.isFinite(left.updatedAt) ? left.updatedAt : 0
    const rightAt = Number.isFinite(right.updatedAt) ? right.updatedAt : 0
    return rightAt - leftAt || left.id.localeCompare(right.id)
  })

  for (const run of sorted) {
    for (const order of run.orders) {
      const row: SubagentRow = {
        key: `${run.id}:${order.id}`,
        runID: run.id,
        runUpdatedAt: run.updatedAt,
        order,
      }
      if (order.stage === "running") running.push(row)
      else if (order.stage === "queued") queued.push(row)
      else recent.push(row)
    }
  }

  recent.sort(compareRecent)
  return { running, recent, queued, total: running.length + recent.length + queued.length }
}

/** High-level needs-input count: stages waiting on the user plus open decisions. */
export function needsInputCount(runs: readonly RunView[]): number {
  let count = 0
  for (const run of runs) {
    count += run.orders.filter((order) => order.stage === "needs-input").length
    count += run.decisions.filter((decision) => decision.status === "open").length
  }
  return count
}

/** Optional per-subagent metadata the backend view may carry; absent values stay absent. */
export interface SubagentMeta {
  model?: string
  tokens?: number
}

export function subagentMeta(order: OrderView): SubagentMeta {
  const model = typeof order.model === "string" && order.model.trim() !== "" ? order.model : undefined
  const tokens =
    typeof order.tokens === "number" && Number.isFinite(order.tokens) && order.tokens >= 0
      ? order.tokens
      : undefined
  return {
    ...(model !== undefined ? { model } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  }
}

/** A compact model name; the provider prefix is kept only in the row's tooltip. */
export function shortModel(model?: string): string | undefined {
  const value = model?.trim()
  if (!value) return undefined
  return value.split("/").filter(Boolean).at(-1) ?? value
}

function trimFraction(value: string): string {
  return value.replace(/\.0$/, "")
}

/** A compact token count. Undefined is not zero and never renders as one. */
export function formatTokens(tokens?: number): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return undefined
  const value = Math.round(tokens)
  let count: string
  if (value >= 999_500) count = `${trimFraction((value / 1_000_000).toFixed(1))}M`
  else if (value >= 9_950) count = `${Math.round(value / 1_000)}k`
  else if (value >= 1_000) count = `${trimFraction((value / 1_000).toFixed(1))}k`
  else count = String(value)
  return `${count} ${value === 1 ? "token" : "tokens"}`
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString()
}

interface Pluralizer {
  plural(key: string, count: number): string
}

function subagentSummary(plugin: Pluralizer, count: number): string {
  return plugin.plural("subagents", count)
}

export interface RunPanelContentProps {
  runs: readonly RunView[]
  loading: boolean
  error: string
  doctorBusy: boolean
  copyBusy: boolean
  onRetry(): void
  onDoctor(): void
  onCopyDiagnostics(): void
  onOpenChild(order: OrderView): void
}

/**
 * The Orca Run panel: one flat list of subagents across the session's runs. Active work and recent
 * history are separate; each row opens its native child session. Presentational, so a fixture can
 * render it with fixed data.
 */
export function RunPanelContent(props: RunPanelContentProps) {
  const plugin = usePlugin()
  const rows = createMemo(() => panelRows(props.runs))
  const needsInput = createMemo(() => needsInputCount(props.runs))

  const renderRow = (row: SubagentRow) => {
    const status = subagentStatus(row.order)
    const meta = subagentMeta(row.order)
    const model = shortModel(meta.model)
    const tokens = formatTokens(meta.tokens)
    const openable = row.order.childSessionID !== undefined
    const runLine = Number.isFinite(row.runUpdatedAt)
      ? `${row.runID} · ${formatTime(row.runUpdatedAt)}`
      : row.runID
    const title = [
      row.order.goal,
      runLine,
      openable ? plugin.t("openChild") : plugin.t("childUnavailable"),
    ].join("\n")

    return (
      <li class="orca-item">
        <button
          type="button"
          class="orca-row"
          disabled={!openable}
          title={title}
          onClick={() => {
            if (openable) props.onOpenChild(row.order)
          }}
        >
          <span class="orca-row-main">
            <span class="orca-row-head">
              <span class="orca-row-goal">{row.order.goal}</span>
              <span class="orca-row-status" data-tone={status.tone}>
                {status.label}
              </span>
            </span>
            <span class="orca-row-meta">
              <span class="orca-meta-item">{row.order.agent}</span>
              <span class="orca-meta-item" title={meta.model ?? plugin.t("modelUnknown")}>
                {model ?? plugin.t("modelUnknown")}
              </span>
              <span class="orca-meta-item" title={plugin.t("tokensDefinition")}>
                {tokens ?? plugin.t("tokensUnknown")}
              </span>
            </span>
          </span>
          <span class="orca-row-open" aria-hidden="true">
            <Show when={openable} fallback={<plugin.ui.Icon name="circle-ban-sign" size="small" />}>
              <plugin.ui.Icon name="arrow-up-right" size="small" />
            </Show>
          </span>
        </button>
      </li>
    )
  }

  return (
    <div class="orca-run" role="region" aria-label={plugin.t("panel.title")} aria-busy={props.loading}>
      <header class="orca-header">
        <h1 class="orca-title">{plugin.t("panel.title")}</h1>
        <Show when={rows().total > 0}>
          <span class="orca-count">{subagentSummary(plugin, rows().total)}</span>
        </Show>
        <span class="orca-header-spacer" />
        <Show when={props.loading && props.runs.length > 0}>
          <plugin.ui.Loader size="small" class="orca-refreshing" />
        </Show>
      </header>

      <Show when={props.error}>
        <div class="orca-error" role="alert">
          <plugin.ui.Icon name="circle-exclamation" size="small" />
          <span class="orca-error-text">{props.error}</span>
          <plugin.ui.Button variant="neutral" size="small" busy={props.loading} onClick={props.onRetry}>
            {plugin.t("retry")}
          </plugin.ui.Button>
        </div>
      </Show>

      <Show when={props.loading && props.runs.length === 0 && !props.error}>
        <div class="orca-loading" role="status">
          <plugin.ui.Loader size="small" />
          <span>{plugin.t("status.loading")}</span>
        </div>
      </Show>

      <Show when={!props.loading && !props.error && rows().total === 0}>
        <div class="orca-empty">
          <plugin.ui.Icon name="sessions-stack" size="large" />
          <p class="orca-empty-title">{plugin.t("empty.title")}</p>
          <p class="orca-empty-body">{plugin.t("empty.body")}</p>
        </div>
      </Show>

      <Show when={needsInput() > 0}>
        <p class="orca-needs" role="status">
          <plugin.ui.Icon name="circle-exclamation" size="small" />
          <span>{plugin.t("needsInput")}</span>
          <span class="orca-needs-count">{needsInput()}</span>
        </p>
      </Show>

      <Show when={rows().queued.length > 0}>
        <p class="orca-pending" role="status" title={rows().queued.map((row) => row.order.goal).join("\n")}>
          <plugin.ui.Icon name="clock" size="small" />
          <span>{plugin.plural("queued", rows().queued.length)}</span>
        </p>
      </Show>

      <Show when={rows().total > 0}>
        <section class="orca-section" aria-labelledby="orca-running">
          <div class="orca-section-head">
            <h2 class="orca-section-title" id="orca-running">
              {plugin.t("running")}
            </h2>
            <span class="orca-section-count">{rows().running.length}</span>
            <span class="orca-section-rule" />
          </div>
          <Show
            when={rows().running.length > 0}
            fallback={<p class="orca-section-empty">{plugin.t("running.empty")}</p>}
          >
            <ul class="orca-list">
              <For each={rows().running}>{(row) => renderRow(row)}</For>
            </ul>
          </Show>
        </section>

        <section class="orca-section" aria-labelledby="orca-recent">
          <div class="orca-section-head">
            <h2 class="orca-section-title" id="orca-recent">
              {plugin.t("recent")}
            </h2>
            <span class="orca-section-count">{rows().recent.length}</span>
            <span class="orca-section-rule" />
          </div>
          <Show
            when={rows().recent.length > 0}
            fallback={<p class="orca-section-empty">{plugin.t("recent.empty")}</p>}
          >
            <ul class="orca-list">
              <For each={rows().recent}>{(row) => renderRow(row)}</For>
            </ul>
          </Show>
        </section>
      </Show>

      <footer class="orca-footer">
        <details class="orca-diagnostics">
          <summary>
            <plugin.ui.Icon name="terminal" size="small" />
            <span>{plugin.t("details")}</span>
            <plugin.ui.Icon name="chevron-down" size="small" class="orca-summary-chevron" />
          </summary>
          <div class="orca-diagnostics-body">
            <p class="orca-hint">{plugin.t("diagnostics.hint")}</p>
            <div class="orca-actions">
              <plugin.ui.Button
                variant="neutral"
                size="small"
                icon="shield"
                busy={props.doctorBusy}
                onClick={props.onDoctor}
              >
                {plugin.t("doctor")}
              </plugin.ui.Button>
              <plugin.ui.Button
                variant="ghost"
                size="small"
                icon="copy"
                busy={props.copyBusy}
                onClick={props.onCopyDiagnostics}
              >
                {plugin.t("copyDiagnostics")}
              </plugin.ui.Button>
            </div>
          </div>
        </details>
      </footer>
    </div>
  )
}

/**
 * The desktop Orca Run panel's data wiring: the session's runs, one flat subagent list, native
 * child-session navigation, and secondary diagnostics. The chat report stays the source of truth
 * on mobile.
 */
export function RunPanel(props: { session: MountedSession }) {
  const plugin = usePlugin()
  const [runs, setRuns] = createSignal<RunView[]>([])
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [doctorBusy, setDoctorBusy] = createSignal(false)
  const [copyBusy, setCopyBusy] = createSignal(false)

  // Read the session's daemon each time: the desktop can be talking to a remote server.
  const currentSession = () => {
    const session = props.session
    return { id: session.id, client: session.server.client as unknown as RunClient }
  }

  const controller = createRunController({
    getSession: currentSession,
    onChange: (state) => {
      setRuns(state.runs)
      setError(state.error)
      setLoading(state.loading)
    },
  })

  const actions = createDiagnosticActions({
    getSession: currentSession,
    copy: (text) => plugin.system.copy(text),
    onDoctor: (outcome) => {
      setDoctorBusy(false)
      if (outcome.status === "ok") {
        plugin.toast.show({ title: plugin.t("doctorOk"), variant: "success" })
        return
      }
      if (outcome.status === "unhealthy") {
        // Only the closed check name and code: the report is safe to show, errors are not.
        const description = outcome.failed
          .map((check) => (check.code ? `${check.name} (${check.code})` : check.name))
          .join(", ")
        plugin.toast.show({
          title: plugin.t("doctorUnhealthy"),
          description,
          variant: "error",
        })
        return
      }
      plugin.toast.show({ title: plugin.t("doctorError"), variant: "error" })
    },
    onDiagnostics: (outcome) => {
      setCopyBusy(false)
      if (outcome.status === "copied") {
        plugin.toast.show({ title: plugin.t("diagnosticsCopied"), variant: "success" })
        return
      }
      if (outcome.status === "disabled") {
        plugin.toast.show({ title: plugin.t("diagnosticsDisabled") })
        return
      }
      plugin.toast.show({
        title: outcome.stage === "clipboard" ? plugin.t("diagnosticsCopyError") : plugin.t("diagnosticsExportError"),
        variant: "error",
      })
    },
  })

  // Follow the mounted session's own server. Reading props.session and its client here keeps the
  // effect reactive, so a restarted or re-authenticated daemon re-subscribes and refetches.
  createEffect(() => controller.sync())
  onCleanup(() => {
    actions.dispose()
    controller.dispose()
  })

  const openChild = (order: OrderView) => {
    const child = order.childSessionID
    if (!child) return
    plugin.tabs.open({ server: props.session.server.id, id: child }, { focus: true })
  }

  return (
    <RunPanelContent
      runs={runs()}
      loading={loading()}
      error={error()}
      doctorBusy={doctorBusy()}
      copyBusy={copyBusy()}
      onRetry={() => void controller.refresh()}
      onDoctor={() => {
        if (doctorBusy()) return
        setDoctorBusy(true)
        void actions.runDoctor()
      }}
      onCopyDiagnostics={() => {
        if (copyBusy()) return
        setCopyBusy(true)
        void actions.copyDiagnostics()
      }}
      onOpenChild={openChild}
    />
  )
}
