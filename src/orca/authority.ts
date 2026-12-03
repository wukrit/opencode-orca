/**
 * Caller authority for the Orca control tools.
 *
 * The session the human talks to (`orca`) delegates work to one coordinator
 * session per mission (`orca-coordinator`). Dispatch and verification are
 * coordinator-only: the coordinator owns the run, so the ledger root, tracker
 * and native subagent report channel all key off the coordinator session. The
 * main session never dispatches or verifies directly.
 *
 * Authority is decided by the mission binding, never by the absence of a
 * `parentID`: a coordinator session may or may not be a child of the main
 * session, but it is authoritative only while `findByCoordinator` returns its
 * own mission. Missing, failing or foreign bindings fail closed. A terminal
 * mission still resolves as a bound coordinator so it can read its own status,
 * but the control tools reject any further dispatch or verification.
 */

/** The human-facing agent. Delegates missions, answers questions, reads status. */
export const MAIN_AGENT_ID = "orca"
/** The hidden per-mission agent that owns dispatch, verification and fix loops. */
export const COORDINATOR_AGENT_ID = "orca-coordinator"

/**
 * Mission states that can no longer accept new dispatch or verification.
 *
 * `stalled` is deliberately absent: a stalled mission is revivable, not
 * terminal. A late worker report or a human follow-up can resume it, so it must
 * remain a live coordinator binding for control tools.
 */
const TERMINAL_MISSION_STATES: ReadonlySet<string> = new Set([
  "done",
  "complete",
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
])

export function isTerminalMissionState(state: string): boolean {
  return TERMINAL_MISSION_STATES.has(state.trim().toLowerCase())
}

/**
 * The minimal mission projection authority needs. The mission store owns the
 * full record; this is the stable read contract shared with the control tools.
 */
export interface MissionRef {
  id: string
  mainSessionID: string
  coordinatorSessionID: string
  state: string
  goal: string
  updatedAt: number
  /** Open human decisions persisted on the mission, if the store exposes them. */
  openDecisions?: Array<{
    id: string
    question: string
    options: string[]
    recommendation?: string
  }>
  /** The mission's final report, if one was escalated. */
  final?: { outcome: string; summary: string }
  /** Exact number of open decisions, when the store caps `openDecisions`. */
  openDecisionCount?: number
}

/**
 * The read side of the mission store. Implementations must never write; status
 * calls this on its read path.
 */
export interface MissionLookup {
  findByCoordinator(sessionID: string): Promise<MissionRef | undefined>
  listByMain(mainSessionID: string): Promise<MissionRef[]>
  /**
   * Best-effort progress signal from an accepted dispatch or verification.
   * Implementations clear the mission's nudge state and revive a stalled
   * mission. Callers must tolerate an absent method or a thrown error.
   */
  noteProgress?(coordinatorSessionID: string): Promise<void>
}

export type AuthorityRejection =
  | "agent"
  | "no_lookup"
  | "lookup_failed"
  | "unbound"
  | "terminal"

export type CallerAuthority =
  | {
      role: "coordinator"
      mission: MissionRef
      /** Bound, but no longer allowed to dispatch or verify. Status stays readable. */
      terminal: boolean
    }
  | { role: "main"; missions: MissionRef[] }
  | { role: "rejected"; reason: AuthorityRejection }

const rejected = (reason: AuthorityRejection): CallerAuthority => ({
  role: "rejected",
  reason,
})

/**
 * Resolve one caller for every control tool.
 *
 * - `orca-coordinator`: exactly the mission bound to this session, or a closed
 *   rejection. A lookup that is absent, throws, or returns a mission for a
 *   different coordinator never authorizes. A terminal mission still resolves
 *   with `terminal: true` so status stays readable; dispatch and verify reject it.
 * - `orca`: the missions owned by this main session (ownership re-checked here
 *   and again by status before any run is read). With no mission store the
 *   legacy call still resolves to an empty mission list, so pre-refactor status
 *   history remains readable.
 * - Every other agent is rejected.
 */
export async function resolveCaller(
  missions: MissionLookup | undefined,
  agent: string | undefined,
  sessionID: string,
): Promise<CallerAuthority> {
  if (agent === COORDINATOR_AGENT_ID) {
    if (!missions) return rejected("no_lookup")
    let mission: MissionRef | undefined
    try {
      mission = await missions.findByCoordinator(sessionID)
    } catch {
      return rejected("lookup_failed")
    }
    // Re-check the binding even if the store returned a candidate: a stale or
    // corrupt entry must not authorize a different session.
    if (!mission || mission.coordinatorSessionID !== sessionID) {
      return rejected("unbound")
    }
    return { role: "coordinator", mission, terminal: isTerminalMissionState(mission.state) }
  }

  if (agent === MAIN_AGENT_ID) {
    if (!missions) return { role: "main", missions: [] }
    let listed: MissionRef[]
    try {
      listed = await missions.listByMain(sessionID)
    } catch {
      return rejected("lookup_failed")
    }
    // Ownership is checked here and again by each reader. Foreign missions
    // never enter the main session's status result.
    const byId = new Map<string, MissionRef>()
    for (const mission of listed) {
      if (!mission || mission.mainSessionID !== sessionID) continue
      if (typeof mission.coordinatorSessionID !== "string") continue
      if (mission.coordinatorSessionID.length === 0) continue
      byId.set(mission.id, mission)
    }
    return { role: "main", missions: [...byId.values()] }
  }

  return rejected("agent")
}

/** The dispatch/verify rejection, including the main-session delegate hint. */
export function controlAuthorityError(tool: string, authority: CallerAuthority): Error {
  if (authority.role === "coordinator") {
    if (authority.terminal) {
      return new Error(
        `${tool} is unavailable: the mission bound to this coordinator session is finished.`,
      )
    }
    return new Error(`${tool} is not available to this caller.`)
  }
  if (authority.role === "main") {
    return new Error(
      `${tool} is only available to the Orca coordinator; use orca_delegate to start a mission.`,
    )
  }
  switch (authority.reason) {
    case "agent":
      return new Error(
        `${tool} is only available to the Orca coordinator agent (orca-coordinator).`,
      )
    case "no_lookup":
    case "lookup_failed":
      return new Error(`${tool} is unavailable: no live Orca mission lookup.`)
    case "unbound":
      return new Error(
        `${tool} requires an active Orca mission bound to this coordinator session.`,
      )
    case "terminal":
      return new Error(
        `${tool} is unavailable: the mission bound to this coordinator session is finished.`,
      )
  }
}
