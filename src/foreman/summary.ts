/**
 * The run summary that survives compaction.
 *
 * The agent mode is durable natively, so the only state that must be re-stated
 * after a compaction is the run itself. OpenCode's `instructions.entry` is the
 * native surface for that (see plan §7.5/§10.8): one short entry per run, kept
 * current by the ledger's onChange callback.
 *
 * The text is deliberately mobile- and voice-readable: no timestamps, file
 * lists, costs, or child session IDs, just counts, the first open decision, and
 * honesty about unverified work.
 */

import type { ForemanContext } from "./context.ts"
import type { Run, Stage } from "./types.ts"

/** The line that tells the model what to do after a compaction. */
const TAIL = "Re-read the foreman skill after compaction."

/** Practical ceiling for a spoken summary. */
const MAX_LENGTH = 240

/** The first open decision's question, kept short enough for voice. */
const QUESTION_MAX = 80

/** Stage order and the human label used in the summary. */
const STAGE_LABELS: ReadonlyArray<[Stage, string]> = [
  ["queued", "queued"],
  ["running", "running"],
  ["returned", "unverified"],
  ["verifying", "verifying"],
  ["verified", "verified"],
  ["failed", "failed"],
  ["needs-input", "needs input"],
]

function truncate(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, " ")
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/** Distinct paths that changed outside every order's declared files. */
function unattributedCount(run: Run): number {
  const paths = new Set<string>()
  for (const order of run.orders) {
    for (const path of order.verify?.unattributed ?? []) paths.add(path)
  }
  return paths.size
}

function ordersText(run: Run): string {
  const counts = new Map<Stage, number>()
  for (const order of run.orders) {
    counts.set(order.stage, (counts.get(order.stage) ?? 0) + 1)
  }

  const stages = STAGE_LABELS.filter(([stage]) => (counts.get(stage) ?? 0) > 0).map(
    ([stage, label]) => `${counts.get(stage)} ${label}`,
  )

  const total = plural(run.orders.length, "order")
  return stages.length > 0 ? `${total} (${stages.join(", ")})` : total
}

function summaryBody(run: Run, questionMax: number): string {
  const clauses = [`Foreman run ${run.id}: ${ordersText(run)}`]

  const open = run.decisions.filter((decision) => decision.status === "open")
  if (open.length > 0) {
    const question = open[0].question ? truncate(open[0].question, questionMax) : ""
    clauses.push(
      `${plural(open.length, "open decision")}${question ? `: ${question}` : ""}`,
    )
  }

  const unattributed = unattributedCount(run)
  if (unattributed > 0) clauses.push(`unattributed changes: ${unattributed}`)

  return clauses.join("; ")
}

/**
 * One compact line describing a run. Stage counts use the user-facing words
 * ("unverified", "needs input"), never internal stage names.
 */
export function runSummaryText(run: Run): string {
  // A question already carries its own terminal punctuation; don't double it.
  const finish = (body: string): string =>
    /[.!?]$/.test(body) ? `${body} ${TAIL}` : `${body}. ${TAIL}`

  let text = finish(summaryBody(run, QUESTION_MAX))

  // A long run id or question can still overflow. Give the question the
  // remaining room first so the closing instruction is never cut.
  if (text.length > MAX_LENGTH) {
    const overflow = text.length - MAX_LENGTH
    const questionMax = Math.max(12, QUESTION_MAX - overflow)
    text = finish(summaryBody(run, questionMax))
  }

  if (text.length > MAX_LENGTH) {
    text = `${text.slice(0, MAX_LENGTH - 1).trimEnd()}…`
  }

  return text
}

/**
 * Mirror the run summary into the root session's instruction entries, where it
 * is replayed as a `<context>` block after compaction.
 *
 * Best effort by design: this runs from a ledger callback, so a failure must
 * never break the write that triggered it.
 */
export async function syncRunSummary(ctx: ForemanContext, run: Run): Promise<void> {
  try {
    await ctx.session.instructions.entry.put({
      sessionID: run.rootSessionID,
      key: "foreman.run",
      value: runSummaryText(run),
    })
  } catch (error) {
    console.error("foreman: failed to update the run summary", error)
  }
}
