import {
  MissionStoreCore,
  claimAnswerDelivery,
  claimDelivery,
  nudgeClaimOwner,
  parseNudgeClaimOwner,
  settleAnswerDelivery,
  settleDelivery,
} from "./store.ts"
import type {
  MissionDecision,
  MissionFinalOutcome,
  MissionLookup,
  MissionRecord,
} from "./types.ts"
import { MAX_RESUMES } from "./types.ts"
import { decisionID } from "./util.ts"

/**
 * How long a `pending` nudge claim owned by another process instance may
 * survive before this process treats it as a crash remnant. This is not a
 * timer: it is only compared when a startup pass reads the record. A live
 * process resolves its claim (send or release) in one host call, so anything
 * this old cannot still be in flight.
 */
export const NUDGE_CLAIM_STALE_MS = 60_000

/**
 * Mutations and delivery state transitions for a mission record. Split from the
 * core store so the persisted record model and the lifecycle transitions stay
 * readable; the public class is still a single `MissionStore`.
 */
export class MissionStore extends MissionStoreCore implements MissionLookup {
  /** The claim this process instance holds while a nudge is in flight. */
  private get nudgeOwner(): string {
    return nudgeClaimOwner(this.processInstance, this.generation)
  }

  /**
   * True when the record's `pending` nudge is provably ours or another live
   * process's. The claim is persisted on the record, so this answer is the same
   * in a second OpenCode process sharing the storage.
   */
  private nudgeClaimIsLive(mission: MissionRecord): boolean {
    const owner = parseNudgeClaimOwner(mission.nudgeDeliveryOwner)
    if (owner === undefined) return false
    if (owner.instance !== this.processInstance) {
      // Another process: live unless its attempt is old enough to be a crash.
      return (
        mission.nudgeAttemptAt !== undefined &&
        Date.now() - mission.nudgeAttemptAt < NUDGE_CLAIM_STALE_MS
      )
    }
    // Same process: only this shared state's generation can still be sending.
    return owner.generation === this.generation
  }

  /**
   * True when the record's delivered nudge was sent by this process's shared
   * state. Identity, not timestamps: two processes restarting in the same
   * millisecond must still be told apart.
   */
  private nudgeWasSentHere(mission: MissionRecord): boolean {
    const owner = parseNudgeClaimOwner(mission.nudgeDeliveryOwner)
    return (
      owner !== undefined &&
      owner.instance === this.processInstance &&
      owner.generation === this.generation
    )
  }

  /** Drop a `pending` nudge claim, leaving a delivered one (`nudgedAt`) alone. */
  private clearPendingNudge(mission: MissionRecord): void {
    mission.nudgeDelivery = undefined
    mission.nudgeDeliveryOwner = undefined
    mission.nudgeAttemptAt = undefined
  }

  /** Claim the nudge on this record. Persisted by the caller. */
  private claimNudge(mission: MissionRecord): void {
    mission.nudgeDelivery = "pending"
    mission.nudgeDeliveryOwner = this.nudgeOwner
    mission.nudgeAttemptAt = Date.now()
  }

  /** Any accepted escalation or answer clears a pending nudge and revives a stall. */
  private progress(mission: MissionRecord): boolean {
    let changed = false
    if (mission.nudgedAt !== undefined || mission.nudgeDelivery !== undefined) {
      mission.nudgedAt = undefined
      this.clearPendingNudge(mission)
      changed = true
    }
    if (mission.state === "stalled") {
      mission.state = "running"
      mission.resumedAt = [...(mission.resumedAt ?? []), Date.now()].slice(-MAX_RESUMES)
      // A revival answers the stall: an undelivered notice must never arrive
      // after the coordinator is working again.
      const stalled = mission.notices.stalled
      if (stalled !== undefined && stalled.delivery !== "delivered") {
        settleDelivery(stalled, "delivered")
      }
      changed = true
    }
    return changed
  }

  /**
   * Persist a decision. An identical question that is still open is the same
   * decision, not a new one; this is what makes a retried escalate call quiet.
   * A final (or a failed mission) closes the door on new decisions.
   */
  async addDecision(
    id: string,
    input: { question: string; options: string[]; recommendation?: string },
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; created: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        throw new Error(
          "The mission is already finished; a decision cannot be recorded after its final report.",
        )
      }
      const duplicate = mission.decisions.find(
        (decision) => decision.status === "open" && decision.question === input.question,
      )
      if (duplicate) {
        if (this.progress(mission)) {
          mission.state = "needs-decision"
          mission.updatedAt = Date.now()
          mission.revision += 1
          await this.persistRecord(id, mission)
        }
        return { mission, decision: duplicate, created: false }
      }

      const decision: MissionDecision = {
        id: decisionID(),
        question: input.question,
        options: [...input.options],
        ...(input.recommendation !== undefined
          ? { recommendation: input.recommendation }
          : {}),
        status: "open",
        delivery: "pending",
        at: Date.now(),
      }
      this.progress(mission)
      mission.decisions.push(decision)
      mission.state = "needs-decision"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, created: true }
    })
  }

  /**
   * Atomically claim the next delivery attempt of a decision message. Returns
   * `deliver: false` for a delivery already made or still in flight in this
   * process; a stale `sending` claim from a crashed process is taken over. A
   * final closes every open decision first, so a superseded decision is never
   * claimed.
   */
  async claimDecisionDelivery(
    id: string,
    decisionIDValue: string,
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (!decision) return undefined
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed" ||
        decision.status !== "open"
      ) {
        return { mission, decision, deliver: false }
      }
      if (!claimDelivery(decision, this.generation)) {
        return { mission, decision, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, deliver: true }
    })
  }

  /** Persist success only after the host enqueue resolved. */
  async markDecisionDelivered(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleDelivery(decision, "delivered")
    })
  }

  /** Release a claimed delivery that could not be sent, so a retry can claim it. */
  async releaseDecisionDelivery(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleDelivery(decision, "pending")
    })
  }

  async answerDecision(
    id: string,
    decisionIDValue: string,
    answer: string,
  ): Promise<
    | {
        mission: MissionRecord
        decision: MissionDecision
        changed: boolean
      }
    | undefined
  > {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        throw new Error("The mission is already finished; an answer cannot revive it.")
      }
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (!decision) return undefined
      if (decision.status === "answered") {
        const changed = this.progress(mission)
        if (changed) {
          mission.updatedAt = Date.now()
          mission.revision += 1
          await this.persistRecord(id, mission)
        }
        return { mission, decision, changed: false }
      }
      if (decision.status === "superseded") {
        throw new Error("That decision was closed by the mission's final report.")
      }
      decision.status = "answered"
      decision.answer = answer
      decision.answeredAt = Date.now()
      decision.answerDelivery = "pending"
      decision.answerDeliveryOwner = undefined
      decision.answerDeliveryAttemptAt = undefined
      this.progress(mission)
      // Derive state from terminal evidence, never from the previous value, so
      // a stray answer cannot flip a finished mission back to running.
      mission.state = mission.decisions.some((entry) => entry.status === "open")
        ? "needs-decision"
        : "running"
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, changed: true }
    })
  }

  async claimAnswerDelivery(
    id: string,
    decisionIDValue: string,
  ): Promise<{ mission: MissionRecord; decision: MissionDecision; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      // An answer accepted before a final still owes its at-least-once delivery;
      // a new answer after a final is rejected before it can be recorded. A
      // mission that finished first must not tell a finished coordinator to
      // continue, so the pending answer is simply not delivered.
      if (!decision || decision.status !== "answered") {
        return undefined
      }
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed"
      ) {
        return { mission, decision, deliver: false }
      }
      if (!claimAnswerDelivery(decision, this.generation)) {
        return { mission, decision, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, decision, deliver: true }
    })
  }

  async markAnswerDelivered(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleAnswerDelivery(decision, "delivered")
    })
  }

  async releaseAnswerDelivery(id: string, decisionIDValue: string): Promise<void> {
    await this.update(id, (mission) => {
      const decision = mission.decisions.find((entry) => entry.id === decisionIDValue)
      if (decision) settleAnswerDelivery(decision, "pending")
    })
  }

  /**
   * Persist the first final report. A later call is a no-op: the first final is
   * the mission's result, even when a retry races it with different wording.
   * Storing a final atomically supersedes every still-open decision.
   */
  async escalateFinal(
    id: string,
    input: { outcome: MissionFinalOutcome; summary: string; evidence?: string[] },
  ): Promise<{ mission: MissionRecord; created: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined) return { mission, created: false }
      if (mission.state === "failed") {
        throw new Error(
          "The mission has already failed; a final report cannot replace the failure notice.",
        )
      }
      mission.final = {
        outcome: input.outcome,
        summary: input.summary,
        ...(input.evidence !== undefined && input.evidence.length > 0
          ? { evidence: [...input.evidence] }
          : {}),
        delivery: "pending",
        at: Date.now(),
      }
      for (const decision of mission.decisions) {
        if (decision.status === "open") decision.status = "superseded"
      }
      mission.state = input.outcome === "failed" ? "failed" : "done"
      mission.nudgedAt = undefined
      mission.nudgeDelivery = undefined
      mission.nudgeDeliveryOwner = undefined
      mission.nudgeAttemptAt = undefined
      const stalledNotice = mission.notices.stalled
      if (stalledNotice !== undefined && stalledNotice.delivery !== "delivered") {
        settleDelivery(stalledNotice, "delivered")
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, created: true }
    })
  }

  async claimFinalDelivery(
    id: string,
  ): Promise<{ mission: MissionRecord; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission?.final) return undefined
      if (!claimDelivery(mission.final, this.generation)) {
        return { mission, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, deliver: true }
    })
  }

  async markFinalDelivered(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final) settleDelivery(mission.final, "delivered")
    })
  }

  async releaseFinalDelivery(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final) settleDelivery(mission.final, "pending")
    })
  }

  async markCoordinatorFailed(
    id: string,
    reason?: string,
  ): Promise<{ mission: MissionRecord; notify: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined || mission.state === "done") {
        return { mission, notify: false }
      }
      if (mission.notices.failed !== undefined) {
        return { mission, notify: false }
      }
      mission.notices.failed = {
        at: Date.now(),
        delivery: "pending",
        ...(reason !== undefined ? { reason } : {}),
      }
      // A failed mission has nobody left to answer an open decision.
      for (const decision of mission.decisions) {
        if (decision.status === "open") decision.status = "superseded"
      }
      if (mission.state === "stalled") {
        const stalled = mission.notices.stalled
        if (stalled !== undefined && stalled.delivery !== "delivered") {
          settleDelivery(stalled, "delivered")
        }
      }
      mission.state = "failed"
      mission.nudgedAt = undefined
      mission.nudgeDelivery = undefined
      mission.nudgeDeliveryOwner = undefined
      mission.nudgeAttemptAt = undefined
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, notify: true }
    })
  }

  async claimNoticeDelivery(
    id: string,
    kind: "stalled" | "failed",
  ): Promise<{ mission: MissionRecord; deliver: boolean } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      const notice = mission?.notices[kind]
      if (!mission || !notice) return undefined
      // A final report supersedes any notice that is still waiting.
      if (mission.final !== undefined) return { mission, deliver: false }
      // A notice is only true while its state holds: a revived mission must not
      // send a stale stall, and a failed mission's state is terminal.
      if (kind === "stalled" && (mission.state !== "stalled" || mission.notices.failed !== undefined)) {
        return { mission, deliver: false }
      }
      if (kind === "failed" && mission.state !== "failed") {
        return { mission, deliver: false }
      }
      if (!claimDelivery(notice, this.generation)) {
        return { mission, deliver: false }
      }
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, deliver: true }
    })
  }

  async markNoticeDelivered(id: string, kind: "stalled" | "failed"): Promise<void> {
    await this.update(id, (mission) => {
      const notice = mission.notices[kind]
      if (notice) settleDelivery(notice, "delivered")
    })
  }

  async releaseNoticeDelivery(id: string, kind: "stalled" | "failed"): Promise<void> {
    await this.update(id, (mission) => {
      const notice = mission.notices[kind]
      if (notice) settleDelivery(notice, "pending")
    })
  }

  /**
   * Record a coordinator idle. Returns `nudge` for the first idle with no work,
   * `stalled` for the next one, and `silent` while workers, a decision or a
   * final report legitimately explain the idle.
   */
  async noteCoordinatorIdle(
    id: string,
  ): Promise<{ mission: MissionRecord; action: "nudge" | "stalled" | "silent" } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined) return { mission, action: "silent" }
      if (mission.state === "done" || mission.state === "failed") {
        return { mission, action: "silent" }
      }
      if (mission.decisions.some((decision) => decision.status === "open")) {
        return { mission, action: "silent" }
      }
      // A mission that already stalled waits for a progress transition; this
      // idle is not a second notice.
      if (mission.state === "stalled") return { mission, action: "silent" }
      // A nudge prompt already in flight: do not stall or double-send it. A
      // pending claim whose owner is gone (a crashed process) was never sent,
      // so it falls through to a fresh nudge below instead of stalling.
      if (mission.nudgeDelivery === "pending") {
        if (this.nudgeClaimIsLive(mission)) return { mission, action: "silent" }
        this.clearPendingNudge(mission)
      }
      if (mission.nudgedAt !== undefined) {
        mission.notices.stalled = { at: Date.now(), delivery: "pending" }
        mission.state = "stalled"
        mission.nudgeDelivery = undefined
        mission.nudgeDeliveryOwner = undefined
        mission.nudgeAttemptAt = undefined
        mission.updatedAt = Date.now()
        mission.revision += 1
        await this.persistRecord(id, mission)
        return { mission, action: "stalled" }
      }

      // Claim the nudge, but treat it as sent only after the prompt resolves.
      this.claimNudge(mission)
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, action: "nudge" }
    })
  }

  /**
   * Startup liveness nudge: only the first quiet idle nudges. A mission already
   * nudged or stalled waits for a real idle transition instead of double-waking.
   *
   * A `pending` claim is sent at most once per quiet period: a claim a live
   * process instance holds stays silent, so two setups (or two reconcile passes
   * over one storage) cannot each nudge. A claim whose owner is gone is taken
   * over here, because startup is the only retry a crashed nudge gets.
   */
  async nudgeIfQuiet(
    id: string,
  ): Promise<{ mission: MissionRecord; action: "nudge" | "silent" } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (
        mission.final !== undefined ||
        mission.notices.failed !== undefined ||
        mission.state === "done" ||
        mission.state === "failed" ||
        mission.state === "stalled" ||
        mission.nudgedAt !== undefined ||
        mission.decisions.some((decision) => decision.status === "open")
      ) {
        return { mission, action: "silent" }
      }
      if (mission.nudgeDelivery === "pending" && this.nudgeClaimIsLive(mission)) {
        return { mission, action: "silent" }
      }
      this.claimNudge(mission)
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, action: "nudge" }
    })
  }

  /**
   * Release a nudge claim whose owner is gone, so the next quiet idle retries
   * it. A claim this process instance holds (or that another process instance
   * claimed within `NUDGE_CLAIM_STALE_MS`) is an in-flight send and is kept, so
   * a second setup or a second OpenCode process cannot release it and nudge
   * again. A record whose nudge was already delivered (`nudgedAt`) is never
   * treated as a crash remnant.
   */
  async releaseStaleNudge(id: string): Promise<void> {
    await this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return
      if (mission.nudgeDelivery !== "pending" || mission.nudgedAt !== undefined) return
      if (this.nudgeClaimIsLive(mission)) return
      this.clearPendingNudge(mission)
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
    })
  }

  /**
   * Startup's "still idles" case: a nudge was delivered in an earlier quiet
   * period, the coordinator is idle again, no work or decision explains it, and
   * the idle event that should have stalled the mission was lost (a restart).
   * Stall it once with one stalled notice. Never a nudge and never a second
   * notice: the record must already be nudged, not pending, and not stalled.
   *
   * A nudge this process's shared state sent is never a stall candidate: its
   * prompt may still be queued and unprocessed, so stalling it here would race
   * a nudge just sent. The persisted claim owner names the sender, so only a
   * nudge from an earlier process or an earlier store generation stalls. A
   * missing owner is a legacy record, treated as an earlier process just as the
   * old wall-clock cutoff did.
   */
  async stallIfNudgedQuiet(
    id: string,
  ): Promise<{ mission: MissionRecord; action: "stalled" | "silent" } | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (mission.final !== undefined) return { mission, action: "silent" }
      if (
        mission.state === "done" ||
        mission.state === "failed" ||
        mission.state === "stalled"
      ) {
        return { mission, action: "silent" }
      }
      if (mission.notices.failed !== undefined) return { mission, action: "silent" }
      if (mission.decisions.some((decision) => decision.status === "open")) {
        return { mission, action: "silent" }
      }
      if (mission.nudgeDelivery === "pending") return { mission, action: "silent" }
      if (mission.nudgedAt === undefined || this.nudgeWasSentHere(mission)) {
        return { mission, action: "silent" }
      }
      mission.notices.stalled = { at: Date.now(), delivery: "pending" }
      mission.state = "stalled"
      mission.nudgeDelivery = undefined
      mission.nudgeDeliveryOwner = undefined
      mission.nudgeAttemptAt = undefined
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return { mission, action: "stalled" }
    })
  }

  /** Persist a successfully delivered nudge, so the next idle can stall it. */
  async markNudgeSent(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.final !== undefined || mission.state === "done" || mission.state === "failed") {
        return
      }
      mission.nudgedAt = Date.now()
      mission.nudgeDelivery = "sent"
      // Keep the owner that claimed this nudge: it names the process and store
      // generation that sent it, so a later startup can tell its own nudge from
      // an earlier process's by identity rather than by wall-clock equality.
      mission.nudgeDeliveryOwner = this.nudgeOwner
      mission.nudgeAttemptAt = undefined
    })
  }

  /** Own background work is progress: clear the nudge flag and revive a stall. */
  async recordProgress(id: string): Promise<MissionRecord | undefined> {
    return this.enqueue(id, async () => {
      const mission = await this.get(id)
      if (!mission) return undefined
      if (
        mission.final !== undefined ||
        mission.state === "done" ||
        mission.state === "failed"
      ) {
        return mission
      }
      if (!this.progress(mission)) return mission
      mission.updatedAt = Date.now()
      mission.revision += 1
      await this.persistRecord(id, mission)
      return mission
    })
  }

  /**
   * Accepted dispatch/verify progress, addressed by coordinator session. A map
   * hit is cheap; a miss falls back to the same one-shot keyed lookup, then the
   * method is a no-op for unknown or terminal missions.
   */
  async noteProgress(coordinatorSessionID: string): Promise<void> {
    await this.ensureShared()
    let id = this.shared.coordinators.get(coordinatorSessionID)
    if (id === undefined) {
      const ref = await this.findByCoordinator(coordinatorSessionID)
      id = ref?.id
    }
    if (id !== undefined) await this.recordProgress(id)
  }

  /** Main-session resume: revive a stalled/running mission and prompt once. */
  async resumeMission(id: string): Promise<MissionRecord | undefined> {
    return this.recordProgress(id)
  }

  /**
   * Release a nudge whose send failed, so the mission is not one idle from
   * stalled. A crash remnant is `pending` with no delivered time regardless of
   * the record's state; only a delivered nudge is limited to a running mission.
   */
  async releaseNudge(id: string): Promise<void> {
    await this.update(id, (mission) => {
      if (mission.nudgeDelivery === "pending" && mission.nudgedAt === undefined) {
        this.clearPendingNudge(mission)
        return
      }
      if (mission.state === "running") {
        mission.nudgedAt = undefined
        this.clearPendingNudge(mission)
      }
    })
  }

  /**
   * Release every claim this generation still holds. Called on stop so a send
   * that hung past the abort cannot leave a `sending` claim that blocks a retry
   * in the next process generation.
   */
  async releaseSendingClaims(): Promise<void> {
    await this.ensureShared()
    const generation = this.shared.generation
    for (const id of [...this.shared.missions.keys()]) {
      try {
        // Shutdown must not rewrite and announce every mission: only a record
        // that actually holds a claim owned by this generation needs a write.
        const mission = await this.get(id)
        if (!mission || !this.hasSendingClaim(mission, generation)) continue
        await this.update(id, (next) => {
          const nudgeOwner = parseNudgeClaimOwner(next.nudgeDeliveryOwner)
          if (
            next.nudgeDelivery === "pending" &&
            nudgeOwner?.generation === generation &&
            nudgeOwner.instance === this.processInstance
          ) {
            this.clearPendingNudge(next)
          }
          for (const decision of next.decisions) {
            if (decision.delivery === "sending" && decision.deliveryOwner === generation) {
              settleDelivery(decision, "pending")
            }
            if (
              decision.answerDelivery === "sending" &&
              decision.answerDeliveryOwner === generation
            ) {
              settleAnswerDelivery(decision, "pending")
            }
          }
          if (
            next.final !== undefined &&
            next.final.delivery === "sending" &&
            next.final.deliveryOwner === generation
          ) {
            settleDelivery(next.final, "pending")
          }
          for (const kind of ["stalled", "failed"] as const) {
            const notice = next.notices[kind]
            if (
              notice !== undefined &&
              notice.delivery === "sending" &&
              notice.deliveryOwner === generation
            ) {
              settleDelivery(notice, "pending")
            }
          }
        })
      } catch {
        // A storage failure during shutdown must not hang stop().
      }
    }
  }

  /** True when this generation owns an in-flight delivery on the record. */
  private hasSendingClaim(mission: MissionRecord, generation: string): boolean {
    const nudgeOwner = parseNudgeClaimOwner(mission.nudgeDeliveryOwner)
    if (
      mission.nudgeDelivery === "pending" &&
      nudgeOwner?.generation === generation &&
      nudgeOwner.instance === this.processInstance
    ) {
      return true
    }
    const held = (fields: {
      delivery?: string
      deliveryOwner?: string
    }): boolean =>
      fields.delivery === "sending" && fields.deliveryOwner === generation
    for (const decision of mission.decisions) {
      if (held(decision)) return true
      if (
        decision.answerDelivery === "sending" &&
        decision.answerDeliveryOwner === generation
      ) {
        return true
      }
    }
    if (mission.final !== undefined && held(mission.final)) return true
    for (const kind of ["stalled", "failed"] as const) {
      const notice = mission.notices[kind]
      if (notice !== undefined && held(notice)) return true
    }
    return false
  }
}
