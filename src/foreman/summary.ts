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

/** The first failure signal, kept short enough for voice. */
const ISSUE_MAX = 60

/** Stage order and the human label used in the summary. */
const STAGE_LABELS: ReadonlyArray<[Stage, string]> = [
  ["queued", "queued"],
  ["running", "running"],
  ["returned", "unverified"],
  ["verifying", "verifying"],
  ["verified", "verified earlier"],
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

/**
 * The single most useful failure signal: the first check that actually failed,
 * else the first verification reason. Incomplete checks are not failures.
 */
function firstIssue(run: Run): string | undefined {
  for (const order of run.orders) {
    const checks = order.verify?.checks ?? order.report?.checks ?? []
    const failed = checks.find((check) => !check.passed && check.incomplete !== true)
    if (failed?.name) return failed.name
  }

  for (const order of run.orders) {
    const reason = order.verify?.reasons?.[0]
    if (reason) return reason
  }

  return undefined
}

function summaryBody(run: Run, questionMax: number, issueMax = ISSUE_MAX): string {
  const clauses = [`Foreman run ${run.id}: ${ordersText(run)}`]

  const issue = firstIssue(run)
  if (issue) clauses.push(`issue: ${truncate(issue, issueMax)}`)

  const open = run.decisions.filter((decision) => decision.status === "open")
  if (open.length > 0) {
    const question = open[0].question ? truncate(open[0].question, questionMax) : ""
    clauses.push(
      `${plural(open.length, "open decision")}${question ? `: ${question}` : ""}`,
    )
  }

  const unattributed = unattributedCount(run)
  if (unattributed > 0) clauses.push(`unattributed changes: ${unattributed}`)

  // A compaction summary is historical: verification can be invalidated by later edits
  // without a ledger event. Never tell the model the current tree is verified.
  if (run.orders.some((order) => order.stage === "verified")) {
    clauses.push("verdicts are from the last check; call foreman_verify again")
  }

  return clauses.join("; ")
}

/**
 * One compact line describing a run. Stage counts use the user-facing words
 * ("unverified", "needs input"), never internal stage names.
 */
export function runSummaryText(run: Run): string {
  // A question already carries its own terminal punctuation; don't double it.
  const finish = (body: string): string => {
    const tail = /[.!?]$/.test(body) ? ` ${TAIL}` : `. ${TAIL}`
    // Never cut the closing instruction: shrink the body if it overflows.
    const room = MAX_LENGTH - tail.length
    const trimmed =
      body.length <= room ? body : `${body.slice(0, Math.max(0, room - 1)).trimEnd()}…`
    return `${trimmed}${tail}`
  }

  let text = finish(summaryBody(run, QUESTION_MAX))

  // A long run id, question, or issue can still overflow. Give the question
  // the remaining room first, then the issue, so the tail is never cut.
  if (text.length > MAX_LENGTH) {
    const overflow = text.length - MAX_LENGTH
    const questionMax = Math.max(12, QUESTION_MAX - overflow)
    text = finish(summaryBody(run, questionMax))
  }

  if (text.length > MAX_LENGTH) {
    const overflow = text.length - MAX_LENGTH
    const issueMax = Math.max(12, ISSUE_MAX - overflow)
    text = finish(summaryBody(run, QUESTION_MAX, issueMax))
  }

  return text
}

/** Latest revision seen per run, so a debounced write never regresses. */
const latestRevision = new Map<string, number>()

/** Tail of the summary write queue per root session. */
const queues = new Map<string, Promise<void>>()

/**
 * Mirror the run summary into the root session's instruction entries, where it
 * is replayed as a `<context>` block after compaction.
 *
 * Best effort by design: this runs from a ledger callback, so a failure must
 * never break the write that triggered it. Writes are debounced per run (a
 * stale revision is dropped) and serialized per root (two runs never race).
 */
export async function syncRunSummary(ctx: ForemanContext, run: Run): Promise<void> {
  const seen = latestRevision.get(run.id)
  if (seen !== undefined && run.revision < seen) return
  latestRevision.set(run.id, run.revision)

  const previous = queues.get(run.rootSessionID) ?? Promise.resolve()
  const task = async (): Promise<void> => {
    // A newer revision was queued while this one waited: let that one write.
    if (latestRevision.get(run.id) !== run.revision) return
    try {
      await ctx.session.instructions.entry.put({
        sessionID: run.rootSessionID,
        key: `foreman.run.${run.id}`,
        value: runSummaryText(run),
      })
    } catch (error) {
      console.error("foreman: failed to update the run summary", error)
    }
  }

  const next = previous.then(task, task)
  // Keep the tail settled so one failed write cannot poison the queue.
  queues.set(
    run.rootSessionID,
    next.catch(() => undefined),
  )
  await next
}
