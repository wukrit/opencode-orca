import { Rpc } from "@opencode/plugin/rpc"
import type { RunView } from "./foreman/types.ts"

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

export const Foreman = Rpc.define({
  id: "foreman",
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

export type ForemanRunView = RunView
