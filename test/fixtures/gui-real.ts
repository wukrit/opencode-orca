import type { MissionSummary, MissionTimeline } from "../../src/gui/contract.ts"

/**
 * The exact shape the real `missionList` returned for the session that went
 * blank: 18 done missions and one failed mission, none active. Most summaries
 * carry only the required fields; a few have `workerCount`/`reviewed`, only
 * done missions have `final`, and the failed mission has none. The output
 * object has only the `missions` key, like the live RPC response.
 */
export const REAL_NOW = 1_762_000_000_000
const MINUTE = 60_000

export function realSparseSummaries(): MissionSummary[] {
  const base = REAL_NOW - 19 * 60 * MINUTE
  return Array.from({ length: 19 }, (_, index) => {
    const failed = index === 14
    const createdAt = base + index * 3 * MINUTE
    const summary: MissionSummary = {
      id: `mis_real_${index}`,
      goal: failed
        ? "A failed mission with a longer goal that must stay readable when collapsed"
        : `Mission ${index}: ship the ${["ledger", "router", "panel", "cache"][index % 4]} change`,
      state: failed ? "failed" : "done",
      isolation: index % 3 === 0 ? "worktree" : "shared",
      createdAt,
      updatedAt: createdAt + 2 * MINUTE,
      revision: `rev-${index}`,
      ...(failed ? {} : { final: { outcome: "verified" as const, at: createdAt + 2 * MINUTE } }),
      ...(index % 4 === 0 ? { workerCount: index % 6 } : {}),
      ...(index % 5 === 0 ? { reviewed: true } : {}),
    }
    return summary
  })
}

/** The real list output carries only `missions`; no truncated/partial flags. */
export function realSparseListOutput(): { missions: MissionSummary[] } {
  return { missions: realSparseSummaries() }
}

/** One running mission first, as the panel saw it while a mission was active. */
export function activeSummaries(): MissionSummary[] {
  return [
    {
      id: "mis_real_active",
      goal: "Mission that was still running when the panel mounted",
      state: "running",
      isolation: "shared",
      createdAt: REAL_NOW - 6 * MINUTE,
      updatedAt: REAL_NOW,
      revision: "rev-active-1",
    },
    ...realSparseSummaries(),
  ]
}

/** A minimal, valid detail body for an expanded mission; no server reads. */
export function realDetail(summary: MissionSummary): MissionTimeline {
  const createdAt = summary.createdAt
  return {
    id: summary.id,
    goal: summary.goal,
    state: summary.state,
    coordinatorSessionID: `ses_coord_${summary.id}`,
    createdAt,
    updatedAt: summary.updatedAt,
    revision: summary.revision,
    decisions: [],
    notices: [],
    totals: {
      usageKnown: 1,
      usageUnknown: 0,
      costKnown: 1,
      costUnknown: 0,
      costEstimated: 0,
      costListPrice: 0,
    },
    total: {
      cost: 0.02,
      includesCoordinator: false,
      estimated: false,
      listPrice: false,
      partial: false,
    },
    runs: [
      {
        id: "run_1",
        createdAt: createdAt + MINUTE,
        verifiedAt: createdAt + 2 * MINUTE,
        verdict: "verified",
        orders: [
          {
            id: "O1",
            goal: "worker one",
            agent: "orca-builder",
            stage: "verified",
            createdAt: createdAt + MINUTE,
            startedAt: createdAt + MINUTE,
            returnedAt: createdAt + 2 * MINUTE,
            childSessionID: "ses_child",
            verdict: "verified",
            model: "opencode-go/deepseek-v4.1-flash",
            usage: { input: 100, output: 20, reasoning: 0, cacheRead: 100, cacheWrite: 0 },
            cost: 0.02,
            costSource: "host",
          },
        ],
      },
    ],
    ...(summary.final ? { final: summary.final } : {}),
  }
}
