import { Plugin } from "@opencode/plugin"
import { Orca } from "./rpc.ts"
import { registerAgents, registerSkill } from "./orca/agents.ts"
import type { OrcaContext, OrcaRegistration } from "./orca/context.ts"
import { disposeRegistrations } from "./orca/context.ts"
import { configureDiagnostics, emitDiagnostic, exportDiagnostics } from "./orca/diagnostics.ts"
import type { DiagnosticsExportFilter } from "./orca/diagnostics.ts"
import { runDoctor } from "./orca/doctor.ts"
import { StorageLedger } from "./orca/ledger.ts"
import { MissionStore, registerMissions } from "./orca/mission.ts"
import type { MissionRecord } from "./orca/mission.ts"
import { backfillMissionSummaryFacts } from "./orca/mission/summary-facts.ts"
import { registerDispatch } from "./orca/dispatch.ts"
import { registerFanout } from "./orca/fanout.ts"
import { registerStatus } from "./orca/status.ts"
import { registerVerify } from "./orca/verify.ts"
import { displayTreeFingerprint, needsCurrentFingerprint } from "./orca/verify.ts"
import { syncRunSummary, warmRunContext } from "./orca/summary.ts"
import { trackSessions } from "./orca/track.ts"
import { hydrateMissingUsage, usageFromSession } from "./orca/usage.ts"
import { loadRates } from "./orca/pricing.ts"
import { readCoordinatorUsage } from "./orca/final-usage.ts"
import { isValidWorktreeRecord, readWorktreeStateAsync } from "./orca/mission/worktree.ts"
import {
  forgetMissionTotal,
  readMissionDetail,
  readMissionList,
  readMissionsTimeline,
  TIMELINE_BUDGET_MS,
} from "./orca/timeline.ts"
import type { OrcaOptions, Run, StorageLike } from "./orca/types.ts"
import { toView } from "./orca/types.ts"

/** Registration phases that may fail, named by the setup.error contract. */
type SetupPhase = "agents" | "skill" | "tools" | "rpc" | "tracking"

export default Plugin.define({
  id: "orca",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as OrcaOptions
    const orca = ctx as OrcaContext
    let changed: ((run: Run) => void) | undefined
    let missionChanged: ((mission: MissionRecord) => void) | undefined
    let missionRuntime: { stop: () => Promise<void> } | undefined
    let phase: SetupPhase = "agents"
    let registeredAgents = 0
    const startedAt = Date.now()
    // A bounded, abortable startup pass that backfills collapsed-mission facts
    // for a few finished missions that predate them. Aborted on unload.
    const backfill = new AbortController()
    // Every host handle owned by this setup, including the mission tools,
    // idle hook and RPC registration. Both unload and a partial setup failure
    // release them.
    const registrations: OrcaRegistration[] = []

    // Configuration must happen before any other registration so the very
    // first event below is buffered under the user's chosen settings.
    configureDiagnostics(orca, options.diagnostics)
    emitDiagnostic(orca, { event: "setup.start", outcome: "ok" })

    try {
      const store = new StorageLedger(ctx.storage as unknown as StorageLike, (run) => {
        changed?.(run)
      })
      const missions = new MissionStore(ctx.storage as unknown as StorageLike, (mission) => {
        missionChanged?.(mission)
      })

      registeredAgents = await registerAgents(orca, options, registrations)

      phase = "skill"
      await registerSkill(orca, options, registrations)

      phase = "tools"
      await registerDispatch(orca, store, options, registrations, missions)
      await registerVerify(orca, store, options, registrations, missions)
      await registerStatus(orca, store, registrations, missions)
      await registerFanout(orca, store, options, registrations, missions)
      // `missionIsolation` is read additively until it joins OrcaOptions.
      const missionIsolation = (options as OrcaOptions & { missionIsolation?: unknown })
        .missionIsolation
      missionRuntime = await registerMissions(orca, missions, registrations, {
        ledger: store,
        coordinatorParent: options.coordinatorParent,
        ...(missionIsolation === "shared" || missionIsolation === "worktree"
          ? { missionIsolation }
          : {}),
      })

      phase = "rpc"
      // Full deps for a one-mission detail read: the only path that spends on
      // ledger runs, coordinator usage, stored session models and git state.
      const timelineDetailDeps = (deadlineAt: number) => ({
        missions,
        ledger: store,
        rates: loadRates(orca),
        deadlineAt,
        // The desktop timeline shows provenance for the human-facing
        // sessions. Only an actually stored model is reported; an absent
        // or slow read leaves the field out and the UI shows unknown.
        readModel: async (sessionID: string) => {
          const session = await orca.session.get({ sessionID })
          return usageFromSession(session).model
        },
        // The coordinator's own bounded usage read, wired exactly like
        // orca_status: one host read per coordinator, capped and raced
        // against the shared timeline deadline by the reader itself.
        readCoordinatorUsage: (sessionID: string, timeoutMs: number) =>
          readCoordinatorUsage(orca, sessionID, timeoutMs),
        // Live worktree progress: a cheap, async, deadline-bound git read. It
        // runs off the event loop and is capped by the reader's own remaining
        // budget, so a slow or missing checkout only leaves the fields out.
        readWorktreeState: async (mission: MissionRecord, timeoutMs: number) => {
          const worktree = mission.worktree
          if (!isValidWorktreeRecord(worktree)) return undefined
          return readWorktreeStateAsync(worktree, { timeoutMs })
        },
      })
      const rpc = await ctx.rpc.register(Orca, {
        state: async (input) => {
          const requestStartedAt = Date.now()
          const { rootSessionID } = input as { rootSessionID: string }
          try {
            const runs = await store.listForPanel(rootSessionID)
            // Fill model/usage for an older run or a missed usage event. This is
            // bounded to the panel's child bindings, deadline-bound and
            // negatively cached, so a refresh cannot turn into a history scan,
            // a polling loop, or a hung state response.
            try {
              await hydrateMissingUsage(orca, store, rootSessionID, runs)
            } catch (error) {
              console.warn("[orca] failed to hydrate child session usage", error)
            }
            // Ordinary state access is also the natural point to migrate a
            // restarted root's old per-run instructions. This is cached per
            // root: the first call may scan once, later calls return with no
            // instruction read or extra queue entry.
            await warmRunContext(orca, rootSessionID, {
              isCoordinatorRoot: (root) => missions.isCoordinatorSession(root),
            })
            // Staleness is the only view field that needs the tree. With no
            // stored verdict there is nothing to mark stale, so skip the VCS
            // read (and its cost) entirely.
            const fingerprint = needsCurrentFingerprint(runs)
              ? await displayTreeFingerprint(orca)
              : undefined
            emitDiagnostic(orca, {
              event: "rpc.request",
              rootSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "ok",
              data: { method: "state" },
            })
            return { runs: runs.map((run) => toView(run, fingerprint)) }
          } catch (error) {
            emitDiagnostic(orca, {
              event: "rpc.error",
              rootSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "error",
              errorKind: "unknown",
              errorCode: "state_failed",
              data: { method: "state" },
            })
            console.error("[orca] failed to read run state", error)
            throw error
          }
        },
        diagnosticsExport: async (input) => {
          // The handler must return exactly the core export, including the
          // disabled shape; diagnostics stay a passive reader here.
          return exportDiagnostics(orca, (input ?? {}) as DiagnosticsExportFilter)
        },
        missions: async (input) => {
          // Trust model: like `state({rootSessionID})`, `mainSessionID` is
          // caller-supplied over the local host RPC and is not an authorization
          // boundary. This method only returns less-sensitive bounded
          // projections (no prompts, briefs, answers, evidence or check output).
          const requestStartedAt = Date.now()
          const deadlineAt = requestStartedAt + TIMELINE_BUDGET_MS
          const { mainSessionID } = input as { mainSessionID: string }
          try {
            // Start the catalog read, but let the timeline clock own the whole
            // call: if rates do not arrive in time, costs stay unknown.
            const output = await readMissionsTimeline(
              timelineDetailDeps(deadlineAt),
              mainSessionID,
            )
            emitDiagnostic(orca, {
              event: "rpc.request",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "ok",
              data: { method: "missions" },
            })
            return output
          } catch (error) {
            emitDiagnostic(orca, {
              event: "rpc.error",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "error",
              errorKind: "unknown",
              errorCode: "missions_failed",
              data: { method: "missions" },
            })
            console.error("[orca] failed to read mission timelines", error)
            throw error
          }
        },
        missionList: async (input) => {
          // The panel refresh path: summaries only. It deliberately gets no
          // rates/model/usage/worktree readers, so it cannot trigger a catalog
          // read or any per-mission server work beyond the cheap index.
          const requestStartedAt = Date.now()
          const deadlineAt = requestStartedAt + TIMELINE_BUDGET_MS
          const { mainSessionID } = input as { mainSessionID: string }
          try {
            const output = await readMissionList(
              { missions, ledger: store, deadlineAt },
              mainSessionID,
            )
            emitDiagnostic(orca, {
              event: "rpc.request",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "ok",
              data: { method: "missionList" },
            })
            return output
          } catch (error) {
            emitDiagnostic(orca, {
              event: "rpc.error",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "error",
              errorKind: "unknown",
              errorCode: "mission_list_failed",
              data: { method: "missionList" },
            })
            console.error("[orca] failed to read mission list", error)
            throw error
          }
        },
        missionDetail: async (input) => {
          // One mission's full timeline, with ownership re-checked by the
          // reader. Unknown or foreign ids return `{}`.
          const requestStartedAt = Date.now()
          const deadlineAt = requestStartedAt + TIMELINE_BUDGET_MS
          const { mainSessionID, missionID } = input as {
            mainSessionID: string
            missionID: string
          }
          try {
            const output = await readMissionDetail(
              timelineDetailDeps(deadlineAt),
              mainSessionID,
              missionID,
            )
            emitDiagnostic(orca, {
              event: "rpc.request",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "ok",
              data: { method: "missionDetail" },
            })
            return output
          } catch (error) {
            emitDiagnostic(orca, {
              event: "rpc.error",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - requestStartedAt,
              outcome: "error",
              errorKind: "unknown",
              errorCode: "mission_detail_failed",
              data: { method: "missionDetail" },
            })
            console.error("[orca] failed to read mission detail", error)
            throw error
          }
        },
        doctor: async () => runDoctor(orca),
      })
      registrations.push(rpc)

      const emitMissionChanged = (mainSessionID: string, missionID: string): void => {
        // A run, usage or model update may have changed the detail without
        // bumping the mission record revision, so the cached total is no longer
        // trustworthy. Drop it before telling clients to invalidate.
        forgetMissionTotal(missionID)
        const emitStartedAt = Date.now()
        void rpc.events
          .emit("missionChanged", { mainSessionID, missionID })
          .catch((error) => {
            emitDiagnostic(orca, {
              event: "rpc.error",
              rootSessionID: mainSessionID,
              durationMs: Date.now() - emitStartedAt,
              outcome: "error",
              errorKind: "unavailable",
              errorCode: "mission_changed_emit_failed",
            })
            console.error("[orca] failed to emit missionChanged event", error)
          })
      }

      missionChanged = (mission) => {
        emitMissionChanged(mission.mainSessionID, mission.id)
      }

      changed = (run) => {
        const emitStartedAt = Date.now()
        void syncRunSummary(orca, run, {
          isCoordinatorRoot: (rootSessionID) => missions.isCoordinatorSession(rootSessionID),
        })
        void rpc.events
          .emit("changed", {
            rootSessionID: run.rootSessionID,
            runID: run.id,
            revision: run.revision,
          })
          .catch((error) => {
            emitDiagnostic(orca, {
              event: "rpc.error",
              runID: run.id,
              rootSessionID: run.rootSessionID,
              durationMs: Date.now() - emitStartedAt,
              outcome: "error",
              errorKind: "unavailable",
              errorCode: "changed_emit_failed",
            })
            console.error("[orca] failed to emit changed event", error)
          })
        // A panel mounted on the main session cannot match the coordinator
        // root carried by `changed`. Resolve the owning mission and notify that
        // main session; legacy/non-mission roots resolve to nothing and emit
        // nothing. The lookup is best-effort and never fails the mutation.
        void (async () => {
          try {
            // The in-memory coordinator map is primed by create and startup
            // reconciliation, but reconciliation is deferred rather than
            // awaited. A map miss may simply be a cold map, so fall back to the
            // store's keyed lookup (bypassing its negative cache) before
            // deciding this is not a mission root. Legacy roots resolve to
            // nothing and emit nothing. Best-effort: never fails the mutation.
            const ref = await missions.findByCoordinator(run.rootSessionID, {
              fresh: !missions.isCoordinatorSession(run.rootSessionID),
            })
            if (ref) {
              // A newly created run is a new worker count for the collapsed
              // summary. Idempotent per run id and failure-quiet; the record's
              // revision and update time are deliberately untouched.
              if (run.revision === 0) {
                try {
                  await missions.noteRunForSummary(ref.id, run)
                } catch {
                  // Facts are an optimisation; never fail the ledger mutation.
                }
              }
              forgetMissionTotal(ref.id)
              emitMissionChanged(ref.mainSessionID, ref.id)
            }
          } catch {
            // A failed lookup must not turn a committed ledger write into an error.
          }
        })()
      }

      phase = "tracking"
      const stopTracking = await trackSessions(orca, store)

      emitDiagnostic(orca, {
        event: "setup.ok",
        durationMs: Date.now() - startedAt,
        outcome: "ok",
        data: { agents: registeredAgents, skills: 1, tools: 8 },
      })

      // Lazy backfill: only finished missions without persisted facts, newest
      // first, a small constant per start. No polling and no timers; each
      // detail read computes and persists on the record, and any failure is
      // quiet because the next detail read retries it.
      void (async () => {
        try {
          await backfillMissionSummaryFacts(
            {
              listAll: (signal) => missions.listAll(signal),
              readDetail: (mission) =>
                readMissionDetail(
                  timelineDetailDeps(Date.now() + TIMELINE_BUDGET_MS),
                  mission.mainSessionID,
                  mission.id,
                ),
            },
            backfill.signal,
          )
        } catch {
          // A failed startup scan leaves the facts unknown; a detail read retries.
        }
      })()

      return async () => {
        backfill.abort()
        try {
          await missionRuntime?.stop()
          stopTracking()
        } finally {
          await disposeRegistrations(registrations)
        }
      }
    } catch (error) {
      await missionRuntime?.stop()
      emitDiagnostic(orca, {
        event: "setup.error",
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorKind: "unknown",
        errorCode: "setup_failed",
        data: { phase },
      })
      // Setup may have failed after some transforms or the RPC registration
      // landed. Release everything this attempt created before rethrowing.
      await disposeRegistrations(registrations)
      console.error("[orca] setup failed", error)
      throw error
    }
  },
})
