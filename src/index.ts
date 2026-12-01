import { Plugin } from "@opencode/plugin"
import { Orca } from "./rpc.ts"
import { registerAgents, registerSkill } from "./orca/agents.ts"
import type { OrcaContext } from "./orca/context.ts"
import { StorageLedger } from "./orca/ledger.ts"
import { registerDispatch } from "./orca/dispatch.ts"
import { registerVerify } from "./orca/verify.ts"
import { currentTreeFingerprint } from "./orca/verify.ts"
import { syncRunSummary } from "./orca/summary.ts"
import { trackSessions } from "./orca/track.ts"
import type { OrcaOptions, Run, StorageLike } from "./orca/types.ts"
import { toView } from "./orca/types.ts"

export default Plugin.define({
  id: "orca",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as OrcaOptions
    let changed: ((run: Run) => void) | undefined

    const store = new StorageLedger(ctx.storage as unknown as StorageLike, (run) => {
      changed?.(run)
    })

    await registerAgents(ctx as OrcaContext, options)
    await registerSkill(ctx as OrcaContext, options)
    await registerDispatch(ctx as OrcaContext, store, options)
    await registerVerify(ctx as OrcaContext, store, options)

    const rpc = await ctx.rpc.register(Orca, {
      state: async (input) => {
        const { rootSessionID } = input as { rootSessionID: string }
        const runs = await store.list(rootSessionID)
        const fingerprint = await currentTreeFingerprint(ctx as OrcaContext)
        return { runs: runs.map((run) => toView(run, fingerprint)) }
      },
    })

    changed = (run) => {
      void syncRunSummary(ctx as OrcaContext, run)
      void rpc.events
        .emit("changed", {
          rootSessionID: run.rootSessionID,
          runID: run.id,
          revision: run.revision,
        })
        .catch(() => {})
    }

    const stopTracking = await trackSessions(ctx as OrcaContext, store)

    return () => {
      stopTracking()
    }
  },
})
