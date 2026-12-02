import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Changes } from "@opencode/plugin/gui/review"
import { createRunController, createDiagnosticActions, type RunClient } from "./controller.ts"
import type { CheckResult, DecisionView, OrderView, RunView } from "../orca/types.ts"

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

/** One short, readable state for a run or an order. The label is never color-only. */
export interface StatusView {
  label: string
  tone: StatusTone
}

/** One line for a run: its size, what needs the user, and the outcomes that matter. */
export function runSummary(run: RunView): string {
  const orders = run.orders.length
  const needsInput =
    run.orders.filter((order) => order.stage === "needs-input").length +
    run.decisions.filter((decision) => decision.status === "open").length
  const verified = run.orders.filter((order) => order.stage === "verified" && !order.stale).length
  const stale = run.orders.filter((order) => order.stale).length
  const failed = run.orders.filter((order) => order.stage === "failed").length

  const parts = [`${orders} ${orders === 1 ? "order" : "orders"}`]
  if (needsInput > 0) parts.push(`${needsInput} needs input`)
  if (verified > 0) parts.push(`${verified} verified`)
  if (stale > 0) parts.push(`${stale} stale`)
  if (failed > 0) parts.push(`${failed} failed`)

  return parts.join(" · ")
}

/**
 * The run's overall state, attention first: an open decision or a needs-input order outranks
 * everything; failed work outranks a stale verification; incomplete checks are not failures;
 * a returned worker is still unverified.
 */
export function runStatus(run: RunView): StatusView {
  const hasOpenDecision = run.decisions.some((decision) => decision.status === "open")
  if (hasOpenDecision || run.orders.some((order) => order.stage === "needs-input")) {
    return { label: "Needs input", tone: "warning" }
  }
  if (run.orders.some((order) => order.stage === "failed" || failedChecks(order).length > 0)) {
    return { label: "Failed", tone: "attention" }
  }
  if (run.orders.some((order) => order.stale)) return { label: "Stale", tone: "attention" }
  if (run.orders.some((order) => incompleteChecks(order).length > 0)) {
    return { label: "Incomplete", tone: "warning" }
  }
  if (run.orders.some((order) => order.stage === "returned")) {
    return { label: "Unverified", tone: "warning" }
  }
  if (run.orders.some((order) => order.stage === "running" || order.stage === "verifying" || order.stage === "queued")) {
    return { label: "In progress", tone: "progress" }
  }
  if (run.orders.length === 0) return { label: "No orders", tone: "muted" }
  if (run.orders.every((order) => order.stage === "verified")) {
    return { label: "Verified", tone: "success" }
  }
  return { label: "In progress", tone: "progress" }
}

/** The distinct state of one order, keeping stale, incomplete and returned visible at a glance. */
export function orderStatus(order: OrderView): StatusView {
  if (order.stale) return { label: "Stale", tone: "attention" }
  if (order.stage === "failed" || failedChecks(order).length > 0) {
    return { label: "Failed", tone: "attention" }
  }
  if (incompleteChecks(order).length > 0) return { label: "Incomplete", tone: "warning" }
  if (order.stage === "returned") return { label: "Unverified", tone: "warning" }
  if (order.stage === "needs-input") return { label: "Needs input", tone: "warning" }
  if (order.stage === "verified") return { label: "Verified", tone: "success" }
  if (order.stage === "running" || order.stage === "verifying") {
    return { label: stageLabel(order.stage), tone: "progress" }
  }
  return { label: stageLabel(order.stage), tone: "muted" }
}

/** The failed checks on an order. Incomplete checks are counted separately. */
export function failedChecks(order: OrderView): CheckResult[] {
  return (order.checks ?? []).filter((check) => check.incomplete !== true && !check.passed)
}

/** Checks that never reached a verdict: a timeout, a background shell, or a missing permission. */
export function incompleteChecks(order: OrderView): CheckResult[] {
  return (order.checks ?? []).filter((check) => check.incomplete === true)
}

/** Every check that needs a look, in display order. */
export function problemChecks(order: OrderView): CheckResult[] {
  return (order.checks ?? []).filter((check) => check.incomplete === true || !check.passed)
}

/**
 * The run's headline task, read from its own orders. The order that currently needs the most
 * attention names the run; otherwise the first order does. An empty run has no headline.
 */
export function runHeadline(run: RunView): string {
  const attention = run.orders.find((order) => order.stage === "needs-input")
  const failed = run.orders.find((order) => order.stage === "failed")
  const stale = run.orders.find((order) => order.stale)
  const running = run.orders.find((order) => order.stage === "running")
  const verifying = run.orders.find((order) => order.stage === "verifying")
  const returned = run.orders.find((order) => order.stage === "returned")
  const queued = run.orders.find((order) => order.stage === "queued")
  return (attention ?? failed ?? stale ?? running ?? verifying ?? returned ?? queued ?? run.orders[0])?.goal ?? ""
}

/** Orders with something to look at: failures, incomplete checks, or a stale verification. */
export function attentionOrders(run: RunView): OrderView[] {
  return run.orders.filter(
    (order) => order.stale === true || order.stage === "failed" || problemChecks(order).length > 0,
  )
}

/** A decision as it reads in chat: numbered options, then the recommendation. */
export function decisionLines(decision: DecisionView): string[] {
  const lines = decision.options.map((option, index) => `${index + 1}. ${option}`)
  if (decision.recommendation) lines.push(`Recommendation: ${decision.recommendation}`)
  return lines
}

/** Only decisions still waiting on the user; answered ones stay in the run history. */
export function openDecisions(run: RunView): DecisionView[] {
  return run.decisions.filter((decision) => decision.status === "open")
}

export type EvidenceRow =
  | { kind: "check"; tone: "pass" | "fail" | "incomplete"; name: string; output?: string }
  | { kind: "reason"; text: string }

/**
 * The order's evidence as structured rows: one per acceptance check, then the reviewer's reasons.
 * A check's tail is kept only when it did not pass, so a passing command never fills the panel.
 */
export function evidenceRows(order: OrderView): EvidenceRow[] {
  const rows: EvidenceRow[] = []
  for (const check of order.checks ?? []) {
    const tone = check.incomplete ? "incomplete" : check.passed ? "pass" : "fail"
    const output = !check.passed && check.outputTail ? check.outputTail.slice(0, 240) : undefined
    rows.push({ kind: "check", tone, name: check.name, ...(output ? { output } : {}) })
  }
  for (const reason of order.reasons ?? []) rows.push({ kind: "reason", text: reason })
  return rows
}

/** The same evidence as short text lines, kept for callers that render plain text. */
export function evidenceLines(order: OrderView): string[] {
  const lines: string[] = []
  for (const row of evidenceRows(order)) {
    if (row.kind === "reason") {
      lines.push(row.text)
      continue
    }
    const label = row.tone === "incomplete" ? "Incomplete" : row.tone === "pass" ? "Pass" : "Fail"
    lines.push(`${label} · ${row.name}`)
    if (row.output) lines.push(`  ${row.output}`)
  }
  return lines
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString()
}

interface Pluralizer {
  plural(key: string, count: number): string
}

function formatFiles(plugin: Pluralizer, count: number): string {
  return plugin.plural("files", count)
}

function formatChecks(plugin: Pluralizer, count: number): string {
  return plugin.plural("checks", count)
}

/** A DOM id for the detail region of one order. */
function detailID(runID: string, orderID: string): string {
  return `orca-${runID.replace(/[^a-zA-Z0-9_-]/g, "")}-${orderID.replace(/[^a-zA-Z0-9_-]/g, "")}-detail`
}

/**
 * The desktop Run panel: the session's runs, their orders by stage, open decisions, and changes
 * outside every order's declared files. The chat report stays the source of truth on mobile.
 */
export function RunPanel(props: { session: MountedSession }) {
  const plugin = usePlugin()
  const changes = plugin.use(Changes)
  const [runs, setRuns] = createSignal<RunView[]>([])
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [doctorBusy, setDoctorBusy] = createSignal(false)
  const [copyBusy, setCopyBusy] = createSignal(false)
  const [selectedRunID, setSelectedRunID] = createSignal("")
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({})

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
  // A run that leaves the panel's window falls back to the newest run still listed.
  createEffect(() => {
    const all = runs()
    const id = selectedRunID()
    if (id !== "" && !all.some((run) => run.id === id)) setSelectedRunID(all[0]?.id ?? "")
  })
  onCleanup(() => {
    actions.dispose()
    controller.dispose()
  })

  const activeRun = (): RunView | undefined => {
    const all = runs()
    return all.find((run) => run.id === selectedRunID()) ?? all[0]
  }
  const runHeadlineText = (run: RunView): string => runHeadline(run) || plugin.t("noOrders")
  const toggleOrder = (key: string) => {
    setExpanded((current) => ({ ...current, [key]: current[key] !== true }))
  }
  const openChild = (order: OrderView) => {
    const child = order.childSessionID
    if (!child) return
    plugin.tabs.open({ server: props.session.server.id, id: child }, { focus: true })
  }
  const openDiff = (path: string) => {
    const live = changes()
    if (live.status === "active") live.value.focus(props.session, path)
    else plugin.toast.show({ title: plugin.t("reviewUnavailable") })
  }

  return (
    <div class="orca-run" role="region" aria-label={plugin.t("panel.title")} aria-busy={loading()}>
      <div class="orca-topline">
        <span>{plugin.t("panel.title")}</span>
        <Show when={activeRun()}>
          {(run) => (
            <span class="orca-run-id" title={run().id}>
              {run().id}
            </span>
          )}
        </Show>
        <span class="orca-topline-spacer" />
        <Show when={loading() && runs().length > 0}>
          <span class="orca-refreshing" role="status">
            <plugin.ui.Loader size="small" />
            {plugin.t("status.refreshing")}
          </span>
        </Show>
      </div>

      <Show when={runs().length > 1}>
        <nav class="orca-runs" aria-label={plugin.t("runs")}>
          <For each={runs()}>
            {(candidate) => {
              const status = runStatus(candidate)
              return (
                <button
                  type="button"
                  class="orca-run-chip"
                  aria-pressed={activeRun()?.id === candidate.id}
                  aria-label={`${runHeadlineText(candidate)} · ${status.label}`}
                  title={runHeadlineText(candidate)}
                  onClick={() => setSelectedRunID(candidate.id)}
                >
                  <span class="orca-dot" data-tone={status.tone} aria-hidden="true" />
                  <span class="orca-run-chip-label">{runHeadlineText(candidate)}</span>
                </button>
              )
            }}
          </For>
        </nav>
      </Show>

      <Show when={error()}>
        <div class="orca-error" role="alert">
          <plugin.ui.Icon name="circle-exclamation" size="small" />
          <div class="orca-error-body">
            <p>{error()}</p>
            <plugin.ui.Button variant="neutral" size="small" busy={loading()} onClick={() => void controller.refresh()}>
              {plugin.t("retry")}
            </plugin.ui.Button>
          </div>
        </div>
      </Show>

      <Show when={loading() && runs().length === 0 && !error()}>
        <span class="orca-sr-only" role="status">
          {plugin.t("status.loading")}
        </span>
        <div class="orca-skeleton" aria-hidden="true">
          <div class="orca-skeleton-header">
            <div class="orca-sk-line" data-size="title" />
            <div class="orca-sk-line" data-size="title-short" />
            <div class="orca-sk-line" data-size="badge" />
          </div>
          <For each={[0, 1, 2, 3, 4]}>
            {() => (
              <div class="orca-skeleton-row">
                <div class="orca-sk-line" data-size="medium" />
                <div class="orca-sk-line" data-size="short" />
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={!loading() && runs().length === 0 && !error()}>
        <div class="orca-empty">
          <div class="orca-empty-icon">
            <plugin.ui.Icon name="sessions-stack" size="large" />
          </div>
          <p class="orca-empty-title">{plugin.t("empty.title")}</p>
          <p class="orca-empty-body">{plugin.t("empty.body")}</p>
        </div>
      </Show>

      <Show when={activeRun()}>
        {(run) => (
          <>
            <header class="orca-header">
              <h1 class="orca-title" title={runHeadline(run())}>
                {runHeadlineText(run())}
              </h1>
              <Show when={run().orders.length > 0 || openDecisions(run()).length > 0}>
                <div class="orca-status-row" aria-live="polite">
                  <span class="orca-badge" data-tone={runStatus(run()).tone}>
                    <span class="orca-dot" data-tone={runStatus(run()).tone} aria-hidden="true" />
                    {runStatus(run()).label}
                  </span>
                  <span class="orca-summary">{runSummary(run())}</span>
                </div>
              </Show>
            </header>

            <Show when={openDecisions(run()).length > 0 || attentionOrders(run()).length > 0}>
              <section class="orca-section orca-attention" aria-labelledby="orca-attention-title">
                <div class="orca-section-head">
                  <h2 class="orca-section-title" id="orca-attention-title">
                    {plugin.t("attention")}
                  </h2>
                  <span class="orca-section-count">
                    {openDecisions(run()).length + attentionOrders(run()).length}
                  </span>
                  <span class="orca-section-rule" />
                </div>
                <div class="orca-attention-list">
                  <For each={openDecisions(run())}>
                    {(decision) => (
                      <article class="orca-card" data-tone="warning">
                        <div class="orca-card-kind">
                          <span class="orca-dot" data-tone="warning" aria-hidden="true" />
                          {plugin.t("decision")}
                        </div>
                        <p class="orca-card-title">{decision.question}</p>
                        <ol class="orca-options">
                          <For each={decision.options}>
                            {(option, index) => (
                              <li class="orca-option">
                                <span class="orca-option-index" aria-hidden="true">
                                  {index() + 1}.
                                </span>
                                <span class="orca-option-text">{option}</span>
                              </li>
                            )}
                          </For>
                        </ol>
                        <Show when={decision.recommendation}>
                          <p class="orca-recommendation">
                            <b>{plugin.t("recommendation")}</b>
                            <span>{decision.recommendation}</span>
                          </p>
                        </Show>
                      </article>
                    )}
                  </For>

                  <For each={attentionOrders(run())}>
                    {(order) => {
                      const status = orderStatus(order)
                      const problems = problemChecks(order)
                      const tone = status.tone === "attention" ? "attention" : "warning"
                      return (
                        <article class="orca-card" data-tone={tone}>
                          <div class="orca-card-kind">
                            <span class="orca-dot" data-tone={status.tone} aria-hidden="true" />
                            {status.label}
                            <span class="orca-order-id">{order.id}</span>
                          </div>
                          <p class="orca-card-title">{order.goal}</p>
                          <Show when={problems.length > 0}>
                            <ul class="orca-problems">
                              <For each={problems.slice(0, 3)}>
                                {(check) => (
                                  <li class="orca-problem">
                                    <span
                                      class="orca-check-mark"
                                      data-tone={check.incomplete ? "warning" : "attention"}
                                    >
                                      {check.incomplete ? plugin.t("incomplete") : plugin.t("fail")}
                                    </span>
                                    <span class="orca-check-name">{check.name}</span>
                                    <Show when={check.outputTail}>
                                      <pre class="orca-output">{check.outputTail.slice(0, 240)}</pre>
                                    </Show>
                                  </li>
                                )}
                              </For>
                            </ul>
                            <Show when={problems.length > 3}>
                              <p class="orca-more">{plugin.plural("moreChecks", problems.length - 3)}</p>
                            </Show>
                          </Show>
                          <Show when={order.stale}>
                            <p class="orca-card-note">{plugin.t("staleDetail")}</p>
                          </Show>
                          <Show when={problems.length === 0 && !order.stale && order.reasons?.[0]}>
                            {(reason) => <p class="orca-card-note">{reason()}</p>}
                          </Show>
                        </article>
                      )
                    }}
                  </For>
                </div>
              </section>
            </Show>

            <section class="orca-section" aria-labelledby="orca-orders-title">
              <div class="orca-section-head">
                <h2 class="orca-section-title" id="orca-orders-title">
                  {plugin.t("orders")}
                </h2>
                <span class="orca-section-count">{run().orders.length}</span>
                <span class="orca-section-rule" />
              </div>
              <Show
                when={run().orders.length > 0}
                fallback={<p class="orca-note">{plugin.t("orders.empty")}</p>}
              >
                <ul class="orca-orders">
                  <For each={run().orders}>
                    {(order) => {
                      const key = `${run().id}:${order.id}`
                      const status = orderStatus(order)
                      const isExpanded = () => expanded()[key] === true
                      const detail = detailID(run().id, order.id)
                      return (
                        <li class="orca-order">
                          <button
                            type="button"
                            class="orca-order-toggle"
                            aria-expanded={isExpanded()}
                            aria-controls={isExpanded() ? detail : undefined}
                            onClick={() => toggleOrder(key)}
                          >
                            <span class="orca-dot" data-tone={status.tone} aria-hidden="true" />
                            <span class="orca-order-main">
                              <span class="orca-order-goal">{order.goal}</span>
                              <span class="orca-order-meta">
                                <span class="orca-order-id">{order.id}</span>
                                <span>{order.agent}</span>
                                <Show when={order.files.length > 0}>
                                  <span>{formatFiles(plugin, order.files.length)}</span>
                                </Show>
                                <Show when={(order.checks ?? []).length > 0}>
                                  <span>{formatChecks(plugin, (order.checks ?? []).length)}</span>
                                </Show>
                              </span>
                            </span>
                            <span class="orca-order-status" data-tone={status.tone}>
                              {status.label}
                            </span>
                            <plugin.ui.Icon name="chevron-down" size="small" class="orca-chevron" />
                          </button>

                          <Show when={isExpanded()}>
                            <div class="orca-order-body" id={detail}>
                              <Show when={order.note}>
                                <p class="orca-card-note">{order.note}</p>
                              </Show>
                              <Show when={order.verdict}>
                                <p class="orca-note">
                                  {plugin.t("verdict")} · {order.verdict}
                                </p>
                              </Show>
                              <Show when={evidenceRows(order).length > 0}>
                                <div class="orca-block">
                                  <h3 class="orca-block-title">{plugin.t("evidence")}</h3>
                                  <ul class="orca-evidence">
                                    <For each={evidenceRows(order)}>
                                      {(row) =>
                                        row.kind === "reason" ? (
                                          <li class="orca-reason">{row.text}</li>
                                        ) : (
                                          <li class="orca-evidence-row">
                                            <span
                                              class="orca-check-mark"
                                              data-tone={
                                                row.tone === "pass"
                                                  ? "success"
                                                  : row.tone === "fail"
                                                    ? "attention"
                                                    : "warning"
                                              }
                                            >
                                              {row.tone === "pass"
                                                ? plugin.t("pass")
                                                : row.tone === "fail"
                                                  ? plugin.t("fail")
                                                  : plugin.t("incomplete")}
                                            </span>
                                            <span class="orca-check-name">{row.name}</span>
                                            <Show when={row.output}>
                                              <pre class="orca-output">{row.output}</pre>
                                            </Show>
                                          </li>
                                        )
                                      }
                                    </For>
                                  </ul>
                                </div>
                              </Show>
                              <Show when={(order.changedFiles ?? []).length > 0}>
                                <div class="orca-block">
                                  <h3 class="orca-block-title">{plugin.t("changedFiles")}</h3>
                                  <ul class="orca-files">
                                    <For each={order.changedFiles ?? []}>
                                      {(path) => (
                                        <li>
                                          <button
                                            type="button"
                                            class="orca-file"
                                            title={`${path} · ${plugin.t("diff")}`}
                                            aria-label={`${path} · ${plugin.t("diff")}`}
                                            onClick={() => openDiff(path)}
                                          >
                                            <plugin.ui.Icon name="file-document" size="small" />
                                            <span class="orca-file-path">{path}</span>
                                            <span class="orca-file-action">{plugin.t("diff")}</span>
                                          </button>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </div>
                              </Show>
                              <Show
                                when={
                                  order.childSessionID !== undefined ||
                                  (order.returnedAt !== undefined && Number.isFinite(order.returnedAt))
                                }
                              >
                                <div class="orca-actions">
                                  <Show when={order.childSessionID}>
                                    <plugin.ui.Button
                                      variant="ghost"
                                      size="small"
                                      icon="arrow-up-right"
                                      onClick={() => openChild(order)}
                                    >
                                      {plugin.t("openChild")}
                                    </plugin.ui.Button>
                                  </Show>
                                  <Show
                                    when={order.returnedAt !== undefined && Number.isFinite(order.returnedAt)}
                                  >
                                    <span class="orca-action-meta">
                                      {plugin.t("returnedAt")} · {formatTime(order.returnedAt as number)}
                                    </span>
                                  </Show>
                                </div>
                              </Show>
                            </div>
                          </Show>
                        </li>
                      )
                    }}
                  </For>
                </ul>
              </Show>
            </section>

            <Show when={run().unattributed.length > 0}>
              <section class="orca-section" aria-labelledby="orca-unattributed-title">
                <div class="orca-section-head">
                  <h2 class="orca-section-title" id="orca-unattributed-title">
                    {plugin.t("unattributed")}
                  </h2>
                  <span class="orca-section-count">{run().unattributed.length}</span>
                  <span class="orca-section-rule" />
                </div>
                <ul class="orca-other-list">
                  <For each={run().unattributed}>{(path) => <li class="orca-other-path">{path}</li>}</For>
                </ul>
              </section>
            </Show>
          </>
        )}
      </Show>

      <footer class="orca-footer">
        <Show when={activeRun()}>
          {(run) => (
            <div class="orca-meta-line">
              <Show when={run().baselineAt !== undefined && Number.isFinite(run().baselineAt)}>
                <span>
                  {plugin.t("baseline")} · {formatTime(run().baselineAt as number)}
                </span>
              </Show>
              <span>
                {plugin.t("updated")} · {formatTime(run().updatedAt)}
              </span>
            </div>
          )}
        </Show>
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
                busy={doctorBusy()}
                onClick={() => {
                  if (doctorBusy()) return
                  setDoctorBusy(true)
                  void actions.runDoctor()
                }}
              >
                {plugin.t("doctor")}
              </plugin.ui.Button>
              <plugin.ui.Button
                variant="ghost"
                size="small"
                icon="copy"
                busy={copyBusy()}
                onClick={() => {
                  if (copyBusy()) return
                  setCopyBusy(true)
                  void actions.copyDiagnostics()
                }}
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
