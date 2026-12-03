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
    verdict: { type: "string", enum: ["verified", "unverified", "failed"] },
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
    method: { type: "string", enum: ["state"] },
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
  },
})

export type OrcaRunView = RunView
