import { Rpc } from "@opencode/plugin/rpc"
import type { RunView } from "./orca/types.ts"
import { DIAGNOSTIC_EVENT_NAMES, DIAGNOSTIC_SUBSYSTEMS } from "./orca/diagnostics.ts"
import { DOCTOR_CHECK_CODES, DOCTOR_CHECK_NAMES } from "./orca/doctor.ts"

export const checkResultSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    passed: { type: "boolean" },
    outputTail: { type: "string" },
    incomplete: { type: "boolean" },
  },
  required: ["name", "passed", "outputTail"],
  additionalProperties: false,
} as const

/** JSON Schema for one order row shown in the desktop Run panel. */
export const orderViewSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    goal: { type: "string" },
    stage: {
      type: "string",
      enum: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
    },
    agent: { type: "string" },
    files: { type: "array", items: { type: "string" } },
    model: {
      type: "string",
      description:
        "Actual model of the bound child session (`provider/model#variant`). Omitted when unavailable; the requested model is never substituted.",
    },
    tokens: {
      type: "number",
      description:
        "Total tokens used by the bound child session: input + output + reasoning + cache read + cache write. Omitted when unavailable, never zero-filled.",
    },
    usage: {
      type: "object",
      description:
        "Host-reported five-part token breakdown for the bound child session. Omitted when unavailable; never zero-filled.",
      properties: {
        input: { type: "number" },
        output: { type: "number" },
        reasoning: { type: "number" },
        cacheRead: { type: "number" },
        cacheWrite: { type: "number" },
      },
      required: ["input", "output", "reasoning", "cacheRead", "cacheWrite"],
      additionalProperties: false,
    },
    cost: {
      type: "number",
      description:
        "Host-reported cumulative USD cost of the bound child session. A real 0 is kept; omitted when the host has not reported one.",
    },
    childSessionID: { type: "string" },
    verdict: { type: "string", enum: ["verified", "unverified", "failed", "reviewed"] },
    note: { type: "string" },
    checks: { type: "array", items: checkResultSchema },
    reasons: { type: "array", items: { type: "string" } },
    returnedAt: { type: "number" },
    changedFiles: { type: "array", items: { type: "string" } },
    stale: { type: "boolean" },
  },
  required: ["id", "goal", "stage", "agent", "files"],
  additionalProperties: false,
} as const

export const decisionViewSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    recommendation: { type: "string" },
    status: { type: "string", enum: ["open", "answered"] },
    answer: { type: "string" },
  },
  required: ["id", "question", "options", "status"],
  additionalProperties: false,
} as const

export const runViewSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    rootSessionID: { type: "string" },
    revision: { type: "number" },
    updatedAt: { type: "number" },
    baselineAt: { type: "number" },
    orders: { type: "array", items: orderViewSchema },
    decisions: { type: "array", items: decisionViewSchema },
    unattributed: { type: "array", items: { type: "string" } },
  },
  required: ["id", "rootSessionID", "revision", "updatedAt", "orders", "decisions", "unattributed"],
  additionalProperties: false,
} as const

const diagnosticsLevels = ["debug", "info", "warn", "error"] as const

/**
 * One schema for the per-event allowlist. Each event only writes its own subset
 * of these keys; the schema states every key that may ever cross the boundary
 * and forbids anything else.
 */
const diagnosticsDataSchema = {
  type: "object",
  properties: {
    phase: {
      type: "string",
      enum: [
        "agents",
        "skill",
        "tools",
        "rpc",
        "tracking",
        "scan",
        "read",
        "prune",
        "validate",
        "create",
        "spawn",
        "bind",
        "baseline",
        "checks",
        "attribution",
        "fingerprint",
        "resolve",
        "parse",
        "flush",
      ],
    },
    agents: { type: "number" },
    skills: { type: "number" },
    tools: { type: "number" },
    runs: { type: "number" },
    pruned: { type: "number" },
    missions: { type: "number" },
    operation: {
      type: "string",
      enum: ["get", "set", "remove", "scan", "create", "update"],
    },
    orders: { type: "number" },
    spawned: { type: "number" },
    stage: {
      type: "string",
      enum: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
    },
    verdict: { type: "string", enum: ["verified", "unverified", "failed"] },
    status: {
      type: "string",
      enum: ["done", "blocked", "needs-agent", "needs-decision", "needs-info", "needs-review", "unknown"],
    },
    method: { type: "string", enum: ["state", "missions", "missionList", "missionDetail"] },
    ok: { type: "boolean" },
  },
  additionalProperties: false,
} as const

/** One versioned diagnostics envelope, exactly as `exportDiagnostics` returns it. */
export const diagnosticEventSchema = {
  type: "object",
  properties: {
    v: { type: "number", enum: [1] },
    ts: { type: "number" },
    level: { type: "string", enum: diagnosticsLevels },
    event: { type: "string", enum: [...DIAGNOSTIC_EVENT_NAMES] },
    subsystem: { type: "string", enum: [...DIAGNOSTIC_SUBSYSTEMS] },
    runID: { type: "string" },
    orderID: { type: "string" },
    rootSessionIDHash: { type: "string" },
    childSessionIDHash: { type: "string" },
    durationMs: { type: "number" },
    outcome: {
      type: "string",
      enum: ["ok", "error", "skipped", "partial", "incomplete"],
    },
    errorKind: {
      type: "string",
      enum: ["validation", "storage", "timeout", "unavailable", "unknown"],
    },
    errorCode: { type: "string" },
    data: diagnosticsDataSchema,
  },
  required: ["v", "ts", "level", "event", "subsystem"],
  additionalProperties: false,
} as const

export const diagnosticsExportFilterSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
    since: { type: "number" },
    minLevel: { type: "string", enum: diagnosticsLevels },
    level: { type: "string", enum: diagnosticsLevels },
    limit: { type: "number" },
    order: { type: "string", enum: ["newest", "oldest"] },
  },
  additionalProperties: false,
} as const

export const diagnosticsExportSchema = {
  type: "object",
  properties: {
    v: { type: "number", enum: [1] },
    enabled: { type: "boolean" },
    order: { type: "string", enum: ["newest", "oldest"] },
    events: { type: "array", items: diagnosticEventSchema },
    total: { type: "number" },
    truncated: { type: "boolean" },
    dropped: { type: "number" },
  },
  required: ["v", "enabled", "order", "events", "total", "truncated", "dropped"],
  additionalProperties: false,
} as const

export const doctorCheckSchema = {
  type: "object",
  properties: {
    name: { type: "string", enum: [...DOCTOR_CHECK_NAMES] },
    ok: { type: "boolean" },
    code: { type: "string", enum: [...DOCTOR_CHECK_CODES] },
  },
  required: ["name", "ok"],
  additionalProperties: false,
} as const

export const doctorReportSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    checks: { type: "array", items: doctorCheckSchema },
  },
  required: ["ok", "checks"],
  additionalProperties: false,
} as const

const timelineUsageSchema = {
  type: "object",
  properties: {
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["input", "output", "reasoning", "cacheRead", "cacheWrite"],
  additionalProperties: false,
} as const

const timelineTotalsSchema = {
  type: "object",
  properties: {
    usage: timelineUsageSchema,
    usageKnown: { type: "number" },
    usageUnknown: { type: "number" },
    cost: { type: "number" },
    costKnown: { type: "number" },
    costUnknown: { type: "number" },
    costEstimated: { type: "number" },
    costListPrice: { type: "number" },
    costSavedCatalog: { type: "number" },
  },
  required: [
    "usageKnown",
    "usageUnknown",
    "costKnown",
    "costUnknown",
    "costEstimated",
    "costListPrice",
  ],
  additionalProperties: false,
} as const

/** One order row in the mission timeline. Optional keys are omitted when unknown. */
export const timelineOrderSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    goal: { type: "string" },
    agent: { type: "string" },
    stage: {
      type: "string",
      enum: ["queued", "running", "returned", "verifying", "verified", "failed", "needs-input"],
    },
    childSessionID: { type: "string" },
    model: { type: "string" },
    createdAt: { type: "number" },
    startedAt: { type: "number" },
    returnedAt: { type: "number" },
    usage: timelineUsageSchema,
    cost: { type: "number" },
    costSource: { type: "string", enum: ["host", "estimated"] },
    costBasis: { type: "string", enum: ["list-price"] },
    verdict: { type: "string", enum: ["verified", "unverified", "failed", "reviewed"] },
    reportOnly: {
      type: "boolean",
      enum: [true],
      description:
        "The order declared no files, so its report was reviewed rather than proven.",
    },
    stale: {
      type: "boolean",
      description:
        "Tree changed after verification. Declared for the contract but never produced by this read today, which does not consult the VCS tree.",
    },
  },
  required: ["id", "goal", "agent", "stage", "createdAt"],
  additionalProperties: false,
} as const

export const timelineRunSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    createdAt: { type: "number" },
    verifiedAt: { type: "number" },
    verdict: { type: "string", enum: ["verified", "unverified", "failed", "reviewed"] },
    fanout: {
      type: "boolean",
      enum: [true],
      description:
        "A read-only orca_fanout run: it carries no proof verdict.",
    },
    orders: { type: "array", items: timelineOrderSchema },
    ordersTruncated: { type: "boolean" },
  },
  required: ["id", "createdAt", "orders"],
  additionalProperties: false,
} as const

const timelineDecisionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    askedAt: { type: "number" },
    answeredAt: { type: "number" },
    status: { type: "string", enum: ["open", "answered", "superseded"] },
  },
  required: ["id", "question", "askedAt", "status"],
  additionalProperties: false,
} as const

const timelineNoticeSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["stalled", "failed"] },
    at: { type: "number" },
  },
  required: ["kind", "at"],
  additionalProperties: false,
} as const

const timelineFinalSchema = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["verified", "unverified", "failed"] },
    at: { type: "number" },
  },
  required: ["outcome", "at"],
  additionalProperties: false,
} as const

const timelineWorktreeSchema = {
  type: "object",
  properties: {
    branch: { type: "string" },
    directory: { type: "string" },
    baseBranch: { type: "string" },
    commitsAhead: { type: "number" },
    uncommitted: { type: "boolean" },
  },
  required: ["branch", "directory"],
  additionalProperties: false,
} as const

const timelineCoordinatorSchema = {
  type: "object",
  properties: {
    model: { type: "string" },
    usage: timelineUsageSchema,
    cost: {
      type: "number",
      description: "Resolved coordinator USD cost; omitted when unknown, never zero-filled.",
    },
    costSource: { type: "string", enum: ["host", "estimated"] },
    costBasis: { type: "string", enum: ["list-price"] },
    savedCatalog: { type: "boolean" },
    costReason: { type: "string" },
  },
  additionalProperties: false,
} as const

const timelineTotalSchema = {
  type: "object",
  properties: {
    cost: { type: "number" },
    includesCoordinator: { type: "boolean" },
    estimated: { type: "boolean" },
    listPrice: { type: "boolean" },
    savedCatalog: { type: "boolean" },
    partial: { type: "boolean" },
  },
  required: ["includesCoordinator", "estimated", "listPrice", "partial"],
  additionalProperties: false,
} as const

export const missionTimelineSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    goal: { type: "string" },
    state: {
      type: "string",
      enum: ["running", "needs-decision", "done", "failed", "stalled"],
    },
    coordinatorSessionID: { type: "string" },
    revision: {
      type: "string",
      description:
        "Opaque mission-record revision, equal to the missionList summary revision. It changes when the mission record changes, not when a run, usage or session-model update lands; clients must invalidate cached detail on changed/missionChanged events.",
    },
    coordinatorModel: { type: "string" },
    mainModel: { type: "string" },
    isolation: { type: "string", enum: ["shared", "worktree"] },
    worktree: timelineWorktreeSchema,
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    decisions: { type: "array", items: timelineDecisionSchema },
    decisionsTruncated: { type: "boolean" },
    final: timelineFinalSchema,
    notices: { type: "array", items: timelineNoticeSchema },
    resumedAt: { type: "array", items: { type: "number" } },
    coordinator: timelineCoordinatorSchema,
    totals: timelineTotalsSchema,
    total: timelineTotalSchema,
    runs: { type: "array", items: timelineRunSchema },
    runsTruncated: { type: "boolean" },
    partial: { type: "boolean" },
  },
  required: [
    "id",
    "goal",
    "state",
    "coordinatorSessionID",
    "createdAt",
    "updatedAt",
    "decisions",
    "notices",
    "totals",
    "total",
    "runs",
  ],
  additionalProperties: false,
} as const

export const missionsOutputSchema = {
  type: "object",
  description:
    "Bounded read-only mission timeline for one main session. The caller-supplied mainSessionID is a local host RPC selector, like state({rootSessionID}), not an authorization boundary; only less-sensitive projections are returned.",
  properties: {
    missions: { type: "array", items: missionTimelineSchema },
    missionsTruncated: { type: "boolean" },
    partial: { type: "boolean" },
  },
  required: ["missions"],
  additionalProperties: false,
} as const

const missionVerdictCountsSchema = {
  type: "object",
  properties: {
    verified: { type: "number" },
    reviewed: { type: "number" },
    unverified: { type: "number" },
    failed: { type: "number" },
  },
  required: ["verified", "reviewed", "unverified", "failed"],
  additionalProperties: false,
} as const

/** One summary row: no runs, orders or usage. Optional keys mean unknown. */
export const missionSummarySchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    goal: { type: "string" },
    state: {
      type: "string",
      enum: ["running", "needs-decision", "done", "failed", "stalled"],
    },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    revision: { type: "string" },
    isolation: { type: "string", enum: ["shared", "worktree"] },
    final: timelineFinalSchema,
    openDecisions: { type: "number" },
    workerCount: {
      type: "number",
      description:
        "Worker orders recorded across the mission, from a bounded detail cache. Omitted when no detail read has completed or an order list was truncated.",
    },
    reviewed: {
      type: "boolean",
      description: "A detail read saw a reviewed run verdict. Omitted when unknown.",
    },
    runCount: {
      type: "number",
      description:
        "Exact count of ledger runs rooted at the mission coordinator, from a complete read. Omitted when unknown.",
    },
    verdicts: {
      ...missionVerdictCountsSchema,
      description:
        "Counts of stored run verdicts, from a complete read. Omitted when unknown.",
    },
    usage: {
      ...timelineUsageSchema,
      description:
        "Summed worker token usage across complete breakdowns. Omitted when unknown.",
    },
    total: timelineTotalSchema,
  },
  required: ["id", "goal", "state", "createdAt", "updatedAt", "revision"],
  additionalProperties: false,
} as const

export const missionListOutputSchema = {
  type: "object",
  description:
    "Bounded, newest-first mission summaries for one main session. Never includes runs, orders, ledger usage, session models or git state.",
  properties: {
    missions: { type: "array", items: missionSummarySchema },
    missionsTruncated: { type: "boolean" },
    partial: { type: "boolean" },
  },
  required: ["missions"],
  additionalProperties: false,
} as const

export const missionDetailOutputSchema = {
  type: "object",
  description:
    "The full bounded timeline for one mission owned by the requested main session. `mission` is omitted when the mission is unknown or not owned.",
  properties: {
    mission: missionTimelineSchema,
    partial: { type: "boolean" },
  },
  additionalProperties: false,
} as const

export const Orca = Rpc.define({
  id: "orca",
  methods: {
    state: {
      input: {
        type: "object",
        properties: { rootSessionID: { type: "string" } },
        required: ["rootSessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { runs: { type: "array", items: runViewSchema } },
        required: ["runs"],
        additionalProperties: false,
      },
    },
    /**
     * Read-only mission timeline for one main session.
     *
     * Trust model: like `state({rootSessionID})`, `mainSessionID` is
     * caller-supplied over the local host RPC and is not an authorization
     * boundary. The method returns only bounded, less-sensitive projections:
     * no prompts, briefs, answers, option text, final summaries/evidence,
     * notice reasons, check output or file lists.
     */
    missions: {
      input: {
        type: "object",
        properties: { mainSessionID: { type: "string" } },
        required: ["mainSessionID"],
        additionalProperties: false,
      },
      output: missionsOutputSchema,
    },
    /**
     * Bounded mission summaries for one main session. Additive: `missions` keeps
     * returning the full timelines older bundles expect.
     */
    missionList: {
      input: {
        type: "object",
        properties: { mainSessionID: { type: "string" } },
        required: ["mainSessionID"],
        additionalProperties: false,
      },
      output: missionListOutputSchema,
    },
    /**
     * The full timeline for exactly one mission owned by `mainSessionID`.
     * Unknown or foreign missions return `{}` rather than revealing existence.
     */
    missionDetail: {
      input: {
        type: "object",
        properties: {
          mainSessionID: { type: "string" },
          missionID: { type: "string" },
        },
        required: ["mainSessionID", "missionID"],
        additionalProperties: false,
      },
      output: missionDetailOutputSchema,
    },
    diagnosticsExport: {
      input: diagnosticsExportFilterSchema,
      output: diagnosticsExportSchema,
    },
    doctor: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: doctorReportSchema,
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          rootSessionID: { type: "string" },
          runID: { type: "string" },
          revision: { type: "number" },
        },
        required: ["rootSessionID", "runID", "revision"],
        additionalProperties: false,
      },
    },
    missionChanged: {
      schema: {
        type: "object",
        properties: {
          mainSessionID: { type: "string" },
          missionID: { type: "string" },
        },
        required: ["mainSessionID", "missionID"],
        additionalProperties: false,
      },
    },
  },
})

export type OrcaRunView = RunView
