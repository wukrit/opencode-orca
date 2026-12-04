import { resolve } from "node:path"

import type { OrcaContext, OrcaRegistration } from "../context.ts"
import { emitDiagnostic } from "../diagnostics.ts"
import { runFinalStanding, reviewRunEvidence, writeOrders } from "../report-only.ts"
import { pathMatchesScope } from "../scope.ts"
import type { LedgerStore } from "../types.ts"
import { deliver, sendAnswer, sendDecision, sendFinal, sendNotice } from "./delivery.ts"
import {
  failMission,
  isForeignCoordinatorAgentNotFound,
  nudgeCoordinator,
  reconcileMissions,
  returnedOrdersFor,
} from "./lifecycle.ts"
import type { MissionLedger } from "./lifecycle.ts"
import type { MissionStore } from "./store-mutations.ts"
import type { MissionIsolation, MissionRecord, MissionWorktree } from "./types.ts"
import {
  MAX_GOAL,
  MAX_OPTIONS_IN_REF,
  MAX_QUESTION,
  MAX_SUMMARY,
  MAX_VERIFIED_RUNS,
  STOP_TIMEOUT_MS,
} from "./types.ts"
import { clip, missionID, nonEmpty, stringList } from "./util.ts"
import {
  checkWorktreeProof,
  createMissionWorktree,
  isWorktreeIsolation,
  missionTreeFingerprint,
  missionWorktreeProblem,
  worktreeMessageLine,
  type BaseCheckout,
  type GitRunner,
} from "./worktree.ts"

const DELEGATE_DESCRIPTION =
  "Delegate a whole mission to a dedicated Orca coordinator that plans, dispatches workers, verifies and fixes. isolation: shared (default) runs in the calling checkout; worktree creates a linked git worktree on a new orca/<short mission id> branch from the main session's HEAD and locates the coordinator there. Returns the mission and coordinator session ids, plus isolation and (for worktree) the worktree path and branch; the main session wakes only for a decision, a stalled or failed notice, or the final report."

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
    isolation: {
      type: "string",
      enum: ["shared", "worktree"],
      description:
        "shared (default) runs in the calling checkout; worktree creates a linked git worktree on a new orca/<short mission id> branch from the main session's HEAD and locates the coordinator there.",
    },
  },
  required: ["goal", "brief"],
  additionalProperties: false,
} as const

const delegateOutput = {
  type: "object",
  properties: {
    missionID: { type: "string" },
    coordinatorSessionID: { type: "string" },
    isolation: { type: "string", enum: ["shared", "worktree"] },
    worktree: {
      type: "object",
      properties: {
        directory: { type: "string" },
        branch: { type: "string" },
        baseDirectory: { type: "string" },
        baseBranch: { type: "string" },
        baseHead: { type: "string" },
        baseDirty: {
          type: "boolean",
          description:
            "Read-only snapshot at delegate time; uncommitted base changes are not included in the worktree.",
        },
        baseNotice: { type: "string" },
      },
      required: ["directory", "branch", "baseHead", "baseNotice"],
      additionalProperties: false,
    },
  },
  required: ["missionID", "coordinatorSessionID", "isolation"],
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
  ledger?: MissionLedger
  /** Experimental: create the coordinator as a native child of the main session. */
  coordinatorParent?: boolean
  /** Plugin default for `orca_delegate({ isolation })`; `shared` when unset. */
  missionIsolation?: MissionIsolation
  /** Test seam for the local git commands used by worktree isolation. */
  git?: GitRunner
}

function dirtyBaseLine(dirty: boolean | undefined): string {
  if (dirty === true) {
    return "The base checkout has uncommitted changes; they are not included in this worktree."
  }
  if (dirty === false) {
    return "The base checkout had no uncommitted changes when this worktree was created."
  }
  return "Uncommitted changes in the base checkout, if any, are not included in this worktree."
}

function firstPrompt(
  goal: string,
  brief: string,
  acceptance: string[],
  worktree?: { worktree: MissionWorktree; base: BaseCheckout },
): string {
  return [
    `Goal: ${goal}`,
    "",
    brief,
    ...(acceptance.length > 0
      ? ["", "Acceptance:", ...acceptance.map((entry) => `- ${entry}`)]
      : []),
    ...(worktree !== undefined
      ? [
          "",
          "Worktree isolation:",
          `- Work directory: ${worktree.worktree.directory}`,
          `- Branch: ${worktree.worktree.branch}`,
          `- Base: ${worktree.base.baseBranch !== undefined ? `${worktree.base.baseBranch} @ ` : ""}${worktree.base.baseHead}`,
          `- ${dirtyBaseLine(worktree.base.dirty)}`,
          "Work only inside this worktree; the base checkout must never be modified; you may commit on the mission branch only if the brief grants commit; never merge, fast-forward or push into the base branch; never delete the worktree or branch.",
          "If you commit or otherwise change the tree, run orca_verify on every run (including review-only runs) again AFTER the last commit/change, before sending a verified final.",
        ]
      : []),
  ].join("\n")
}

function withWorktreePath(error: unknown, worktree: MissionWorktree): Error {
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(
    `${reason} The mission worktree remains at ${worktree.directory} on branch ${worktree.branch}; nothing was deleted.`,
  )
}

const REVERIFY_AFTER_COMMIT =
  "If you committed or changed the tree, run orca_verify on every run again AFTER the last commit/change, before sending a verified final."

function verifiedFinalError(runIDs: string[], worktree = false): string {
  const runs = runIDs.length > 0 ? runIDs.join(", ") : "none"
  return [
    "A verified final needs at least one proof run rooted at this coordinator: every write order",
    'must be in stage "verified", every report-only order must be "reviewed", no rooted run may be',
    "blocking, and every write order's stored fingerprint must still match the current tree",
    "(read-only fan-out and review-only runs are neutral).",
    ...(worktree ? [REVERIFY_AFTER_COMMIT] : []),
    `Run orca_verify({ runID }) for each run (${runs}) or report outcome "unverified".`,
  ].join(" ")
}

function worktreeVerifiedFinalError(runIDs: string[], reasons: string[]): string {
  return [
    "A verified final for a worktree mission needs the worktree proof to be current:",
    reasons.join("; ") + ".",
    REVERIFY_AFTER_COMMIT,
    `Re-check the worktree runs (${runIDs.length > 0 ? runIDs.join(", ") : "none"}) or report outcome "unverified".`,
  ].join(" ")
}

function reviewEvidenceError(
  runIDs: string[],
  staleFingerprint: boolean,
  outside: string[],
): string {
  const runs = runIDs.length > 0 ? runIDs.join(", ") : "none"
  return [
    `Review-run evidence is not current for run(s) ${runs}:`,
    ...(staleFingerprint
      ? ["a review run has no current stored fingerprint matching the present tree."]
      : []),
    ...(outside.length > 0
      ? [
          `Review paths covered by no verified write order: ${outside.join(", ")}.`,
        ]
      : []),
    "Re-run orca_verify on the review run(s) after the last change, or report outcome \"unverified\".",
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
          isolation?: unknown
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
          const requestedIsolation = input.isolation
          if (requestedIsolation !== undefined && !isWorktreeIsolation(requestedIsolation)) {
            throw new Error('orca_delegate isolation must be "shared" or "worktree".')
          }
          const configuredIsolation: MissionIsolation = isWorktreeIsolation(options.missionIsolation)
            ? options.missionIsolation
            : "shared"
          const isolation: MissionIsolation = isWorktreeIsolation(requestedIsolation)
            ? requestedIsolation
            : configuredIsolation
          const missionIDValue = missionID()

          if (isolation === "worktree" && coordinatorParent) {
            throw new Error(
              "coordinatorParent cannot be combined with worktree isolation: a parentID session ignores the worktree location. Use shared isolation or disable coordinatorParent.",
            )
          }

          let worktree: MissionWorktree | undefined
          let worktreeBase: BaseCheckout | undefined
          if (isolation === "worktree") {
            // Fail closed: no coordinator and no mission record exist yet, so a
            // failed worktree never leaves an orphaned session behind. A
            // worktree the host did create is retained and reported.
            const createdWorktree = await createMissionWorktree(
              ctx,
              { missionID: missionIDValue, mainSession: current },
              { ...(options.git !== undefined ? { git: options.git } : {}) },
            )
            worktree = createdWorktree.worktree
            worktreeBase = createdWorktree.base
          }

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
          // Children inherit the coordinator's location, so dispatch baselines
          // and verification all operate inside the mission worktree.
          if (worktree !== undefined) {
            createInput.location = { directory: worktree.directory }
          }
          let created: { id: unknown }
          try {
            created = await ctx.session.create(createInput as any)
          } catch (error) {
            throw worktree !== undefined ? withWorktreePath(error, worktree) : error
          }
          const coordinatorSessionID = String(created.id)
          if (worktree !== undefined) {
            // The coordinator must actually be located in the mission
            // worktree; its children, baselines and verification depend on it.
            let located = (created as { location?: { directory?: unknown } }).location?.directory
            if (typeof located !== "string" || located.length === 0) {
              try {
                const readBack = await ctx.session.get({ sessionID: coordinatorSessionID })
                located = (readBack as { location?: { directory?: unknown } } | undefined)
                  ?.location?.directory
              } catch {
                located = undefined
              }
            }
            if (typeof located !== "string" || resolve(located) !== resolve(worktree.directory)) {
              let removalNote = ""
              try {
                await ctx.session.remove({ sessionID: coordinatorSessionID })
              } catch (removeError) {
                const reason = removeError instanceof Error ? removeError.message : String(removeError)
                removalNote = ` The coordinator session ${coordinatorSessionID} could not be removed: ${reason}.`
                console.warn(
                  `[orca] failed to remove unlocated coordinator session ${coordinatorSessionID}`,
                  removeError,
                )
              }
              throw withWorktreePath(
                new Error(
                  `The coordinator session ${coordinatorSessionID} could not be located in the mission worktree.${removalNote}`,
                ),
                worktree,
              )
            }
          }
          let mission: MissionRecord
          try {
            mission = await store.create({
              id: missionIDValue,
              mainSessionID: context.sessionID,
              coordinatorSessionID,
              goal,
              brief,
              acceptance,
              isolation,
              ...(worktree !== undefined ? { worktree } : {}),
            })
          } catch (error) {
            // The coordinator was created but never recorded; it has no mission
            // and must not be left running as an orphan.
            let removalNote = ""
            try {
              await ctx.session.remove({ sessionID: coordinatorSessionID })
            } catch (removeError) {
              const reason = removeError instanceof Error ? removeError.message : String(removeError)
              removalNote = ` The orphan coordinator session ${coordinatorSessionID} could not be removed: ${reason}.`
              console.warn(
                `[orca] failed to remove orphan coordinator session ${coordinatorSessionID}`,
                removeError,
              )
            }
            const wrapped = worktree !== undefined ? withWorktreePath(error, worktree) : error
            if (removalNote.length === 0) throw wrapped
            throw new Error(`${wrapped instanceof Error ? wrapped.message : String(wrapped)}${removalNote}`)
          }

          // Do not await the coordinator's first execution: delegation is a
          // hand-off, not a blocking tool call. Promise.resolve().then(...)
          // converts a synchronous host throw into the same rejection path.
          void Promise.resolve()
            .then(() =>
              ctx.session.prompt({
                sessionID: coordinatorSessionID,
                text: firstPrompt(
                  goal,
                  brief,
                  acceptance,
                  worktree !== undefined && worktreeBase !== undefined
                    ? { worktree, base: worktreeBase }
                    : undefined,
                ),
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
              isolation,
              ...(worktree !== undefined
                ? {
                    worktree: {
                      ...worktree,
                      ...(worktreeBase?.dirty !== undefined
                        ? { baseDirty: worktreeBase.dirty }
                        : {}),
                      ...(worktreeBase !== undefined
                        ? { baseNotice: dirtyBaseLine(worktreeBase.dirty) }
                        : {}),
                    },
                  }
                : {}),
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
              // A verified final is proof, not a claim: over every run this
              // coordinator rooted, none may be blocking and at least one must
              // be proof. Neutral fan-out/review-only runs neither count nor
              // block. Every write order of every proof run must still match
              // the current mission tree; report-only orders need no fingerprint.
              const worktreeMission = existing.isolation === "worktree"
              const worktreeProblem = missionWorktreeProblem(existing)
              if (worktreeProblem !== undefined) {
                throw new Error(worktreeVerifiedFinalError([], [worktreeProblem]))
              }
              if (!ledger) {
                throw new Error(verifiedFinalError([], worktreeMission))
              }
              const rooted = (await ledger.list(existing.coordinatorSessionID)).filter(
                (run) => run.rootSessionID === existing.coordinatorSessionID,
              )
              const runIDs = rooted.map((run) => run.id)
              if (rooted.length === 0) {
                throw new Error(verifiedFinalError(runIDs, worktreeMission))
              }
              const standings = rooted.map((run) => ({ run, standing: runFinalStanding(run) }))
              if (standings.some((entry) => entry.standing === "blocking")) {
                throw new Error(verifiedFinalError(runIDs, worktreeMission))
              }
              const proofRuns = standings
                .filter((entry) => entry.standing === "proof")
                .map((entry) => entry.run)
              if (proofRuns.length === 0 || proofRuns.length > MAX_VERIFIED_RUNS) {
                throw new Error(verifiedFinalError(runIDs, worktreeMission))
              }
              const orders = proofRuns.flatMap((run) => writeOrders(run))
              const allVerified =
                orders.length > 0 &&
                orders.every(
                  (order) =>
                    order.stage === "verified" &&
                    order.verify?.verdict === "verified" &&
                    typeof order.verify.fingerprint === "string" &&
                    order.verify.fingerprint.length > 0,
                )
              if (!allVerified) throw new Error(verifiedFinalError(runIDs, worktreeMission))
              // Fail closed when the tree cannot be read: a proof we cannot
              // check against the present tree is not current proof. A worktree
              // mission compares against its own checkout, not the base tree.
              const current = await missionTreeFingerprint(ctx, existing)
              if (current === undefined) {
                throw new Error(verifiedFinalError(runIDs, worktreeMission))
              }
              if (!orders.every((order) => order.verify?.fingerprint === current)) {
                throw new Error(verifiedFinalError(runIDs, worktreeMission))
              }
              if (worktreeMission) {
                const worktree = existing.worktree
                if (worktree === undefined) {
                  throw new Error(
                    worktreeVerifiedFinalError(runIDs, [
                      "the mission's worktree record is missing or invalid",
                    ]),
                  )
                }
                const proof = checkWorktreeProof(
                  worktree,
                  orders,
                  { ...(options.git !== undefined ? { git: options.git } : {}) },
                )
                if (!proof.ok) {
                  throw new Error(worktreeVerifiedFinalError(runIDs, proof.reasons))
                }
              }

              // A review-only run is neutral for the proof count, but its
              // evidence must still describe the present tree. Otherwise a
              // stray change from a review could be laundered through a later
              // write run's baseline.
              const reviewRunIDs = new Set<string>()
              const outsidePaths = new Set<string>()
              let staleReviewFingerprint = false
              for (const run of rooted) {
                const evidence = reviewRunEvidence(run)
                if (evidence === undefined) continue
                const stale = evidence.fingerprints.some(
                  (fingerprint) =>
                    typeof fingerprint !== "string" ||
                    fingerprint.length === 0 ||
                    fingerprint !== current,
                )
                const outside = evidence.unattributed.filter(
                  (path) =>
                    !orders.some((order) =>
                      order.files.some((scope) => pathMatchesScope(path, scope)),
                    ),
                )
                if (!stale && outside.length === 0) continue
                reviewRunIDs.add(run.id)
                if (stale) staleReviewFingerprint = true
                for (const path of outside) outsidePaths.add(path)
              }
              if (reviewRunIDs.size > 0) {
                throw new Error(
                  reviewEvidenceError(
                    [...reviewRunIDs],
                    staleReviewFingerprint,
                    [...outsidePaths].sort(),
                  ),
                )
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
              ...(worktreeMessageLine(resumed) !== undefined
                ? [worktreeMessageLine(resumed)!]
                : []),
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
          // Name returned reports the coordinator has not verified, collected
          // or already been told about, so a post-idle turn resumes from the
          // ledger. A bounded, abortable read: a failed scan falls back to the
          // generic text and never blocks the nudge. Announced fan-out reports
          // are recorded only after the prompt resolves.
          const returned = await returnedOrdersFor(
            ledger,
            missionRef.coordinatorSessionID,
            controller.signal,
          )
          await nudgeCoordinator(
            ctx,
            store,
            noted.mission,
            returned ?? { orders: [], truncated: false },
            ledger,
            controller.signal,
          )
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
