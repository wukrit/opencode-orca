import { describe, expect, test } from "bun:test"
import {
  assertCanonicalDiagnostics,
  assertDiagnosticsEnvelope,
  assertDoctorReport,
  assertLinkedWorktree,
  assertNoReplayedRunEvents,
  assertProviderBudget,
  assertSetupEvents,
  assertStaleWorktreeView,
  assertWorktreeVerified,
  countEvents,
  linkedWorktreeParent,
  locationRequest,
  parseLocation,
  parseServerAnnouncement,
  parseWorktreeDirectory,
  parseWorktreeList,
  redactLog,
  rpcErrorLabel,
  rpcOutput,
  SmokeError,
  vcsStatusRequest,
  worktreeCreateRequest,
  worktreeListRequest,
  type DiagnosticEvent,
} from "../scripts/host-smoke.ts"
import { DOCTOR_CHECK_NAMES } from "../src/orca/doctor.ts"

function healthyDoctor() {
  return {
    ok: true,
    checks: DOCTOR_CHECK_NAMES.map((name) => ({ name, ok: true })),
  }
}

function event(overrides: Partial<DiagnosticEvent> & { event: string }): DiagnosticEvent {
  return {
    v: 1,
    ts: 1,
    level: "info",
    subsystem: "setup",
    outcome: "ok",
    ...overrides,
  }
}

function diagnostics(events: DiagnosticEvent[] = []) {
  return {
    v: 1,
    enabled: true,
    order: "oldest" as const,
    events,
    total: events.length,
    truncated: false,
    dropped: 0,
  }
}

describe("host smoke pure helpers", () => {
  test("parses the serve announcement and redacts the password", () => {
    const log = [
      "starting",
      "server password abcdefghijklmnop",
      "server listening on http://127.0.0.1:49152",
      "server password abcdefghijklmnop",
    ].join("\n")

    expect(parseServerAnnouncement(log)).toEqual({
      url: "http://127.0.0.1:49152",
      password: "abcdefghijklmnop",
    })

    const redacted = redactLog(log, ["abcdefghijklmnop"])
    expect(redacted).not.toContain("abcdefghijklmnop")
    expect(redacted).toContain("server password [redacted]")
    expect(redactLog("server password genericserverpassword", [])).toContain(
      "server password [redacted]",
    )
  })

  test("unwraps RPC output and labels errors without bodies", () => {
    expect(rpcOutput({ output: { ok: true } })).toEqual({ ok: true })
    expect(rpcOutput({ ok: true })).toEqual({ ok: true })
    expect(rpcOutput({ _tag: "RpcError", type: "rpc.unavailable", message: "secret" })).toBeUndefined()
    expect(rpcErrorLabel({ _tag: "RpcError", type: "rpc.unavailable", message: "secret" })).toBe(
      "RpcError:rpc.unavailable",
    )
  })

  test("accepts a healthy doctor report and rejects missing or failing checks", () => {
    expect(assertDoctorReport(healthyDoctor()).ok).toBe(true)

    const missing = healthyDoctor()
    missing.checks.pop()
    expect(() => assertDoctorReport(missing)).toThrow(/omitted checks/)

    const failed = healthyDoctor()
    failed.checks[0] = { name: "storage", ok: false, code: "unavailable" } as never
    failed.ok = false
    expect(() => assertDoctorReport(failed)).toThrow(/storage:unavailable/)
  })

  test("accepts the closed diagnostics allowlist and setup events", () => {
    const exported = diagnostics([
      event({ event: "setup.start" }),
      event({ event: "setup.ok", data: { agents: 5, skills: 1, tools: 2 } }),
    ])
    const checked = assertDiagnosticsEnvelope(exported, ["/tmp/opencode/scratch"])
    expect(checked.enabled).toBe(true)
    assertSetupEvents(checked.events)
    expect(countEvents(checked.events, "setup.ok")).toBe(1)
  })

  test("rejects prompt, command, path, content, and raw session fields", () => {
    const withPrompt = diagnostics([
      event({ event: "dispatch.ok", data: { prompt: "do the thing" } as never }),
    ])
    expect(() => assertDiagnosticsEnvelope(withPrompt, [])).toThrow(/unexpected field/)

    const withCommand = diagnostics([
      event({ event: "dispatch.ok", data: { command: "rm -rf" } as never }),
    ])
    expect(() => assertDiagnosticsEnvelope(withCommand, [])).toThrow(/unexpected field/)

    const withPath = diagnostics([
      event({ event: "dispatch.ok", data: { status: "/tmp/opencode/secret" } }),
    ])
    expect(() => assertDiagnosticsEnvelope(withPath, ["/tmp/opencode/secret"])).toThrow(
      /redaction failed/,
    )

    const withSession = diagnostics([
      event({ event: "track.report", rootSessionID: "ses_raw" } as never),
    ])
    expect(() => assertDiagnosticsEnvelope(withSession, ["ses_raw"])).toThrow(/unexpected field/)

    const withContent = diagnostics([
      event({ event: "verify.ok", data: { content: "file body" } as never }),
    ])
    expect(() => assertDiagnosticsEnvelope(withContent, [])).toThrow(/unexpected field/)
  })

  test("rejects disabled diagnostics and unknown event names", () => {
    expect(() =>
      assertDiagnosticsEnvelope({ ...diagnostics(), enabled: false }, []),
    ).toThrow(/not enabled/)

    const unknown = diagnostics([event({ event: "unknown.event" })])
    expect(() => assertDiagnosticsEnvelope(unknown, [])).toThrow(/unknown name/)
  })

  test("counts the canonical dispatch, track, verify, and stage evidence", () => {
    const events = [
      event({
        event: "dispatch.ok",
        runID: "run_test",
        subsystem: "dispatch",
        data: { orders: 1, spawned: 1 },
      }),
      event({
        event: "order.stage",
        runID: "run_test",
        orderID: "smoke-read",
        subsystem: "order",
        data: { stage: "returned" },
      }),
      event({
        event: "track.report",
        runID: "run_test",
        orderID: "smoke-read",
        subsystem: "track",
        data: { status: "done" },
      }),
      event({
        event: "verify.ok",
        runID: "run_test",
        subsystem: "verify",
        data: { orders: 1, verdict: "verified" },
      }),
    ]

    expect(assertCanonicalDiagnostics(events, "run_test", "smoke-read")).toEqual({
      dispatch: 1,
      track: 1,
      verify: 1,
      stages: 1,
    })

    // Production persists the verified stage without an order.stage event, so
    // the canonical evidence must not require any order.stage at all.
    const withoutStage = events.filter((entry) => entry.event !== "order.stage")
    expect(assertCanonicalDiagnostics(withoutStage, "run_test", "smoke-read")).toEqual({
      dispatch: 1,
      track: 1,
      verify: 1,
      stages: 0,
    })

    expect(() =>
      assertCanonicalDiagnostics(events.filter((entry) => entry.event !== "verify.ok"), "run_test", "smoke-read"),
    ).toThrow(/verify.ok/)
  })

  test("shapes location and worktree requests without extra fields", () => {
    expect(locationRequest("/tmp/opencode/scratch")).toEqual({
      method: "GET",
      path: "/api/location?location%5Bdirectory%5D=%2Ftmp%2Fopencode%2Fscratch",
    })
    expect(worktreeListRequest("project123")).toEqual({
      method: "GET",
      path: "/api/worktree?projectID=project123",
    })
    expect(vcsStatusRequest("/tmp/opencode/scratch-linked/smoke")).toEqual({
      method: "GET",
      path: "/api/vcs/status?location%5Bdirectory%5D=%2Ftmp%2Fopencode%2Fscratch-linked%2Fsmoke",
    })
    expect(worktreeCreateRequest("project123", "/tmp/opencode/scratch-linked")).toEqual({
      method: "POST",
      path: "/api/worktree",
      body: {
        projectID: "project123",
        directory: "/tmp/opencode/scratch-linked",
        name: "smoke",
      },
    })
    expect(linkedWorktreeParent("/tmp/opencode/scratch")).toBe(
      "/tmp/opencode/scratch-linked",
    )
  })

  test("parses location and worktree responses and rejects malformed shapes", () => {
    const location = {
      directory: "/tmp/opencode/scratch-linked/smoke",
      project: {
        id: "project123",
        directory: "/tmp/opencode/scratch-linked/smoke",
        canonical: "/tmp/opencode/scratch",
      },
    }
    expect(parseLocation(location)).toEqual(location)
    expect(parseLocation({ data: location })).toEqual(location)
    expect(() => parseLocation({ directory: "relative" })).toThrow(/malformed/)
    expect(() => parseLocation({ ...location, project: { id: "" } })).toThrow(/malformed/)

    expect(parseWorktreeDirectory({ directory: "/tmp/opencode/linked/smoke" })).toBe(
      "/tmp/opencode/linked/smoke",
    )
    expect(parseWorktreeDirectory({ data: { directory: "/tmp/opencode/linked/smoke" } })).toBe(
      "/tmp/opencode/linked/smoke",
    )
    expect(() => parseWorktreeDirectory({ directory: "relative" })).toThrow(/no directory/)

    expect(
      parseWorktreeList([
        { directory: "/tmp/opencode/scratch", strategy: "git" },
        { directory: "/tmp/opencode/linked/smoke" },
      ]),
    ).toEqual(["/tmp/opencode/scratch", "/tmp/opencode/linked/smoke"])
    expect(
      parseWorktreeList({ data: [{ directory: "/tmp/opencode/linked/smoke" }] }),
    ).toEqual(["/tmp/opencode/linked/smoke"])
    expect(() => parseWorktreeList({ entries: [] })).toThrow(/malformed/)
    expect(() => parseWorktreeList([{ directory: "../escape" }])).toThrow(/malformed entry/)
  })

  test("requires a linked location to keep the canonical project", () => {
    const canonical = "/tmp/opencode/scratch"
    const linked = "/tmp/opencode/scratch-linked/smoke"
    const location = {
      directory: linked,
      project: { id: "project123", directory: linked, canonical },
    }

    expect(() => assertLinkedWorktree(location, canonical, linked)).not.toThrow()
    expect(() =>
      assertLinkedWorktree(location, canonical, "/tmp/opencode/other/smoke"),
    ).toThrow(/did not resolve/)
    expect(() =>
      assertLinkedWorktree(
        { ...location, project: { ...location.project, canonical: linked } },
        canonical,
        linked,
      ),
    ).toThrow(/does not belong/)
  })

  test("requires a verified writing order to attribute its declared file", () => {
    const verifiedRun = {
      id: "run_test",
      rootSessionID: "ses_test",
      revision: 3,
      orders: [
        {
          id: "smoke-write",
          stage: "verified",
          agent: "orca-builder",
          files: ["smoke.txt"],
          verdict: "verified",
          reasons: [],
          changedFiles: ["smoke.txt"],
          checks: [{ name: "grep -qx 'orca worktree smoke' smoke.txt", passed: true }],
        },
      ],
      unattributed: [],
    }

    expect(() => assertWorktreeVerified(verifiedRun)).not.toThrow()
    expect(() =>
      assertWorktreeVerified({
        ...verifiedRun,
        orders: [{ ...verifiedRun.orders[0]!, changedFiles: [] }],
      }),
    ).toThrow(/not attributed/)
    expect(() =>
      assertWorktreeVerified({
        ...verifiedRun,
        orders: [{ ...verifiedRun.orders[0]!, agent: "orca-researcher" }],
      }),
    ).toThrow(/used agent/)
  })

  test("asserts a stale view with no verdict and no revision bump", () => {
    const staleRun = {
      id: "run_test",
      rootSessionID: "ses_test",
      revision: 7,
      orders: [
        {
          id: "smoke-write",
          stage: "verified",
          agent: "orca-builder",
          files: ["smoke.txt"],
          stale: true,
          changedFiles: ["smoke.txt"],
        },
      ],
      unattributed: [],
    }

    expect(() =>
      assertStaleWorktreeView(staleRun, { revision: 7, file: "smoke.txt" }),
    ).not.toThrow()
    expect(() =>
      assertStaleWorktreeView(
        { ...staleRun, revision: 8 },
        { revision: 7, file: "smoke.txt" },
      ),
    ).toThrow(/revision changed/)
    expect(() =>
      assertStaleWorktreeView(
        { ...staleRun, orders: [{ ...staleRun.orders[0]!, verdict: "verified" }] },
        { revision: 7, file: "smoke.txt" },
      ),
    ).toThrow(/still exposed a verdict/)
    expect(() =>
      assertStaleWorktreeView(
        { ...staleRun, orders: [{ ...staleRun.orders[0]!, stale: false }] },
        { revision: 7, file: "smoke.txt" },
      ),
    ).toThrow(/not marked stale/)
  })

  test("enforces the provider budget and a clean restart event stream", () => {
    expect(() => assertProviderBudget(2)).not.toThrow()
    expect(() => assertProviderBudget(1)).toThrow(/expected 2 provider invocations/)
    expect(() => assertProviderBudget(3)).toThrow(/expected 2 provider invocations/)

    expect(() =>
      assertNoReplayedRunEvents([event({ event: "setup.ok" })], "run_test"),
    ).not.toThrow()
    expect(() =>
      assertNoReplayedRunEvents(
        [event({ event: "track.report", runID: "run_test" })],
        "run_test",
      ),
    ).toThrow(/replayed 1 run diagnostics/)
  })

  test("exposes a typed smoke error for scenario phases", () => {
    const error = new SmokeError("doctor", "unhealthy")
    expect(error.phase).toBe("doctor")
    expect(error.message).toBe("unhealthy")
  })
})
