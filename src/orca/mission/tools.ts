import type { OrcaContext, OrcaRegistration } from "../context.ts"
import { emitDiagnostic } from "../diagnostics.ts"
import type { LedgerStore } from "../types.ts"
import { currentTreeFingerprint } from "../verify.ts"
import { deliver, sendAnswer, sendDecision, sendFinal, sendNotice, NUDGE_MESSAGE } from "./delivery.ts"
import {
  failMission,
  isForeignCoordinatorAgentNotFound,
  reconcileMissions,
} from "./lifecycle.ts"
import type { MissionStore } from "./store-mutations.ts"
import type { MissionRecord } from "./types.ts"
import {
  MAX_GOAL,
  MAX_OPTIONS_IN_REF,
  MAX_QUESTION,
  MAX_SUMMARY,
  MAX_VERIFIED_RUNS,
  STOP_TIMEOUT_MS,
} from "./types.ts"
import { clip, missionID, nonEmpty, stringList } from "./util.ts"

const DELEGATE_DESCRIPTION =
  "Delegate a whole mission to a dedicated Orca coordinator that plans, dispatches workers, verifies and fixes. Returns the mission and coordinator session ids; the main session wakes only for a decision, a stalled or failed notice, or the final report."

const ESCALATE_DESCRIPTION =
  "Coordinator-only: ask the human one decision, or report the mission's final result. Delivery is at-least-once, but stable mission and decision ids make a duplicate recognizable."

const ANSWER_DESCRIPTION =
  "Main-only answer to a mission decision. Records it and resumes the coordinator once; answering again is a no-op."

const delegateInput = {
  type: "object",
  properties: {
    goal: { type: "string", minLength: 1 },
    brief: { type: "string", minLength: 1 },
    acceptance: { type: "array", items: { type: "string" } },
  },
  required: ["goal", "brief"],
  additionalProperties: false,
} as const

const delegateOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    coordinatorSessionID: { type: "string" },
  },
  required: ["missionID", "coordinatorSessionID"],
  additionalProperties: false,
} as const

const escalateInput = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["decision", "final"] },
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    recommendation: { type: "string" },
    outcome: { type: "string", enum: ["verified", "unverified", "failed"] },
    summary: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
  },
  required: ["kind"],
  additionalProperties: false,
} as const

const escalateOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    kind: { type: "string", enum: ["decision", "final"] },
    id: { type: "string" },
    delivered: { type: "boolean" },
    duplicate: { type: "boolean" },
  },
  required: ["missionID", "kind", "id", "delivered", "duplicate"],
  additionalProperties: false,
} as const

const answerInput = {
  type: "object",
  properties: {
    missionID: { type: "string", minLength: 1 },
    decisionID: { type: "string", minLength: 1 },
    answer: { type: "string", minLength: 1 },
  },
  required: ["missionID", "decisionID", "answer"],
  additionalProperties: false,
} as const

const answerOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    decisionID: { type: "string" },
    answered: { type: "boolean" },
    changed: { type: "boolean" },
  },
  required: ["missionID", "decisionID", "answered", "changed"],
  additionalProperties: false,
} as const

const resumeInput = {
  type: "object",
  properties: {
    missionID: { type: "string", minLength: 1 },
    note: { type: "string", minLength: 1 },
  },
  required: ["missionID", "note"],
  additionalProperties: false,
} as const

const resumeOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    state: { type: "string" },
  },
  required: ["missionID", "state"],
  additionalProperties: false,
} as const

export interface MissionRuntimeOptions {
  /** Optional: verified finals need the run ledger as proof. */
  ledger?: Pick<LedgerStore, "list">
  /** Experimental: create the coordinator as a native child of the main session. */
  coordinatorParent?: boolean
}

function firstPrompt(goal: string, brief: string, acceptance: string[]): string {
  return [
    `Goal: ${goal}`,
    "",
    brief,
    ...(acceptance.length > 0
      ? ["", "Acceptance:", ...acceptance.map((entry) => `- ${entry}`)]
      : []),
  ].join("\n")
}

function verifiedFinalError(runIDs: string[]): string {
  const runs = runIDs.length > 0 ? runIDs.join(", ") : "none"
  return [
    "A verified final needs at least one write run rooted at this coordinator session and every",
    'order in every such run must be in stage "verified" (read-only fan-out runs are not evidence).',
    `Run orca_verify({ runID }) for each run (${runs}) or report outcome "unverified".`,
  ].join(" ")
}

/**
 * Register the mission tools, coordinator idle hook and coordinator failure
 * events. Reconciliation and liveness start immediately and are aborted by
 * `stop()`, which resolves only after both background tasks have settled.
 */
export async function registerMissions(
  ctx: OrcaContext,
  store: MissionStore,
  registrations: OrcaRegistration[] = [],
  options: MissionRuntimeOptions = {},
): Promise<{ stop: () => Promise<void> }> {
  const controller = new AbortController()
  const ledger = options.ledger
  const coordinatorParent = options.coordinatorParent === true

  const agentOf = (context: { agent: unknown }): string => String(context.agent)

  const toolRegistration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "orca_delegate",
      description: DELEGATE_DESCRIPTION,
      input: delegateInput as any,
      output: delegateOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as {
          goal?: unknown
          brief?: unknown
          acceptance?: unknown
        }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_delegate is only available to the main Orca agent.")
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_delegate is only available in a top-level Orca session.")
          }
          if (await store.findByCoordinator(context.sessionID)) {
            throw new Error("orca_delegate cannot be called from a coordinator session.")
          }

          const goal = nonEmpty(input.goal)
          const brief = nonEmpty(input.brief)
          if (goal === undefined || brief === undefined) {
            throw new Error("orca_delegate needs a non-empty goal and brief.")
          }
          const acceptance = stringList(input.acceptance)
          const missionIDValue = missionID()

          // An independent session by default: native children auto-report their
          // idle to the parent every round, which is what this layer absorbs.
          // `coordinatorParent` is an experimental opt-in for host testing.
          const createInput: Record<string, unknown> = {
            agent: "orca-coordinator",
            title: goal.slice(0, 80),
            metadata: { orcaMissionID: missionIDValue },
          }
          if (current?.model !== undefined) createInput.model = current.model
          if (coordinatorParent && current !== undefined) {
            createInput.parentID = context.sessionID
          }
          const created = await ctx.session.create(createInput as any)
          const coordinatorSessionID = String(created.id)
          let mission: MissionRecord
          try {
            mission = await store.create({
              id: missionIDValue,
              mainSessionID: context.sessionID,
              coordinatorSessionID,
              goal,
              brief,
              acceptance,
            })
          } catch (error) {
            // The coordinator was created but never recorded; it has no mission
            // and must not be left running as an orphan.
            try {
              await ctx.session.remove({ sessionID: coordinatorSessionID })
            } catch (removeError) {
              console.warn("[orca] failed to remove an orphan coordinator session", removeError)
            }
            throw error
          }

          // Do not await the coordinator's first execution: delegation is a
          // hand-off, not a blocking tool call. Promise.resolve().then(...)
          // converts a synchronous host throw into the same rejection path.
          void Promise.resolve()
            .then(() =>
              ctx.session.prompt({
                sessionID: coordinatorSessionID,
                text: firstPrompt(goal, brief, acceptance),
                delivery: "queue",
              }),
            )
            .catch(async (error) => {
              console.error("[orca] failed to start the coordinator", error)
              try {
                await failMission(
                  ctx,
                  store,
                  mission.id,
                  "The coordinator's first prompt could not be delivered.",
                )
              } catch (failError) {
                console.error("[orca] failed to record a failed coordinator start", failError)
              }
            })

          emitDiagnostic(ctx, {
            event: "mission.delegate",
            durationMs: Date.now() - startedAt,
            outcome: "ok",
          })
          return {
            output: {
              missionID: mission.id,
              coordinatorSessionID,
            },
          }
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.delegate",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "delegate_rejected",
          })
          throw error
        }
      },
    })

    editor.add({
      name: "orca_escalate",
      description: ESCALATE_DESCRIPTION,
      input: escalateInput as any,
      output: escalateOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as Record<string, unknown>
        const missionRef = await store.findByCoordinator(context.sessionID)
        if (!missionRef) {
          throw new Error("orca_escalate is only available from a mission coordinator session.")
        }
        const missionIDValue = missionRef.id

        try {
          if (input.kind === "decision") {
            if (missionRef.state === "done" || missionRef.state === "failed") {
              throw new Error("The mission is already finished; only a final report can be repeated.")
            }
            const question = nonEmpty(input.question)
            const options = stringList(input.options)
            if (question === undefined || options.length === 0) {
              throw new Error("A decision escalation needs a question and at least one option.")
            }
            if (options.length > MAX_OPTIONS_IN_REF) {
              throw new Error(
                `A decision supports at most ${MAX_OPTIONS_IN_REF} options; give the human fewer choices.`,
              )
            }
            const recommendation = nonEmpty(input.recommendation)
            const added = await store.addDecision(missionIDValue, {
              question,
              options,
              ...(recommendation !== undefined ? { recommendation } : {}),
            })
            if (!added) throw new Error("Mission not found.")
            const delivered = await sendDecision(
              ctx,
              store,
              missionIDValue,
              added.decision.id,
            )
            emitDiagnostic(ctx, {
              event: "mission.escalate",
              durationMs: Date.now() - startedAt,
              outcome: "ok",
            })
            return {
              output: {
                missionID: missionIDValue,
                kind: "decision",
                id: added.decision.id,
                delivered,
                duplicate: !added.created,
              },
            }
          }

          if (input.kind === "final") {
            const outcome = input.outcome
            const summary = nonEmpty(input.summary, MAX_SUMMARY)
            if (
              outcome !== "verified" &&
              outcome !== "unverified" &&
              outcome !== "failed"
            ) {
              throw new Error("A final escalation needs outcome verified, unverified or failed.")
            }
            if (summary === undefined) {
              throw new Error("A final escalation needs a summary.")
            }
            const existing = await store.get(missionIDValue)
            if (!existing) throw new Error("Mission not found.")
            if (existing.final !== undefined) {
              const repeated = await store.escalateFinal(missionIDValue, {
                outcome,
                summary,
              })
              if (!repeated) throw new Error("Mission not found.")
              // A retried final still owes its delivery when the first send
              // failed; sendFinal is idempotent once delivered.
              const delivered =
                existing.final.delivery === "delivered"
                  ? false
                  : await sendFinal(ctx, store, missionIDValue, undefined, ledger)
              return {
                output: {
                  missionID: missionIDValue,
                  kind: "final",
                  id: missionIDValue,
                  delivered,
                  duplicate: true,
                },
              }
            }
            if (outcome === "verified") {
              // A verified final is proof, not a claim: every order in every
              // run this coordinator rooted must carry a verified verdict and
              // a stored fingerprint that still matches the working tree.
              if (!ledger) {
                throw new Error(verifiedFinalError([]))
              }
              // Read-only fan-out runs have no declared files or acceptance
              // checks, so they are never evidence for a verified final and
              // never block one. Only write runs rooted here count.
              const rooted = (await ledger.list(existing.coordinatorSessionID)).filter(
                (run) => run.rootSessionID === existing.coordinatorSessionID && run.fanout !== true,
              )
              const bounded = rooted.slice(0, MAX_VERIFIED_RUNS)
              const runIDs = bounded.map((run) => run.id)
              if (rooted.length === 0 || rooted.length > MAX_VERIFIED_RUNS) {
                throw new Error(verifiedFinalError(runIDs))
              }
              const orders = bounded.flatMap((run) => run.orders)
              const allVerified =
                orders.length > 0 &&
                orders.every(
                  (order) =>
                    order.stage === "verified" &&
                    order.verify?.verdict === "verified" &&
                    typeof order.verify.fingerprint === "string" &&
                    order.verify.fingerprint.length > 0,
                )
              if (!allVerified) throw new Error(verifiedFinalError(runIDs))
              // Fail closed when the tree cannot be read: a proof we cannot
              // check against the present tree is not current proof.
              const current = await currentTreeFingerprint(ctx)
              if (current === undefined) throw new Error(verifiedFinalError(runIDs))
              if (
                !orders.every((order) => order.verify?.fingerprint === current)
              ) {
                throw new Error(verifiedFinalError(runIDs))
              }
            }
            const evidence = stringList(input.evidence)
            const escalated = await store.escalateFinal(missionIDValue, {
              outcome,
              summary,
              ...(evidence.length > 0 ? { evidence } : {}),
            })
            if (!escalated) throw new Error("Mission not found.")
            const delivered = await sendFinal(ctx, store, missionIDValue, undefined, ledger)
            emitDiagnostic(ctx, {
              event: "mission.escalate",
              durationMs: Date.now() - startedAt,
              outcome: "ok",
            })
            return {
              output: {
                missionID: missionIDValue,
                kind: "final",
                id: missionIDValue,
                delivered,
                duplicate: !escalated.created,
              },
            }
          }

          throw new Error('orca_escalate needs kind "decision" or "final".')
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.escalate",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "escalate_rejected",
          })
          throw error
        }
      },
    })

    editor.add({
      name: "orca_answer",
      description: ANSWER_DESCRIPTION,
      input: answerInput as any,
      output: answerOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const startedAt = Date.now()
        const input = (raw ?? {}) as {
          missionID?: unknown
          decisionID?: unknown
          answer?: unknown
        }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_answer is only available to the main Orca agent.")
          }
          const missionIDValue = nonEmpty(input.missionID, 128)
          const decisionIDValue = nonEmpty(input.decisionID, 128)
          const answer = nonEmpty(input.answer)
          if (missionIDValue === undefined || decisionIDValue === undefined || answer === undefined) {
            throw new Error("orca_answer needs a missionID, decisionID and non-empty answer.")
          }

          const mission = await store.get(missionIDValue)
          if (!mission) throw new Error("Mission not found.")
          if (mission.mainSessionID !== context.sessionID) {
            throw new Error("orca_answer is only available in the mission's main session.")
          }
          if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
            throw new Error("The mission is already finished.")
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_answer is only available in a top-level Orca session.")
          }

          const answered = await store.answerDecision(
            missionIDValue,
            decisionIDValue,
            answer,
          )
          if (!answered) throw new Error("Decision not found.")

          if (!answered.changed) {
            // A retry after a failed delivery may still owe the coordinator its
            // one answer prompt; a genuinely repeated answer stays a no-op.
            if (answered.decision.answerDelivery !== "delivered") {
              await sendAnswer(ctx, store, missionIDValue, decisionIDValue)
            }
            emitDiagnostic(ctx, {
              event: "mission.answer",
              durationMs: Date.now() - startedAt,
              outcome: "skipped",
            })
            return {
              output: {
                missionID: missionIDValue,
                decisionID: decisionIDValue,
                answered: answered.decision.status === "answered",
                changed: false,
              },
            }
          }

          await sendAnswer(ctx, store, missionIDValue, decisionIDValue)
          emitDiagnostic(ctx, {
            event: "mission.answer",
            durationMs: Date.now() - startedAt,
            outcome: "ok",
          })
          return {
            output: {
              missionID: missionIDValue,
              decisionID: decisionIDValue,
              answered: true,
              changed: true,
            },
          }
        } catch (error) {
          emitDiagnostic(ctx, {
            event: "mission.answer",
            durationMs: Date.now() - startedAt,
            outcome: "error",
            errorKind: "validation",
            errorCode: "answer_rejected",
          })
          throw error
        }
      },
    })
    editor.add({
      name: "orca_resume",
      description:
        "Main-only resume for a stalled or running mission. Records progress and prompts the coordinator once with the human's note; finished or failed missions cannot be resumed.",
      input: resumeInput as any,
      output: resumeOutput as any,
      options: { codemode: false },
      execute: async (raw, context) => {
        const input = (raw ?? {}) as { missionID?: unknown; note?: unknown }
        try {
          if (agentOf(context) !== "orca") {
            throw new Error("orca_resume is only available to the main Orca agent.")
          }
          const missionIDValue = nonEmpty(input.missionID, 128)
          const note = nonEmpty(input.note)
          if (missionIDValue === undefined || note === undefined) {
            throw new Error("orca_resume needs a missionID and a non-empty note.")
          }
          const mission = await store.get(missionIDValue)
          if (!mission) throw new Error("Mission not found.")
          if (mission.mainSessionID !== context.sessionID) {
            throw new Error("orca_resume is only available in the mission's main session.")
          }
          if (
            mission.final !== undefined ||
            mission.state === "done" ||
            mission.state === "failed"
          ) {
            throw new Error(
              `The mission is already ${mission.state}; only a stalled or running mission can be resumed.`,
            )
          }
          if (mission.state !== "stalled" && mission.state !== "running") {
            throw new Error(
              `Only a stalled or running mission can be resumed; this mission is ${mission.state}.`,
            )
          }
          const current = await ctx.session.get({ sessionID: context.sessionID })
          if (current?.parentID) {
            throw new Error("orca_resume is only available in a top-level Orca session.")
          }

          const resumed = await store.resumeMission(missionIDValue)
          if (!resumed) throw new Error("Mission not found.")
          if (resumed.final !== undefined || resumed.state === "done" || resumed.state === "failed") {
            throw new Error("The mission finished before it could be resumed.")
          }
          await deliver(
            ctx,
            resumed.coordinatorSessionID,
            [
              `[orca] Mission ${resumed.id} resumed by the human.`,
              `Goal: ${clip(resumed.goal, MAX_GOAL)}`,
              `Note: ${clip(note, MAX_QUESTION)}`,
              "Continue the mission now: resume work, or escalate a decision or final report.",
            ].join("\n"),
          )
          return {
            output: {
              missionID: missionIDValue,
              state: resumed.state,
            },
          }
        } catch (error) {
          throw error
        }
      },
    })
  })
  registrations.push(toolRegistration)

  // The idle hook sees the coordinator's own background list plus descendant
  // work. Only work the coordinator itself owns keeps the mission alive;
  // descendant-owned leftovers do not. An undefined list means an unknown host,
  // so stay silent rather than guess.
  const idleRegistration = await ctx.session.hook("experimental.idle", async (input: any) => {
    try {
      if (controller.signal.aborted) return
      const sessionID = String(input?.sessionID ?? "")
      if (sessionID.length === 0) return
      const background = input?.background
      if (background === undefined || background === null) return
      if (!Array.isArray(background)) return

      const missionRef = await store.findByCoordinator(sessionID)
      if (!missionRef) return

      const hasOwnBackground = background.some(
        (entry: any) =>
          entry !== null &&
          typeof entry === "object" &&
          String(entry.sessionID) === missionRef.coordinatorSessionID,
      )
      if (hasOwnBackground) {
        await store.recordProgress(missionRef.id)
        return
      }

      const noted = await store.noteCoordinatorIdle(missionRef.id)
      if (!noted) return
      if (noted.action === "nudge") {
        try {
          await deliver(ctx, missionRef.coordinatorSessionID, NUDGE_MESSAGE, controller.signal)
          await store.markNudgeSent(missionRef.id)
        } catch (error) {
          // A failed or aborted nudge must not leave the mission one idle from
          // stalled; release the flag so a future idle can nudge again.
          await store.releaseNudge(missionRef.id)
          console.error("[orca] failed to nudge the coordinator", error)
        }
      } else if (noted.action === "stalled") {
        try {
          await sendNotice(ctx, store, missionRef.id, "stalled", controller.signal)
        } catch (error) {
          console.error("[orca] failed to send the stalled notice", error)
        }
      }
    } catch (error) {
      console.error("[orca] failed to handle coordinator idle", error)
    }
  })
  registrations.push(idleRegistration as OrcaRegistration)

  const eventController = controller
  const consume = async (): Promise<void> => {
    try {
      const events = ctx.event.subscribe({
        types: ["session.execution.failed", "session.execution.interrupted"] as any,
        signal: eventController.signal,
      } as any)
      for await (const event of events as AsyncIterable<any>) {
        // One malformed or storage-failing event must not end consumption.
        try {
          if (eventController.signal.aborted) break
          const type = event?.type as string | undefined
          const data = event?.data ?? {}
          if (type !== "session.execution.failed" && type !== "session.execution.interrupted") {
            continue
          }
          const sessionID = data?.sessionID as string | undefined
          if (!sessionID) continue
          if (
            type === "session.execution.interrupted" &&
            (data?.reason === "shutdown" || data?.reason === "superseded")
          ) {
            continue
          }
          const missionRef = await store.findByCoordinator(sessionID)
          if (!missionRef) continue
          if (
            type === "session.execution.failed" &&
            (await isForeignCoordinatorAgentNotFound(ctx, data?.error))
          ) {
            // Another OpenCode process sharing this database may not load Orca,
            // so it cannot resolve our coordinator agent. The session is still
            // ours and healthy here; this failure is foreign, not a mission
            // failure. Record it without waking main.
            emitDiagnostic(ctx, {
              event: "mission.reconcile.error",
              outcome: "skipped",
              errorKind: "unavailable",
              errorCode: "foreign_agent_not_found",
            })
            continue
          }
          const reason =
            type === "session.execution.failed"
              ? typeof data?.error?.message === "string"
                ? data.error.message.slice(0, 500)
                : undefined
              : typeof data?.reason === "string"
                ? data.reason.slice(0, 500)
                : undefined
          const failed = await store.markCoordinatorFailed(missionRef.id, reason)
          if (failed?.notify) {
            await sendNotice(ctx, store, missionRef.id, "failed", eventController.signal)
          }
        } catch (error) {
          if (!eventController.signal.aborted) {
            console.error("[orca] failed to record coordinator failure", error)
          }
        }
      }
    } catch (error) {
      if (!eventController.signal.aborted) {
        console.error("[orca] mission event subscription ended", error)
      }
    }
  }
  const consumeTask = consume()

  // Defer one microtask so the ledger's own startup reconciliation starts
  // first; mission recovery must not delay run recovery.
  const reconcileTask = Promise.resolve()
    .then(() => reconcileMissions(ctx, store, ledger, controller.signal))
    .catch((error) => {
      if (!controller.signal.aborted) {
        console.error("[orca] mission reconciliation failed", error)
      }
    })

  return {
    stop: async () => {
      controller.abort()
      // Release any claim this generation still holds, then do not wait forever:
      // a hung storage read or host prompt must not wedge plugin unload.
      const claims = store.releaseSendingClaims().catch((error) => {
        if (!controller.signal.aborted) {
          console.warn("[orca] failed to release mission delivery claims", error)
        }
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      const bounded = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS)
      })
      try {
        await Promise.race([
          Promise.allSettled([reconcileTask, consumeTask, claims]),
          bounded,
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}
