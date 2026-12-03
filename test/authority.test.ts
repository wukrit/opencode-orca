import { describe, expect, test } from "bun:test"
import type { MissionLookup, MissionRef } from "../src/orca/authority.ts"
import { isTerminalMissionState, resolveCaller } from "../src/orca/authority.ts"

function mission(patch: Partial<MissionRef> = {}): MissionRef {
  return {
    id: "mission_1",
    mainSessionID: "ses_main",
    coordinatorSessionID: "ses_coord",
    state: "running",
    goal: "ship it",
    updatedAt: 1,
    ...patch,
  }
}

function lookup(
  overrides: Partial<MissionLookup> = {},
): MissionLookup {
  return {
    findByCoordinator: async () => undefined,
    listByMain: async () => [],
    ...overrides,
  }
}

describe("isTerminalMissionState", () => {
  test("recognizes every terminal value, case- and whitespace-insensitively", () => {
    for (const state of [
      "done",
      "complete",
      "completed",
      "failed",
      "cancelled",
      "canceled",
      "aborted",
      "  DONE  ",
      "Failed",
    ]) {
      expect(isTerminalMissionState(state)).toBe(true)
    }
  })

  test("stalled is revivable, not terminal", () => {
    for (const state of ["running", "needs-decision", "stalled", ""]) {
      expect(isTerminalMissionState(state)).toBe(false)
    }
  })
})

describe("resolveCaller", () => {
  test("rejects agents other than the main session and coordinator", async () => {
    for (const agent of ["build", "orca-general", undefined]) {
      const authority = await resolveCaller(lookup(), agent, "ses_any")
      expect(authority).toEqual({ role: "rejected", reason: "agent" })
    }
  })

  test("a coordinator with no mission store is rejected", async () => {
    const authority = await resolveCaller(undefined, "orca-coordinator", "ses_coord")
    expect(authority).toEqual({ role: "rejected", reason: "no_lookup" })
  })

  test("a failing coordinator lookup fails closed", async () => {
    const authority = await resolveCaller(
      lookup({
        findByCoordinator: async () => {
          throw new Error("storage down")
        },
      }),
      "orca-coordinator",
      "ses_coord",
    )
    expect(authority).toEqual({ role: "rejected", reason: "lookup_failed" })
  })

  test("a missing mission is unbound", async () => {
    const authority = await resolveCaller(lookup(), "orca-coordinator", "ses_coord")
    expect(authority).toEqual({ role: "rejected", reason: "unbound" })
  })

  test("a mission naming a different coordinator session is re-checked and rejected", async () => {
    const authority = await resolveCaller(
      lookup({
        findByCoordinator: async () => mission({ coordinatorSessionID: "ses_other" }),
      }),
      "orca-coordinator",
      "ses_coord",
    )
    expect(authority).toEqual({ role: "rejected", reason: "unbound" })
  })

  test("a bound terminal mission still resolves, with terminal set for control tools", async () => {
    for (const state of ["done", "failed", "complete", "aborted"]) {
      const authority = await resolveCaller(
        lookup({ findByCoordinator: async () => mission({ state }) }),
        "orca-coordinator",
        "ses_coord",
      )
      expect(authority.role).toBe("coordinator")
      if (authority.role !== "coordinator") continue
      expect(authority.terminal).toBe(true)
      expect(authority.mission.state).toBe(state)
    }
  })

  test("a stalled mission resolves as a live, non-terminal coordinator", async () => {
    const authority = await resolveCaller(
      lookup({ findByCoordinator: async () => mission({ state: "stalled" }) }),
      "orca-coordinator",
      "ses_coord",
    )
    expect(authority.role).toBe("coordinator")
    if (authority.role !== "coordinator") return
    expect(authority.terminal).toBe(false)
  })

  test("the main session receives only its own missions", async () => {
    const authority = await resolveCaller(
      lookup({
        listByMain: async () => [
          mission({ id: "mission_a", updatedAt: 2 }),
          mission({ id: "mission_foreign", mainSessionID: "ses_other" }),
          mission({ id: "mission_a", updatedAt: 3 }),
          mission({ id: "mission_empty_coord", coordinatorSessionID: "" }),
        ],
      }),
      "orca",
      "ses_main",
    )
    expect(authority.role).toBe("main")
    if (authority.role !== "main") return
    expect(authority.missions.map((entry) => entry.id)).toEqual(["mission_a"])
  })

  test("the main session with no mission store still resolves", async () => {
    const authority = await resolveCaller(undefined, "orca", "ses_main")
    expect(authority).toEqual({ role: "main", missions: [] })
  })

  test("a failing main lookup fails closed", async () => {
    const authority = await resolveCaller(
      lookup({
        listByMain: async () => {
          throw new Error("storage down")
        },
      }),
      "orca",
      "ses_main",
    )
    expect(authority).toEqual({ role: "rejected", reason: "lookup_failed" })
  })
})
