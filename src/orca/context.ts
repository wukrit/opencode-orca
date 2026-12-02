import type { Plugin } from "@opencode/plugin"

/** The server plugin context, named once so every module shares the same type. */
export type OrcaContext = Plugin.Context

/**
 * A host registration handle, exactly as the promise SDK exposes it: transforms
 * and `ctx.rpc.register` both resolve to `{ dispose() }`. Derived from the SDK
 * rather than restated so a signature change is a compile error here.
 */
export type OrcaRegistration = Awaited<ReturnType<Plugin.Context["tool"]["transform"]>>

/**
 * Release registrations newest-first. Teardown is best-effort and idempotent:
 * one failing or repeated dispose must not keep the remaining registrations
 * (or a second unload) from finishing.
 */
export async function disposeRegistrations(
  registrations: OrcaRegistration[],
): Promise<void> {
  const pending = registrations.splice(0).reverse()
  for (const registration of pending) {
    try {
      await registration.dispose()
    } catch {
      // The plugin is already unloading; a failed dispose changes nothing.
    }
  }
}
