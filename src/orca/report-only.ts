/**
 * Report-only orders and their `reviewed` outcome.
 *
 * A dispatched order with no declared files is read-only by construction:
 * `orca_dispatch` only accepts it on a plugin-trusted read-only agent, and
 * `orca_fanout` never accepts a write at all. `orca_verify` records its terminal
 * outcome as `reviewed` (never `verified`): there is no write scope to prove.
 *
 * Everything here is pure so the ledger, the mission final rule and the verify
 * tool can share one definition. Trust in an agent is a runtime fact and is
 * re-checked by `orca_verify`; these helpers only describe the stored run.
 */

import type { Order, Run } from "./types.ts"

/** An order with no declared files: read-only by construction (dispatch only allows it on plugin-trusted read-only agents). */
export function isReportOnlyOrder(order: Order): boolean {
  return Array.isArray(order.files) && order.files.length === 0
}

const NOT_TERMINAL_REVIEW: ReadonlySet<Order["stage"]> = new Set<Order["stage"]>([
  "queued",
  "running",
  "verifying",
  "failed",
  "needs-input",
])

/** True when a report-only order has its terminal `reviewed` outcome recorded by orca_verify. */
export function isReviewedOrder(order: Order): boolean {
  return (
    isReportOnlyOrder(order) &&
    order.verify?.verdict === "reviewed" &&
    // Defensive: a stale reviewed verdict must not survive a later failure,
    // resume or re-report as a terminal review.
    !NOT_TERMINAL_REVIEW.has(order.stage)
  )
}

/** How a run rooted at a coordinator bears on a `verified` mission final:
 *  "neutral"  = fan-out run, or a non-fanout run made only of report-only orders that are all reviewed (neither counts nor blocks);
 *  "proof"    = has >=1 write order, every write order is stage verified with verify.verdict verified, and every report-only order is reviewed;
 *  "blocking" = anything else (fail closed). */
export type FinalStanding = "neutral" | "proof" | "blocking"

export function runFinalStanding(run: Run): FinalStanding {
  // Fan-out runs are read-only reviews by construction: never proof, never a
  // blocker for a verified final.
  if (run.fanout === true) return "neutral"

  // A run of reviewed reports is neutral too. Empty runs stay blocking: they
  // prove nothing and must not silently stand in for real verification.
  if (
    run.orders.length > 0 &&
    run.orders.every(isReportOnlyOrder) &&
    run.orders.every(isReviewedOrder)
  ) {
    return "neutral"
  }

  const writes = writeOrders(run)
  if (writes.length === 0) return "blocking"
  const writesProven = writes.every(
    (order) => order.stage === "verified" && order.verify?.verdict === "verified",
  )
  if (!writesProven) return "blocking"
  // A report-only order must also be reviewed; an unreviewed report leaves the
  // run's evidence incomplete.
  if (!run.orders.every((order) => (isReportOnlyOrder(order) ? isReviewedOrder(order) : true))) {
    return "blocking"
  }
  return "proof"
}

/** The write orders of a run: the ones whose stored fingerprint must match the current tree for a verified final. */
export function writeOrders(run: Run): Order[] {
  return run.orders.filter((order) => !isReportOnlyOrder(order))
}

/** Evidence a non-fanout review-only run owes a verified final; undefined for fan-out runs and for runs with any write order. */
export function reviewRunEvidence(
  run: Run,
): { fingerprints: Array<string | undefined>; unattributed: string[] } | undefined {
  // Fan-out runs are their own neutral case and never owe final evidence.
  if (run.fanout === true) return undefined
  if (run.orders.length === 0) return undefined
  // A run with any write order is proof or blocking, not a review-only run.
  if (run.orders.some((order) => !isReportOnlyOrder(order))) return undefined

  const unattributed = new Set<string>()
  for (const order of run.orders) {
    for (const path of order.verify?.unattributed ?? []) unattributed.add(path)
  }
  return {
    // One entry per order, in order: an absent fingerprint stays undefined so a
    // caller must fail closed rather than compare it as equal.
    fingerprints: run.orders.map((order) => order.verify?.fingerprint),
    unattributed: [...unattributed].sort(),
  }
}
