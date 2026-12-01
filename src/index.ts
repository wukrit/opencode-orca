import { Plugin } from "@opencode/plugin"
import { Foreman } from "./rpc.ts"
import { registerAgents, registerSkill } from "./foreman/agents.ts"
import type { ForemanContext } from "./foreman/context.ts"
import { StorageLedger } from "./foreman/ledger.ts"
import { registerDispatch } from "./foreman/dispatch.ts"
import { registerVerify } from "./foreman/verify.ts"
import { currentTreeFingerprint } from "./foreman/verify.ts"
import { syncRunSummary } from "./foreman/summary.ts"
import { trackSessions } from "./foreman/track.ts"
import type { ForemanOptions, Run, StorageLike } from "./foreman/types.ts"
import { toView } from "./foreman/types.ts"

export default Plugin.define({
  id: "foreman",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as ForemanOptions
    let changed: ((run: Run) => void) | undefined

    const store = new StorageLedger(ctx.storage as unknown as StorageLike, (run) => {
      changed?.(run)
    })

    await registerAgents(ctx as ForemanContext, options)
    await registerSkill(ctx as ForemanContext, options)
    await registerDispatch(ctx as ForemanContext, store, options)
    await registerVerify(ctx as ForemanContext, store, options)

    const rpc = await ctx.rpc.register(Foreman, {
      state: async (input) => {
        const { rootSessionID } = input as { rootSessionID: string }
        const runs = await store.list(rootSessionID)
        const fingerprint = await currentTreeFingerprint(ctx as ForemanContext)
        return { runs: runs.map((run) => toView(run, fingerprint)) }
      },
    })

    changed = (run) => {
      void syncRunSummary(ctx as ForemanContext, run)
      void rpc.events
        .emit("changed", {
          rootSessionID: run.rootSessionID,
          runID: run.id,
          revision: run.revision,
        })
        .catch(() => {})
    }

    const stopTracking = await trackSessions(ctx as ForemanContext, store)

    return () => {
      stopTracking()
    }
  },
})
