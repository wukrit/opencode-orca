/**
 * `foreman_verify`: the Phase 1 fail-closed verification stub.
 *
 * Verification needs baseline subtraction and acceptance evidence that Phase 2 will build.
 * Until then the tool must exist — the agent doctrine tells the model to call it — and it
 * must never claim success or move a stage: every run comes back `unverified`.
 */

import type { ForemanContext } from "./context.ts"
import type { LedgerStore, VerifyInput, VerifyOutput } from "./types.ts"

const TOOL_NAME = "foreman_verify"

const VERIFY_DESCRIPTION =
  "Check a run against its baseline and acceptance checks. Phase 1 stub: always returns unverified; verification is implemented in Phase 2."

const UNVERIFIED_REASON = "verification not implemented"

const verdictSchema = {
  type: "string",
  enum: ["verified", "unverified", "failed"],
} as const

const checkSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    passed: { type: "boolean" },
    outputTail: { type: "string" },
  },
  required: ["name", "passed", "outputTail"],
  additionalProperties: false,
} as const

const verifyInputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
  },
  additionalProperties: false,
} as const

const verifyOutputSchema = {
  type: "object",
  properties: {
    runID: { type: "string" },
    verdict: verdictSchema,
    orders: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          verdict: verdictSchema,
          reasons: { type: "array", items: { type: "string" } },
        },
        required: ["id", "verdict", "reasons"],
        additionalProperties: false,
      },
    },
    unattributed: { type: "array", items: { type: "string" } },
    checks: { type: "array", items: checkSchema },
  },
  required: ["runID", "verdict", "orders", "unattributed", "checks"],
  additionalProperties: false,
} as const

/**
 * Register the direct-only `foreman_verify` tool. It only reads the ledger; it never calls
 * `setStage`, so a stub call cannot make an order look verified.
 */
export async function registerVerify(ctx: ForemanContext, store: LedgerStore): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      description: VERIFY_DESCRIPTION,
      input: verifyInputSchema as any,
      output: verifyOutputSchema as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        if (String(context.agent) !== "foreman") {
          throw new Error("foreman_verify is only available to the Foreman agent.")
        }

        const input = (raw ?? {}) as VerifyInput
        const requested =
          typeof input.runID === "string" && input.runID.trim().length > 0
            ? input.runID.trim()
            : undefined

        const run = requested
          ? await store.get(requested)
          : await store.active(context.sessionID)

        if (!run) {
          throw new Error(
            requested
              ? `Foreman run not found: ${requested}`
              : "No active Foreman run to verify for this session.",
          )
        }

        const output: VerifyOutput = {
          runID: run.id,
          verdict: "unverified",
          orders: run.orders.map((order) => ({
            id: order.id,
            verdict: "unverified",
            reasons: [UNVERIFIED_REASON],
          })),
          unattributed: [],
          checks: [],
        }

        return { output }
      },
    })
  })
}
