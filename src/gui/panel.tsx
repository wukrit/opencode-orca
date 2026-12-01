import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Foreman } from "../rpc.ts"
import type { DecisionView, OrderView, RunView } from "../foreman/types.ts"

/** Human labels for the ledger's stages; the panel never shows an internal stage name. */
const stageLabels: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  returned: "Returned",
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
  const verified = run.orders.filter((order) => order.stage === "verified").length
  const failed = run.orders.filter((order) => order.stage === "failed").length

  const parts = [`${orders} ${orders === 1 ? "order" : "orders"}`]
  if (needsInput > 0) parts.push(`${needsInput} needs input`)
  if (verified > 0) parts.push(`${verified} verified`)
  if (failed > 0) parts.push(`${failed} failed`)

  return parts.join(" · ")
}

/** A decision as it reads in chat: numbered options, then the recommendation. */
export function decisionLines(decision: DecisionView): string[] {
  const lines = decision.options.map((option, index) => `${index + 1}. ${option}`)
  if (decision.recommendation) lines.push(`Recommendation: ${decision.recommendation}`)
  return lines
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
  const [runs, setRuns] = createSignal<RunView[]>([])
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(false)

  let generation = 0

  async function refresh() {
    const current = ++generation
    setLoading(true)
    try {
      // The RPC's JSON Schema output reaches the client as `unknown`; narrow at this boundary.
      const state = (await plugin.client.rpc(Foreman).state({
        rootSessionID: props.session.id,
      })) as { runs: RunView[] }
      if (current !== generation) return
      setRuns(state.runs)
      setError("")
    } catch (cause) {
      if (current !== generation) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current === generation) setLoading(false)
    }
  }

  onMount(() => {
    void refresh()

    const unsubscribe = plugin.client.rpc(Foreman).events.on("changed", (event) => {
      const data = event.data as { rootSessionID: string }
      if (data.rootSessionID === props.session.id) void refresh()
    })

    onCleanup(unsubscribe)
  })

  return (
    <div class="flex h-full flex-col gap-4 overflow-y-auto p-3 text-sm">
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
                              <span class="opacity-60">{stageLabel(order.stage)}</span>
                              <span class="opacity-60">{order.agent}</span>
                              <Show when={order.files.length > 0}>
                                <span class="break-all opacity-60">{order.files.join(", ")}</span>
                              </Show>
                              <Show when={order.childSessionID}>
                                <span class="break-all opacity-60">{order.childSessionID}</span>
                              </Show>
                              <Show when={order.verdict}>
                                <span class="opacity-60">{order.verdict}</span>
                              </Show>
                              <Show when={order.note}>
                                <span class="opacity-60">{order.note}</span>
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

            <Show when={run.decisions.length > 0}>
              <div class="flex flex-col gap-2">
                <h2 class="text-sm font-medium">{plugin.t("decisions")}</h2>
                <For each={run.decisions}>
                  {(decision) => (
                    <div class="flex flex-col gap-1">
                      <span class="font-medium">{decision.question}</span>
                      <ul class="ms-4 flex flex-col gap-0.5">
                        <For each={decisionLines(decision)}>{(line) => <li>{line}</li>}</For>
                      </ul>
                      <span class="opacity-60">{decision.status}</span>
                      <Show when={decision.answer}>
                        <span class="opacity-60">{decision.answer}</span>
                      </Show>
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
