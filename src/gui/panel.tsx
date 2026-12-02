import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Changes } from "@opencode/plugin/gui/review"
import { createRunController, createDiagnosticActions, type RunClient } from "./controller.ts"
import type { DecisionView, OrderView, RunView } from "../orca/types.ts"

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

/** The order the stages list in: earliest first, outcomes last. */
const stageOrder = ["queued", "running", "returned", "verifying", "needs-input", "verified", "failed"]

export function stageLabel(stage: string): string {
  return stageLabels[stage] ?? stage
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

/**
 * The order's evidence as short lines: one per acceptance check, then the reviewer's reasons.
 * Fields are guarded because a runtime view may predate them.
 */
export function evidenceLines(order: OrderView): string[] {
  const lines: string[] = []
  for (const check of order.checks ?? []) {
    const label = check.incomplete ? "Incomplete" : check.passed ? "Pass" : "Fail"
    lines.push(`${label} · ${check.name}`)
    if (!check.passed && check.outputTail) lines.push(`  ${check.outputTail.slice(0, 240)}`)
  }
  for (const reason of order.reasons ?? []) lines.push(reason)
  return lines
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString()
}

function groupByStage(orders: readonly OrderView[]): Array<[string, OrderView[]]> {
  const groups = new Map<string, OrderView[]>()
  for (const order of orders) {
    const group = groups.get(order.stage)
    if (group) group.push(order)
    else groups.set(order.stage, [order])
  }
  const rank = (stage: string) => {
    const index = stageOrder.indexOf(stage)
    return index === -1 ? stageOrder.length : index
  }
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b))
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
  const [loading, setLoading] = createSignal(false)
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

  return (
    <div class="flex h-full flex-col gap-4 overflow-y-auto p-3 text-sm">
      <div class="flex flex-wrap gap-3 text-xs">
        <button
          type="button"
          class="underline opacity-60 hover:opacity-100 disabled:opacity-40"
          disabled={doctorBusy()}
          aria-busy={doctorBusy()}
          onClick={() => {
            if (doctorBusy()) return
            setDoctorBusy(true)
            void actions.runDoctor()
          }}
        >
          {plugin.t("doctor")}
        </button>
        <button
          type="button"
          class="underline opacity-60 hover:opacity-100 disabled:opacity-40"
          disabled={copyBusy()}
          aria-busy={copyBusy()}
          onClick={() => {
            if (copyBusy()) return
            setCopyBusy(true)
            void actions.copyDiagnostics()
          }}
        >
          {plugin.t("copyDiagnostics")}
        </button>
      </div>

      <Show when={error()}>
        <p role="alert" class="opacity-80">
          {error()}
        </p>
      </Show>

      <Show when={!loading() && runs().length === 0 && !error()}>
        <p class="opacity-60">{plugin.t("empty")}</p>
      </Show>

      <For each={runs()}>
        {(run) => (
          <section class="flex flex-col gap-3">
            <header class="flex flex-col gap-0.5">
              <h1 class="text-base font-medium">{plugin.t("panel.title")}</h1>
              <p class="opacity-60">{runSummary(run)}</p>
              <Show when={run.baselineAt !== undefined && Number.isFinite(run.baselineAt)}>
                <p class="text-xs opacity-60">
                  {plugin.t("baseline")} · {formatTime(run.baselineAt as number)}
                </p>
              </Show>
            </header>

            <Show when={run.orders.length > 0}>
              <div class="flex flex-col gap-2">
                <h2 class="text-sm font-medium">{plugin.t("orders")}</h2>
                <For each={groupByStage(run.orders)}>
                  {([stage, orders]) => (
                    <div class="flex flex-col gap-1">
                      <h3 class="text-xs font-medium opacity-60">{stageLabel(stage)}</h3>
                      <ul class="flex flex-col gap-2">
                        <For each={orders}>
                          {(order) => (
                            <li class="flex flex-col gap-0.5">
                              <span class="font-medium">{order.goal}</span>
                              <span class="opacity-60">
                                {order.stale ? `${stageLabel(order.stage)} · tree changed` : stageLabel(order.stage)}
                              </span>
                              <span class="opacity-60">{order.agent}</span>
                              <Show when={order.files.length > 0}>
                                <span class="break-all opacity-60">{order.files.join(", ")}</span>
                              </Show>
                              <Show when={order.childSessionID}>
                                <button
                                  type="button"
                                  class="self-start underline opacity-60 hover:opacity-100"
                                  title={order.childSessionID}
                                  onClick={() => {
                                    const child = order.childSessionID
                                    if (!child) return
                                    plugin.tabs.open({ server: props.session.server.id, id: child }, { focus: true })
                                  }}
                                >
                                  {plugin.t("openChild")}
                                </button>
                              </Show>
                              <Show when={order.verdict}>
                                <span class="opacity-60">{order.verdict}</span>
                              </Show>
                              <Show when={order.note}>
                                <span class="opacity-60">{order.note}</span>
                              </Show>
                              <Show when={evidenceLines(order).length > 0}>
                                <div class="flex flex-col gap-0.5">
                                  <h4 class="text-xs font-medium opacity-60">{plugin.t("evidence")}</h4>
                                  <ul class="flex flex-col gap-0.5">
                                    <For each={evidenceLines(order)}>
                                      {(line) => <li class="break-all opacity-60">{line}</li>}
                                    </For>
                                  </ul>
                                </div>
                              </Show>
                              <Show when={(order.changedFiles ?? []).length > 0}>
                                <div class="flex flex-col gap-0.5">
                                  <h4 class="text-xs font-medium opacity-60">{plugin.t("changedFiles")}</h4>
                                  <ul class="flex flex-col gap-0.5">
                                    <For each={order.changedFiles ?? []}>
                                      {(path) => (
                                        <li>
                                          <button
                                            type="button"
                                            class="break-all text-left underline opacity-60 hover:opacity-100"
                                            onClick={() => {
                                              const live = changes()
                                              if (live.status === "active") live.value.focus(props.session, path)
                                              else plugin.toast.show({ title: plugin.t("reviewUnavailable") })
                                            }}
                                          >
                                            {path} · {plugin.t("diff")}
                                          </button>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </div>
                              </Show>
                              <Show when={order.returnedAt !== undefined && Number.isFinite(order.returnedAt)}>
                                <span class="text-xs opacity-60">
                                  {plugin.t("returnedAt")} · {formatTime(order.returnedAt as number)}
                                </span>
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={openDecisions(run).length > 0}>
              <div class="flex flex-col gap-2">
                <h2 class="text-sm font-medium">{plugin.t("decisions")}</h2>
                <For each={openDecisions(run)}>
                  {(decision) => (
                    <div class="flex flex-col gap-1">
                      <span class="font-medium">{decision.question}</span>
                      <ul class="ms-4 flex flex-col gap-0.5">
                        <For each={decisionLines(decision)}>{(line) => <li>{line}</li>}</For>
                      </ul>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={run.unattributed.length > 0}>
              <div class="flex flex-col gap-1">
                <h2 class="text-sm font-medium">{plugin.t("unattributed")}</h2>
                <ul class="flex flex-col gap-0.5">
                  <For each={run.unattributed}>{(path) => <li class="break-all opacity-60">{path}</li>}</For>
                </ul>
              </div>
            </Show>
          </section>
        )}
      </For>
    </div>
  )
}
