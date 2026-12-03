import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  ACTIVE_SCENARIOS,
  allSessionsRequest,
  answerDecisionID,
  assertCanonicalDiagnostics,
  assertDecisionComplete,
  assertDecisionDiagnostics,
  assertDecisionOpen,
  assertDecisionOpenScope,
  assertDecisionRuns,
  assertDiagnosticsEnvelope,
  assertDoctorReport,
  assertLinkedWorktree,
  assertMissionDeliveries,
  assertMissionDiagnostics,
  assertMissionProgress,
  assertMissionRun,
  assertNoReplayedRunEvents,
  assertProviderBudget,
  assertScratchRootIsolation,
  assertServerIsolation,
  assertSetupEvents,
  assertStaleWorktreeView,
  assertWorktreeVerified,
  buildServerEnv,
  collectMessagePages,
  countDecisionDeliveries,
  countEvents,
  countMissionDeliveries,
  credentialSecrets,
  decisionAnswerPrompt,
  decisionHasAssistantAfter,
  decisionIdentity,
  decisionPrompt,
  deliveriesFromEvents,
  deliveryFromInboxItem,
  deliveryFromMessage,
  isCoordinatorNudge,
  isSessionIdle,
  LEGACY_SCENARIOS,
  legacyScenarioMessage,
  linkedWorktreeParent,
  MESSAGE_PAGE_LIMIT,
  MESSAGE_PAGE_MAX,
  mergeDeliveryChannels,
  needsProviderCredentials,
  locationRequest,
  parseEventStreamChunk,
  parseInboxItems,
  parseLocation,
  parseMessagePage,
  parseDecisionAnswer,
  parseDecisionReplayDump,
  parseScenarioArg,
  parseServerAnnouncement,
  parseSessionInfo,
  parseSessionList,
  parseWorktreeDirectory,
  parseWorktreeList,
  ProviderBudget,
  redactLog,
  replayDecisionDump,
  rpcErrorLabel,
  rpcOutput,
  scratchXdgPaths,
  scrubCredentialDatabase,
  sessionGetRequest,
  sessionInboxRequest,
  sessionListRequest,
  sessionMessageRequest,
  sessionPromptRequest,
  SmokeError,
  usageText,
  vcsStatusRequest,
  worktreeCreateRequest,
  worktreeListRequest,
  type DeliveryObservation,
  type DiagnosticEvent,
  type IsolationPaths,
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
      event({ event: "setup.ok", data: { agents: 5, skills: 1, tools: 3 } }),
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

describe("host smoke mission helpers", () => {
  const MAIN = "ses_main"
  const COORD = "ses_coord"
  const B1 = "ses_builder_one"
  const B2 = "ses_builder_two"
  const ROOT = "Call the orca_delegate tool exactly once, now."

  function observation(overrides: Partial<DeliveryObservation>): DeliveryObservation {
    return {
      sessionID: MAIN,
      type: "synthetic",
      text: "",
      channel: "message",
      ...overrides,
    }
  }

  function worker(childID: string): DeliveryObservation {
    return observation({
      sessionID: COORD,
      type: "synthetic",
      source: "subagent",
      childID,
      text: `status: done\nfiles: ${childID}`,
    })
  }

  function finalDelivery(overrides: Partial<DeliveryObservation> = {}): DeliveryObservation {
    return observation({
      type: "user",
      text: "[orca] Mission mis_abc finished: verified\nGoal: two files\nsummary: done",
      ...overrides,
    })
  }

  test("parses mission, help, and rejects unknown scenarios", () => {
    expect(parseScenarioArg(["--scenario", "mission"])).toEqual({
      scenario: "mission",
      help: false,
    })
    expect(parseScenarioArg(["--scenario=doctor"])).toEqual({
      scenario: "doctor",
      help: false,
    })
    expect(parseScenarioArg(["--help"])).toEqual({ help: true })
    expect(() => parseScenarioArg(["--scenario", "nope"])).toThrow(/doctor, mission/)
    expect(() => parseScenarioArg(["--wat"])).toThrow(/unknown argument/)
    expect(LEGACY_SCENARIOS.has("canonical")).toBe(true)
    expect(LEGACY_SCENARIOS.has("worktree")).toBe(true)
    expect(LEGACY_SCENARIOS.has("mission")).toBe(false)
    expect(legacyScenarioMessage("canonical")).toContain("legacy-incompatible")
    expect(legacyScenarioMessage("worktree")).toContain("No server or provider call")
  })

  test("enforces a hard provider budget before every prompt", () => {
    const budget = new ProviderBudget(1)
    budget.spend("root")
    expect(() => budget.spend("second")).toThrow(/provider budget exhausted before second/)
    budget.assert()

    const unused = new ProviderBudget(2)
    expect(() => unused.assert()).toThrow(/expected 2 provider invocations, used 0/)
    expect(() => new ProviderBudget(-1)).toThrow(/non-negative integer/)
  })

  test("shapes the discovered host routes", () => {
    expect(sessionListRequest("/tmp/opencode/scratch")).toEqual({
      method: "GET",
      path: "/api/session?directory=%2Ftmp%2Fopencode%2Fscratch",
    })
    expect(sessionGetRequest("ses_1")).toEqual({ method: "GET", path: "/api/session/ses_1" })
    expect(sessionInboxRequest("ses_1")).toEqual({
      method: "GET",
      path: "/api/session/ses_1/inbox",
    })
    expect(MESSAGE_PAGE_LIMIT).toBe(200)
    expect(sessionMessageRequest("ses_1")).toEqual({
      method: "GET",
      path: "/api/session/ses_1/message?limit=200&order=asc",
    })
    expect(sessionMessageRequest("ses_1", "cursor_2")).toEqual({
      method: "GET",
      path: "/api/session/ses_1/message?limit=200&cursor=cursor_2",
    })
    expect(sessionPromptRequest("ses_1", "hello")).toEqual({
      method: "POST",
      path: "/api/session/ses_1/prompt",
      body: { text: "hello", delivery: "steer" },
    })
  })

  test("reduces inbox items and messages to comparable observations", () => {
    const inbox = deliveryFromInboxItem(COORD, {
      id: "msg_1",
      sessionID: COORD,
      type: "synthetic",
      payload: {
        text: "child report",
        metadata: { source: "subagent", childID: B1, state: "done", missionID: "mis_1" },
      },
    })
    expect(inbox).toEqual({
      sessionID: COORD,
      id: "msg_1",
      type: "synthetic",
      text: "child report",
      channel: "inbox",
      source: "subagent",
      childID: B1,
      state: "done",
      missionID: "mis_1",
    })

    const message = deliveryFromMessage(MAIN, {
      id: "msg_2",
      type: "user",
      text: ROOT,
      metadata: { kind: "final", missionID: "mis_1" },
    })
    expect(message?.kind).toBe("final")
    expect(message?.missionID).toBe("mis_1")
    expect(deliveryFromInboxItem(COORD, { payload: { text: "no type" } })).toBeUndefined()
  })

  test("parses SSE events and extracts inbox deliveries", () => {
    const item = {
      id: "msg_1",
      type: "synthetic",
      payload: { text: "done", metadata: { source: "subagent", childID: B1 } },
    }
    const chunk = [
      `data: ${JSON.stringify({ type: "session.inbox.enqueued", data: { sessionID: COORD, item } })}`,
      "",
      'data: {"type":"session.idle","data":{"sessionID":"ses_1"}}',
      "",
      'data: {"type":"truncated"',
    ].join("\n")
    const parsed = parseEventStreamChunk(chunk)
    expect(parsed.events.map((event) => event.type)).toEqual([
      "session.inbox.enqueued",
      "session.idle",
    ])
    expect(parsed.rest).toBe('data: {"type":"truncated"')
    expect(deliveriesFromEvents(parsed.events)).toEqual([
      {
        sessionID: COORD,
        id: "msg_1",
        type: "synthetic",
        text: "done",
        channel: "event",
        source: "subagent",
        childID: B1,
      },
    ])
  })

  test("parses session info and decides idle from busy/idle timestamps", () => {
    const info = parseSessionInfo({
      data: {
        id: "ses_1",
        parentID: "ses_parent",
        agent: "orca-coordinator",
        time: { created: 1, updated: 2, busy: 5, idle: 7 },
      },
    })
    expect(info).toEqual({
      id: "ses_1",
      parentID: "ses_parent",
      agent: "orca-coordinator",
      time: { created: 1, updated: 2, busy: 5, idle: 7 },
    })
    expect(isSessionIdle(info)).toBe(true)
    expect(isSessionIdle({ ...info, time: { busy: 9, idle: 7 } })).toBe(false)
    expect(isSessionIdle({ ...info, time: { busy: 9 } })).toBe(false)
    expect(parseSessionList({ data: [info] })).toHaveLength(1)
    expect(() => parseSessionList({ sessions: [] })).toThrow(/malformed/)
    expect(() => parseSessionInfo({ data: { id: "" } })).toThrow(/malformed/)
  })

  test("rejects malformed inbox and message pages", () => {
    expect(parseInboxItems({ data: [{ id: "msg_1" }] })).toHaveLength(1)
    expect(() => parseInboxItems({ items: [] })).toThrow(/malformed list/)
    expect(parseMessagePage({ data: [], cursor: { next: "c2" } })).toEqual({
      items: [],
      next: "c2",
    })
    expect(parseMessagePage({ data: [], cursor: { next: null } })).toEqual({
      items: [],
      next: undefined,
    })
    expect(() => parseMessagePage({ data: "nope" })).toThrow(/malformed page/)
  })

  test("follows message cursors to exhaustion within a bounded page count", async () => {
    const pages: Array<{ data: unknown[]; cursor: { next: string | null } }> = [
      { data: [{ id: "m1" }, { id: "m2" }], cursor: { next: "c2" } },
      { data: [{ id: "m3" }], cursor: { next: "c3" } },
      { data: [{ id: "m4" }], cursor: { next: null } },
    ]
    const cursors: Array<string | undefined> = []
    const collected = await collectMessagePages(async (cursor) => {
      cursors.push(cursor)
      return pages[cursors.length - 1]!
    })
    expect(cursors).toEqual([undefined, "c2", "c3"])
    expect(collected.pages).toBe(3)
    expect(collected.items).toEqual([
      { id: "m1" },
      { id: "m2" },
      { id: "m3" },
      { id: "m4" },
    ])

    await expect(
      collectMessagePages(async () => ({
        data: [],
        cursor: { next: "always" },
      }), 3),
    ).rejects.toThrow(/exceeded the 3-page bound/)

    expect(MESSAGE_PAGE_MAX).toBeGreaterThanOrEqual(3)
    await expect(
      collectMessagePages(async () => ({ data: [], cursor: { next: null } }), 1),
    ).resolves.toEqual({ items: [], pages: 1 })
  })

  test("counts worker completions at the coordinator and isolates main", () => {
    const counts = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      missionID: "mis_1",
      deliveries: [
        observation({ sessionID: MAIN, type: "user", text: ROOT }),
        // Main's own output is not a delivery.
        observation({ sessionID: MAIN, type: "assistant", text: "delegated" }),
        observation({ sessionID: MAIN, type: "idle" }),
        worker(B1),
        worker(B2),
        finalDelivery(),
      ],
    })

    expect(counts).toEqual({
      coordinatorWorkerCompletions: 2,
      coordinatorBuilderIDs: [B1, B2],
      mainWorkerCompletions: 0,
      mainCoordinatorIdle: 0,
      mainFinal: 1,
      mainFinalOutcome: "verified",
      mainStalled: 0,
      mainFailed: 0,
      mainOther: 0,
      mainUnsolicited: 1,
    })
    expect(() => assertMissionDeliveries(counts, [B1, B2])).not.toThrow()
  })

  test("counts one delivery seen through inbox, SSE, and message once", () => {
    const finalMessage = finalDelivery({ id: "msg_final" })
    const finalEvent = finalDelivery({ id: "evt_final", channel: "event" })
    const finalInbox = finalDelivery({ channel: "inbox" })
    delete finalInbox.id

    for (const duplicate of [finalEvent, finalInbox]) {
      const counts = countMissionDeliveries({
        mainSessionID: MAIN,
        coordinatorSessionID: COORD,
        builderSessionIDs: [B1, B2],
        rootPrompt: ROOT,
        deliveries: [
          observation({ sessionID: MAIN, type: "user", text: ROOT }),
          worker(B1),
          worker(B2),
          finalMessage,
          duplicate,
        ],
      })
      expect(counts.mainFinal).toBe(1)
      expect(counts.mainFinalOutcome).toBe("verified")
      expect(counts.mainUnsolicited).toBe(1)
      expect(() => assertMissionDeliveries(counts, [B1, B2])).not.toThrow()
    }

    // The same child's completion on two channels is still one worker.
    const coordinatorCounts = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1],
      rootPrompt: ROOT,
      deliveries: [
        worker(B1),
        { ...worker(B1), id: "evt_worker", channel: "event" },
      ],
    })
    expect(coordinatorCounts.coordinatorWorkerCompletions).toBe(1)
  })

  test("counts two genuine identical final messages as two deliveries", () => {
    const counts = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      deliveries: [
        worker(B1),
        worker(B2),
        finalDelivery({ id: "msg_final_1" }),
        finalDelivery({ id: "msg_final_2" }),
      ],
    })
    expect(counts.mainFinal).toBe(2)
    expect(counts.mainUnsolicited).toBe(2)
    expect(counts.mainFinalOutcome).toBeUndefined()
    expect(() => assertMissionProgress(counts, [B1, B2])).toThrow(
      /2 final deliveries, expected exactly 1/,
    )
    expect(() => assertMissionDeliveries(counts, [B1, B2])).toThrow(/2 final deliveries/)
  })

  test("fails progress immediately on misrouted or malformed deliveries", () => {
    const base = {
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
    }
    const workerToMain = countMissionDeliveries({
      ...base,
      deliveries: [
        worker(B1),
        worker(B2),
        observation({ sessionID: MAIN, source: "subagent", childID: B1, text: "done" }),
        finalDelivery(),
      ],
    })
    expect(() => assertMissionProgress(workerToMain, [B1, B2])).toThrow(
      /main received 1 worker-completion/,
    )

    const unrecognized = countMissionDeliveries({
      ...base,
      deliveries: [worker(B1), worker(B2), observation({ text: "mission complete" })],
    })
    expect(() => assertMissionProgress(unrecognized, [B1, B2])).toThrow(
      /not the real final shape/,
    )

    const unverified = countMissionDeliveries({
      ...base,
      deliveries: [
        worker(B1),
        worker(B2),
        finalDelivery({ text: "[orca] Mission mis_abc finished: unverified" }),
      ],
    })
    expect(() => assertMissionProgress(unverified, [B1, B2])).toThrow(
      /final outcome was unverified/,
    )
  })

  test("flags worker and coordinator-idle deliveries to main", () => {
    const counts = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      missionID: "mis_1",
      deliveries: [
        observation({ sessionID: MAIN, type: "user", text: ROOT }),
        worker(B1),
        worker(B2),
        observation({
          sessionID: MAIN,
          type: "synthetic",
          source: "subagent",
          childID: B1,
          text: "worker done",
        }),
        observation({
          sessionID: MAIN,
          type: "synthetic",
          source: "subagent",
          childID: COORD,
          text: "coordinator idle",
        }),
        finalDelivery(),
      ],
    })

    expect(counts.mainWorkerCompletions).toBe(1)
    expect(counts.mainCoordinatorIdle).toBe(1)
    expect(counts.mainUnsolicited).toBe(3)
    expect(() => assertMissionDeliveries(counts, [B1, B2])).toThrow(
      /main received 1 worker-completion deliveries/,
    )

    const idleOnly = { ...counts, mainWorkerCompletions: 0, mainUnsolicited: 2 }
    expect(() => assertMissionDeliveries(idleOnly, [B1, B2])).toThrow(
      /1 coordinator-idle deliveries/,
    )
  })

  test("requires both worker completions and exactly one final delivery", () => {
    const missingOne = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      missionID: "mis_1",
      deliveries: [worker(B1), finalDelivery()],
    })
    expect(() => assertMissionDeliveries(missingOne, [B1, B2])).toThrow(/1\/2 worker completions/)

    const twoFinals = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      missionID: "mis_1",
      deliveries: [worker(B1), worker(B2), finalDelivery(), finalDelivery({ id: "msg_3" })],
    })
    expect(twoFinals.mainFinal).toBe(2)
    expect(twoFinals.mainUnsolicited).toBe(2)
    expect(() => assertMissionDeliveries(twoFinals, [B1, B2])).toThrow(/2 final deliveries/)

    const unexpected = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      missionID: "mis_1",
      deliveries: [worker(B1), worker(B2), finalDelivery(), observation({ text: "extra" })],
    })
    expect(unexpected.mainOther).toBe(1)
    expect(() => assertMissionDeliveries(unexpected, [B1, B2])).toThrow(/1 unexpected deliveries/)
  })

  test("requires the real final heading instead of inferring any single delivery", () => {
    const unrecognized = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      deliveries: [worker(B1), worker(B2), observation({ text: "mission complete" })],
    })
    expect(unrecognized.mainFinal).toBe(0)
    expect(unrecognized.mainOther).toBe(1)
    expect(unrecognized.mainUnsolicited).toBe(1)
    expect(() => assertMissionDeliveries(unrecognized, [B1, B2])).toThrow(
      /0 final deliveries.*real \[orca\] Mission/,
    )

    const tagged = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      deliveries: [worker(B1), worker(B2), finalDelivery()],
    })
    expect(tagged.mainFinal).toBe(1)
    expect(tagged.mainFinalOutcome).toBe("verified")
    expect(() => assertMissionDeliveries(tagged, [B1, B2])).not.toThrow()
  })

  test("rejects a final whose outcome is not verified", () => {
    for (const outcome of ["unverified", "failed"] as const) {
      const counts = countMissionDeliveries({
        mainSessionID: MAIN,
        coordinatorSessionID: COORD,
        builderSessionIDs: [B1, B2],
        rootPrompt: ROOT,
        deliveries: [
          worker(B1),
          worker(B2),
          finalDelivery({
            text: `[orca] Mission mis_abc finished: ${outcome}\nGoal: two files`,
          }),
        ],
      })
      expect(counts.mainFinalOutcome).toBe(outcome)
      expect(() => assertMissionDeliveries(counts, [B1, B2])).toThrow(
        new RegExp(`final outcome was ${outcome}`),
      )
    }
  })

  test("classifies stalled and failed mission notices separately", () => {
    for (const [text, field] of [
      ["[orca] Mission mis_abc stalled.\nGoal: two files", "mainStalled"],
      ["[orca] Mission mis_abc failed.\nGoal: two files\nReason: boom", "mainFailed"],
    ] as const) {
      const counts = countMissionDeliveries({
        mainSessionID: MAIN,
        coordinatorSessionID: COORD,
        builderSessionIDs: [B1, B2],
        rootPrompt: ROOT,
        deliveries: [worker(B1), worker(B2), observation({ text })],
      })
      expect(counts[field]).toBe(1)
      expect(counts.mainOther).toBe(0)
      expect(() => assertMissionDeliveries(counts, [B1, B2])).toThrow(/mission notices/)
    }
  })

  test("counts duplicate finals so the no-crash scenario asserts exactly one", () => {
    const counts = countMissionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompt: ROOT,
      deliveries: [worker(B1), worker(B2), finalDelivery(), finalDelivery({ id: "msg_3" })],
    })
    expect(counts.mainFinal).toBe(2)
    expect(counts.mainFinalOutcome).toBeUndefined()
    expect(() => assertMissionDeliveries(counts, [B1, B2])).toThrow(/2 final deliveries/)
  })

  test("requires one dispatch of two orders/two children and a verified verify", () => {
    const runID = "run_mission"
    const events = [
      event({
        event: "dispatch.ok",
        runID,
        subsystem: "dispatch",
        data: { orders: 2, spawned: 2 },
      }),
      event({
        event: "order.stage",
        runID,
        orderID: "a",
        subsystem: "order",
        data: { stage: "verified" },
      }),
      event({
        event: "verify.ok",
        runID,
        subsystem: "verify",
        data: { orders: 2, verdict: "verified" },
      }),
    ]
    expect(assertMissionDiagnostics(events, runID)).toEqual({
      dispatch: 1,
      verify: 1,
      stages: 1,
    })

    expect(() =>
      assertMissionDiagnostics(
        [
          ...events,
          event({
            event: "dispatch.ok",
            runID,
            subsystem: "dispatch",
            data: { orders: 2, spawned: 2 },
          }),
        ],
        runID,
      ),
    ).toThrow(/one dispatch.ok.*found 2/)
    expect(() =>
      assertMissionDiagnostics(
        events.map((entry) =>
          entry.event === "dispatch.ok" ? { ...entry, data: { orders: 1, spawned: 2 } } : entry,
        ),
        runID,
      ),
    ).toThrow(/1 orders, expected 2/)
    expect(() =>
      assertMissionDiagnostics(
        events.map((entry) =>
          entry.event === "dispatch.ok" ? { ...entry, data: { orders: 2, spawned: 1 } } : entry,
        ),
        runID,
      ),
    ).toThrow(/1 spawned children, expected 2/)
    expect(() =>
      assertMissionDiagnostics(events.filter((entry) => entry.event !== "verify.ok"), runID),
    ).toThrow(/expected a verify.ok/)
    expect(() =>
      assertMissionDiagnostics(
        events.map((entry) =>
          entry.event === "verify.ok" ? { ...entry, data: { orders: 2, verdict: "unverified" } } : entry,
        ),
        runID,
      ),
    ).toThrow(/did not record a verified verdict/)
    expect(() =>
      assertMissionDiagnostics(
        [...events, event({ event: "verify.error", runID, subsystem: "verify", outcome: "error" })],
        runID,
      ),
    ).toThrow(/error diagnostic/)
  })

  test("accepts two verified builder orders and rejects a missing file or verdict", () => {
    const run = {
      id: "run_mission",
      rootSessionID: COORD,
      revision: 4,
      orders: [
        {
          id: "a",
          stage: "verified",
          agent: "orca-builder",
          files: ["mission-alpha.txt"],
          childSessionID: B1,
          verdict: "verified",
          reasons: [],
          changedFiles: ["mission-alpha.txt"],
          checks: [{ name: "alpha", passed: true }],
        },
        {
          id: "b",
          stage: "verified",
          agent: "orca-builder",
          files: ["mission-beta.txt"],
          childSessionID: B2,
          verdict: "verified",
          reasons: [],
          changedFiles: ["mission-beta.txt"],
          checks: [{ name: "beta", passed: true }],
        },
      ],
      unattributed: [],
    }

    expect(() => assertMissionRun(run)).not.toThrow()
    expect(() =>
      assertMissionRun({ ...run, orders: [run.orders[0]!] }),
    ).toThrow(/exactly two orders/)
    expect(() =>
      assertMissionRun({
        ...run,
        orders: [run.orders[0]!, { ...run.orders[1]!, stage: "returned" }],
      }),
    ).toThrow(/not verified/)
    expect(() =>
      assertMissionRun({
        ...run,
        orders: [run.orders[0]!, { ...run.orders[1]!, changedFiles: [] }],
      }),
    ).toThrow(/not attributed/)
    expect(() =>
      assertMissionRun({
        ...run,
        orders: [run.orders[0]!, { ...run.orders[1]!, agent: "orca-researcher" }],
      }),
    ).toThrow(/used agent/)
  })
})

describe("host smoke decision helpers", () => {
  const MAIN = "ses_main"
  const COORD = "ses_coord"
  const B1 = "ses_builder_one"
  const B2 = "ses_builder_two"
  const ROOT_ONE = "Call the orca_delegate tool exactly once, now."
  const ROOT_TWO = "Call the orca_answer tool exactly once, now."
  const MISSION = "mis_abc"
  const DECISION = "dec_abc"

  function observation(overrides: Partial<DeliveryObservation>): DeliveryObservation {
    return {
      sessionID: MAIN,
      type: "user",
      text: "",
      channel: "message",
      ...overrides,
    }
  }

  function decisionDelivery(overrides: Partial<DeliveryObservation> = {}): DeliveryObservation {
    return observation({
      text:
        `[orca] Decision needed — mission ${MISSION} / decision ${DECISION}\n` +
        "Goal: one decision\nDecision: Which line?",
      ...overrides,
    })
  }

  function answerDelivery(overrides: Partial<DeliveryObservation> = {}): DeliveryObservation {
    return observation({
      sessionID: COORD,
      text:
        `[orca] Answer for decision ${DECISION}: beta\n` +
        `Mission: ${MISSION} — one decision`,
      ...overrides,
    })
  }

  function worker(childID: string): DeliveryObservation {
    return observation({
      sessionID: COORD,
      type: "synthetic",
      source: "subagent",
      childID,
      text: `status: done\nfiles: ${childID}`,
    })
  }

  function finalDelivery(overrides: Partial<DeliveryObservation> = {}): DeliveryObservation {
    return observation({
      text: `[orca] Mission ${MISSION} finished: verified\nGoal: one decision\nSummary: done`,
      ...overrides,
    })
  }

  function countsFrom(deliveries: readonly DeliveryObservation[]) {
    return countDecisionDeliveries({
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompts: [ROOT_ONE, ROOT_TWO],
      deliveries,
    })
  }

  function phaseOf(action: () => void): string {
    try {
      action()
    } catch (error) {
      if (error instanceof SmokeError) return error.phase
      throw error
    }
    return "none"
  }

  test("classifies the real decision, answer, and nudge formats", () => {
    expect(decisionIdentity(decisionDelivery())).toEqual({
      missionID: MISSION,
      decisionID: DECISION,
    })
    expect(decisionIdentity(observation({ text: "[orca] Mission mis_abc stalled." }))).toBeUndefined()
    expect(answerDecisionID(answerDelivery())).toBe(DECISION)
    expect(parseDecisionAnswer(answerDelivery())).toEqual({
      decisionID: DECISION,
      answer: "beta",
    })
    expect(answerDecisionID(decisionDelivery())).toBeUndefined()
    expect(
      isCoordinatorNudge(
        observation({
          sessionID: COORD,
          text: "[orca] Coordinator check: no own background work is running.",
        }),
      ),
    ).toBe(true)
    expect(isCoordinatorNudge(answerDelivery())).toBe(false)

    const decisionMessage = {
      id: "msg_decision",
      type: "user",
      text: decisionDelivery().text,
    }
    expect(decisionHasAssistantAfter([decisionMessage], DECISION)).toBe(false)
    expect(
      decisionHasAssistantAfter(
        [
          decisionMessage,
          { id: "msg_reply", type: "assistant", text: "Which line: alpha or beta?" },
        ],
        DECISION,
      ),
    ).toBe(true)
    expect(
      decisionHasAssistantAfter(
        [
          { id: "msg_reply", type: "assistant", text: "before" },
          decisionMessage,
        ],
        DECISION,
      ),
    ).toBe(false)
  })

  test("counts the happy path and isolates the two unsolicited main deliveries", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      observation({ type: "user", text: ROOT_TWO }),
      // Main's own output is not an inbound delivery.
      observation({ type: "assistant", text: "delegated" }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      worker(B2),
      answerDelivery({ id: "msg_answer" }),
      finalDelivery({ id: "msg_final" }),
    ])

    expect(counts).toEqual({
      mainDecisions: 1,
      decision: { missionID: MISSION, decisionID: DECISION },
      mainWorkerCompletions: 0,
      mainCoordinatorIdle: 0,
      coordinatorWorkerCompletions: 2,
      coordinatorBuilderIDs: [B1, B2],
      coordinatorAnswers: 1,
      coordinatorAnswerIDs: [DECISION],
      coordinatorAnswerValues: ["beta"],
      coordinatorNudges: 0,
      mainFinal: 1,
      mainFinalOutcome: "verified",
      mainStalled: 0,
      mainFailed: 0,
      mainOther: 0,
      mainUnsolicited: 2,
    })
    expect(() => assertDecisionComplete(counts, DECISION, "beta", [B1, B2])).not.toThrow()
    expect(() => assertDecisionOpen(counts)).toThrow(/answer before prompt 2/)
  })

  test("accepts the window before prompt 2 with one decision and one worker", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
    ])
    expect(counts.mainDecisions).toBe(1)
    expect(counts.coordinatorAnswers).toBe(0)
    expect(counts.coordinatorWorkerCompletions).toBe(1)
    expect(() => assertDecisionOpen(counts)).not.toThrow()
    expect(() => assertDecisionComplete(counts, DECISION, "beta", [B1])).toThrow(/0 answers/)
  })

  test("counts a duplicated decision delivery as two and fails the open window", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision_1" }),
      decisionDelivery({ id: "msg_decision_2" }),
      worker(B1),
    ])
    expect(counts.mainDecisions).toBe(2)
    expect(counts.decision).toBeUndefined()
    expect(phaseOf(() => assertDecisionOpen(counts))).toBe("decision-delivery")
  })

  test("fails a duplicated answer delivered to the coordinator", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      observation({ type: "user", text: ROOT_TWO }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      worker(B2),
      answerDelivery({ id: "msg_answer_1" }),
      answerDelivery({ id: "msg_answer_2" }),
      finalDelivery({ id: "msg_final" }),
    ])
    expect(counts.coordinatorAnswers).toBe(2)
    expect(phaseOf(() => assertDecisionComplete(counts, DECISION, "beta", [B1, B2]))).toBe(
      "decision-answer",
    )
  })

  test("requires exactly the beta answer for the delivered decision", () => {
    const base = [
      observation({ type: "user", text: ROOT_ONE }),
      observation({ type: "user", text: ROOT_TWO }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      worker(B2),
      finalDelivery({ id: "msg_final" }),
    ]

    const alpha = countsFrom([
      ...base,
      answerDelivery({
        id: "msg_answer",
        text: `[orca] Answer for decision ${DECISION}: alpha\nMission: ${MISSION} — one decision`,
      }),
    ])
    expect(phaseOf(() => assertDecisionComplete(alpha, DECISION, "beta", [B1, B2]))).toBe(
      "decision-answer",
    )

    const wrongID = countsFrom([
      ...base,
      answerDelivery({
        id: "msg_answer",
        text: "[orca] Answer for decision dec_other: beta\nMission: mis_other — one decision",
      }),
    ])
    expect(phaseOf(() => assertDecisionComplete(wrongID, DECISION, "beta", [B1, B2]))).toBe(
      "decision-answer",
    )
  })

  test("allows a coordinator nudge after the answer but not during the open window", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      observation({ type: "user", text: ROOT_TWO }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      worker(B2),
      answerDelivery({ id: "msg_answer" }),
      observation({
        sessionID: COORD,
        text: "[orca] Coordinator check: no own background work is running.",
      }),
      finalDelivery({ id: "msg_final" }),
    ])
    expect(counts.coordinatorNudges).toBe(1)
    expect(() => assertDecisionComplete(counts, DECISION, "beta", [B1, B2])).not.toThrow()
  })

  test("fails a second run or builder before the answer", () => {
    const run = (id: string, orderID: string) => ({
      id,
      rootSessionID: COORD,
      revision: 1,
      orders: [
        {
          id: orderID,
          stage: "returned",
          agent: "orca-builder",
          files: ["decision-a.txt"],
        },
      ],
      unattributed: [],
    })
    expect(() => assertDecisionOpenScope([run("run_a", "order_a")], [B1])).not.toThrow()
    expect(() =>
      assertDecisionOpenScope([run("run_a", "order_a"), run("run_b", "order_b")], [B1]),
    ).toThrow(/2 runs before the answer/)
    expect(() => assertDecisionOpenScope([run("run_a", "order_a")], [B1, B2])).toThrow(
      /2 builder sessions before the answer/,
    )
    expect(() =>
      assertDecisionOpenScope(
        [
          {
            ...run("run_a", "order_a"),
            orders: [
              ...run("run_a", "order_a").orders,
              { ...run("run_a", "order_a").orders[0]!, id: "order_extra" },
            ],
          },
        ],
        [B1],
      ),
    ).toThrow(/holds 2 orders/)
    expect(() => assertDecisionOpenScope([], [])).not.toThrow()
    expect(phaseOf(() => assertDecisionOpenScope([], []))).toBe("none")
  })

  test("fails a coordinator nudge or stalled notice while the decision is open", () => {
    const nudged = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      observation({
        sessionID: COORD,
        text: "[orca] Coordinator check: no own background work is running, no decision is open.",
      }),
    ])
    expect(nudged.coordinatorNudges).toBe(1)
    expect(phaseOf(() => assertDecisionOpen(nudged))).toBe("decision-nudge")

    const stalled = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      observation({ text: `[orca] Mission ${MISSION} stalled.\nGoal: one decision` }),
    ])
    expect(stalled.mainStalled).toBe(1)
    expect(phaseOf(() => assertDecisionOpen(stalled))).toBe("decision-notice")
  })

  test("fails an answer that reaches the coordinator before prompt 2", () => {
    const counts = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      answerDelivery({ id: "msg_answer" }),
    ])
    expect(counts.coordinatorAnswers).toBe(1)
    expect(phaseOf(() => assertDecisionOpen(counts))).toBe("decision-premature-answer")
  })

  test("a third harness prompt exceeds the two-prompt decision budget", () => {
    const budget = new ProviderBudget(2)
    budget.spend("decision root prompt")
    budget.spend("decision answer prompt")
    expect(budget.used).toBe(2)
    expect(() => budget.spend("decision third prompt")).toThrow(
      /provider budget exhausted before decision third prompt/,
    )
    expect(budget.used).toBe(2)
    expect(() => budget.assert()).not.toThrow()
    expect(() => assertProviderBudget(3, 2)).toThrow(/expected 2 provider invocations, used 3/)
  })

  test("parses the decision scenario and documents its two-prompt budget", () => {
    expect(parseScenarioArg(["--scenario", "decision"])).toEqual({
      scenario: "decision",
      help: false,
    })
    expect(ACTIVE_SCENARIOS.has("decision")).toBe(true)
    expect(LEGACY_SCENARIOS.has("decision")).toBe(false)
    expect(() => parseScenarioArg(["--scenario", "nope"])).toThrow(/mission, decision/)
    const usage = usageText().join("\n")
    expect(usage).toContain("decision")
    expect(usage).toContain("hard budget: 2 harness prompts to main")
  })

  test("writes literal, small-model-friendly prompts for both phases", () => {
    const first = decisionPrompt()
    expect(first).toContain("Call the orca_delegate tool exactly once")
    expect(first).toContain("decision-a.txt")
    expect(first).toContain("decision-b.txt")
    expect(first).toContain('\\"kind\\": \\"decision\\"')
    expect(first).toContain("alpha")
    expect(first).toContain("beta")
    expect(first).toContain("IGNORE its Action line: do not call orca_answer")
    expect(first).toContain("choice=<the exact answer text you received>")
    expect(first).toContain("Do not hardcode alpha or beta")
    expect(first).not.toContain("grep -qx 'choice=beta'")
    expect(first).toContain("Order A's files scope deliberately includes")
    expect(first).toContain("Wait until BOTH worker completions")
    expect(first).toContain("Only then call `orca_verify")
    expect(first).toContain("orca_verify({ runID })")

    const second = decisionAnswerPrompt(MISSION, DECISION)
    expect(second).toContain("Call the orca_answer tool exactly once")
    expect(second).toContain(MISSION)
    expect(second).toContain(DECISION)
    expect(second).toContain('"answer": "beta"')
  })

  test("requires two one-order verified runs with the workaround scopes", () => {
    const run = (
      id: string,
      files: string[],
      changedFiles: string[],
      child: string,
      orderID: string,
    ) => ({
      id,
      rootSessionID: COORD,
      revision: 1,
      orders: [
        {
          id: orderID,
          stage: "verified",
          agent: "orca-builder",
          files,
          childSessionID: child,
          verdict: "verified",
          reasons: [],
          changedFiles,
          checks: [{ name: "line", passed: true }],
        },
      ],
      unattributed: [],
    })
    const runs = [
      run(
        "run_a",
        ["decision-a.txt", "decision-b.txt"],
        ["decision-a.txt", "decision-b.txt"],
        B1,
        "order_a",
      ),
      run("run_b", ["decision-b.txt"], ["decision-b.txt"], B2, "order_b"),
    ]
    expect(() => assertDecisionRuns(runs)).not.toThrow()
    expect(() => assertDecisionRuns(runs.slice(0, 1))).toThrow(/exactly two runs/)
    expect(() =>
      assertDecisionRuns([
        runs[0],
        { ...runs[1], orders: [{ ...runs[1]!.orders[0]!, stage: "returned" }] },
      ]),
    ).toThrow(/not verified/)
    expect(() =>
      assertDecisionRuns([
        { ...runs[0], orders: [{ ...runs[0]!.orders[0]!, files: ["decision-a.txt"] }] },
        runs[1],
      ]),
    ).toThrow(/expected both decision files/)
    expect(() =>
      assertDecisionRuns([
        runs[0],
        {
          ...runs[1],
          orders: [
            {
              ...runs[1]!.orders[0]!,
              changedFiles: ["decision-a.txt", "decision-b.txt"],
            },
          ],
        },
      ]),
    ).toThrow(/re-attributed to run B/)
  })

  test("requires one one-order dispatch and verify per decision run", () => {
    const events = [
      event({
        event: "dispatch.ok",
        runID: "run_a",
        subsystem: "dispatch",
        data: { orders: 1, spawned: 1 },
      }),
      event({
        event: "verify.ok",
        runID: "run_a",
        subsystem: "verify",
        data: { orders: 1, verdict: "verified" },
      }),
      event({
        event: "dispatch.ok",
        runID: "run_b",
        subsystem: "dispatch",
        data: { orders: 1, spawned: 1 },
      }),
      event({
        event: "verify.ok",
        runID: "run_b",
        subsystem: "verify",
        data: { orders: 1, verdict: "verified" },
      }),
    ]
    expect(assertDecisionDiagnostics(events, ["run_a", "run_b"])).toEqual({
      dispatch: 2,
      verify: 2,
      stages: 0,
    })
    expect(() => assertDecisionDiagnostics(events, ["run_a"])).toThrow(/two runs/)
    expect(() =>
      assertDecisionDiagnostics(
        events.map((entry) =>
          entry.runID === "run_a" && entry.event === "dispatch.ok"
            ? { ...entry, data: { orders: 2, spawned: 1 } }
            : entry,
        ),
        ["run_a", "run_b"],
      ),
    ).toThrow(/2 orders, expected 1/)
  })

  test("counts one delivery seen through message and event once, but two messages twice", () => {
    const message = decisionDelivery({ id: "msg_decision" })
    const echo = decisionDelivery({ id: "msg_decision", channel: "event" })
    const single = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      message,
      echo,
      worker(B1),
    ])
    expect(single.mainDecisions).toBe(1)

    const duplicate = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      message,
      decisionDelivery({ id: "msg_decision_2" }),
      worker(B1),
    ])
    expect(duplicate.mainDecisions).toBe(2)
  })

  test("fails worker completions and coordinator idles delivered to main", () => {
    const workerToMain = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      { ...worker(B1), sessionID: MAIN },
    ])
    expect(workerToMain.mainWorkerCompletions).toBe(1)
    expect(phaseOf(() => assertDecisionOpen(workerToMain))).toBe("decision-main-isolation")

    const coordinatorIdle = countsFrom([
      observation({ type: "user", text: ROOT_ONE }),
      decisionDelivery({ id: "msg_decision" }),
      observation({
        sessionID: MAIN,
        type: "synthetic",
        source: "subagent",
        childID: COORD,
        text: "coordinator idle",
      }),
    ])
    expect(coordinatorIdle.mainCoordinatorIdle).toBe(1)
    expect(phaseOf(() => assertDecisionOpen(coordinatorIdle))).toBe("decision-main-isolation")
  })

  test("rejects an unverified final and a missing final after the answer", () => {
    const base = [
      observation({ type: "user", text: ROOT_ONE }),
      observation({ type: "user", text: ROOT_TWO }),
      decisionDelivery({ id: "msg_decision" }),
      worker(B1),
      worker(B2),
      answerDelivery({ id: "msg_answer" }),
    ]
    const unverified = countsFrom([
      ...base,
      finalDelivery({
        id: "msg_final",
        text: `[orca] Mission ${MISSION} finished: unverified\nGoal: one decision`,
      }),
    ])
    expect(unverified.mainFinalOutcome).toBe("unverified")
    expect(phaseOf(() => assertDecisionComplete(unverified, DECISION, "beta", [B1, B2]))).toBe(
      "decision-final",
    )

    const missingFinal = countsFrom(base)
    expect(missingFinal.mainFinal).toBe(0)
    expect(phaseOf(() => assertDecisionComplete(missingFinal, DECISION, "beta", [B1, B2]))).toBe(
      "decision-final",
    )
  })

  test("replays a saved complete dump offline with the same counts", () => {
    const dump = {
      scenario: "decision",
      stage: "complete" as const,
      mainSessionID: MAIN,
      coordinatorSessionID: COORD,
      builderSessionIDs: [B1, B2],
      rootPrompts: [ROOT_ONE, ROOT_TWO],
      missionID: MISSION,
      decisionID: DECISION,
      answer: "beta",
      runIDs: ["run_a", "run_b"],
      deliveries: [
        observation({ type: "user", text: ROOT_ONE }),
        observation({ type: "user", text: ROOT_TWO }),
        decisionDelivery({ id: "msg_decision" }),
        worker(B1),
        worker(B2),
        answerDelivery({ id: "msg_answer" }),
        finalDelivery({ id: "msg_final" }),
      ],
    }
    expect(parseDecisionReplayDump(dump)).toBe(dump)
    const result = replayDecisionDump(dump)
    expect(result.stage).toBe("complete")
    expect(result.counts.mainUnsolicited).toBe(2)
    expect(result.counts.mainDecisions).toBe(1)
    expect(result.counts.coordinatorWorkerCompletions).toBe(2)
    expect(result.counts.coordinatorAnswers).toBe(1)

    // The dump is still re-validated: a changed outcome fails offline too.
    const unverified = {
      ...dump,
      deliveries: dump.deliveries.map((delivery) =>
        delivery.id === "msg_final"
          ? { ...delivery, text: `[orca] Mission ${MISSION} finished: unverified` }
          : delivery,
      ),
    }
    expect(phaseOf(() => replayDecisionDump(unverified))).toBe("decision-final")

    expect(() => parseDecisionReplayDump({})).toThrow(/mainSessionID/)
    expect(() =>
      parseDecisionReplayDump({ ...dump, deliveries: [{ sessionID: MAIN }] }),
    ).toThrow(/deliveries/)
    expect(() =>
      replayDecisionDump({ ...dump, decisionID: undefined }),
    ).toThrow(/decisionID and answer/)
  })

  test("parses the offline replay flag without a scenario", () => {
    const parsed = parseScenarioArg(["--replay", "/var/tmp/decision-observation.json"])
    expect(parsed.help).toBe(false)
    expect(parsed.replay).toBe("/var/tmp/decision-observation.json")
    expect(parseScenarioArg(["--replay=/tmp/dump.json"]).replay).toBe("/tmp/dump.json")
    expect(() => parseScenarioArg(["--replay"])).toThrow(/requires a decision-observation/)
    expect(usageText().join("\n")).toContain("--replay")
  })
})

describe("host smoke isolation", () => {
  test("builds all four XDG roots inside scratch and strips inherited overrides", () => {
    const scratch = "/var/tmp/orca-host-smoke-isolation"
    const env = buildServerEnv(scratch, {
      HOME: "/home/real",
      PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: "/home/real/.config",
      XDG_DATA_HOME: "/home/real/.local/share",
      XDG_STATE_HOME: "/home/real/.local/state",
      XDG_CACHE_HOME: "/home/real/.cache",
      OPENCODE_DB: "/home/real/.local/share/opencode/opencode.db",
      OPENCODE_API_KEY: "must-not-leak",
    })
    const xdg = scratchXdgPaths(scratch)

    expect(env.XDG_CONFIG_HOME).toBe(xdg.config)
    expect(env.XDG_DATA_HOME).toBe(xdg.data)
    expect(env.XDG_STATE_HOME).toBe(xdg.state)
    expect(env.XDG_CACHE_HOME).toBe(xdg.cache)
    for (const path of [xdg.config, xdg.data, xdg.state, xdg.cache]) {
      expect(path.startsWith(scratch)).toBe(true)
    }
    // The inherited real values and DB override must not survive.
    expect(env.OPENCODE_DB).toBeUndefined()
    expect(env.OPENCODE_API_KEY).toBeUndefined()
    expect(env.HOME).toBe("/home/real")
  })

  test("only provider-backed scenarios receive credentials", () => {
    expect(needsProviderCredentials("doctor")).toBe(false)
    expect(needsProviderCredentials("mission")).toBe(true)
    expect(needsProviderCredentials("decision")).toBe(true)
    expect(needsProviderCredentials("canonical")).toBe(true)
    expect(needsProviderCredentials("worktree")).toBe(true)

    const env = buildServerEnv("/var/tmp/orca-host-smoke-doctor", {
      OPENCODE_API_KEY: "must-not-leak",
    })
    expect(env.OPENCODE_API_KEY).toBeUndefined()
  })

  test("preflight refuses equal, inside, and symlinked real data directories", async () => {
    const base = await mkdtemp(join(tmpdir(), "orca-isolation-"))
    try {
      const scratch = join(base, "scratch")
      await mkdir(scratch)
      const real: IsolationPaths = {
        data: join(base, "real", "data", "opencode"),
        state: join(base, "real", "state", "opencode"),
        cache: join(base, "real", "cache", "opencode"),
        config: join(base, "real", "config", "opencode"),
      }
      await mkdir(real.data, { recursive: true })

      // A distinct scratch tree passes.
      expect(() => assertServerIsolation(scratch, buildServerEnv(scratch), real)).not.toThrow()

      // The data directory equals the real one.
      const equalEnv = {
        ...buildServerEnv(real.data),
        XDG_DATA_HOME: join(real.data, ".."),
      }
      expect(() => assertServerIsolation(real.data, equalEnv, real)).toThrow(/real data/)

      // The data directory sits inside the real one.
      const insideEnv = {
        ...buildServerEnv(real.data),
        XDG_DATA_HOME: real.data,
      }
      expect(() => assertServerIsolation(real.data, insideEnv, real)).toThrow(/real data/)

      // A symlinked scratch data root resolves back into the real one.
      const linkedScratch = join(base, "linked-scratch")
      await mkdir(linkedScratch)
      await mkdir(join(base, "linked-target", "opencode"), { recursive: true })
      await symlink(join(base, "linked-target"), join(linkedScratch, "xdg-data"))
      const linkedReal: IsolationPaths = {
        ...real,
        data: join(base, "linked-target", "opencode"),
      }
      expect(() =>
        assertServerIsolation(linkedScratch, buildServerEnv(linkedScratch), linkedReal),
      ).toThrow(/scratch|real data/)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test("preflights a not-yet-existing scratch path without creating it", async () => {
    const base = await mkdtemp(join(tmpdir(), "orca-isolation-missing-"))
    try {
      const missing = join(base, "does", "not", "exist")
      const real: IsolationPaths = {
        data: join(base, "real", "data", "opencode"),
        state: join(base, "real", "state", "opencode"),
        cache: join(base, "real", "cache", "opencode"),
        config: join(base, "real", "config", "opencode"),
      }

      expect(existsSync(missing)).toBe(false)
      expect(() => assertServerIsolation(missing, buildServerEnv(missing), real)).not.toThrow()
      expect(existsSync(missing)).toBe(false)

      expect(() => assertScratchRootIsolation(real.data, real)).toThrow(/real data/)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test("preflight covers state, cache, config, and OPENCODE_DB", async () => {
    const base = await mkdtemp(join(tmpdir(), "orca-isolation-kinds-"))
    try {
      const scratch = join(base, "scratch")
      await mkdir(scratch)
      const real: IsolationPaths = {
        data: join(base, "real", "data", "opencode"),
        state: join(base, "real", "state", "opencode"),
        cache: join(base, "real", "cache", "opencode"),
        config: join(base, "real", "config", "opencode"),
      }

      for (const key of ["state", "cache", "config"] as const) {
        const env = {
          ...buildServerEnv(real[key]),
          [`XDG_${key.toUpperCase()}_HOME`]: dirname(real[key]),
        }
        expect(() => assertServerIsolation(real[key], env, real)).toThrow(
          new RegExp(`real ${key}`),
        )
      }

      expect(() =>
        assertServerIsolation(
          scratch,
          { ...buildServerEnv(scratch), OPENCODE_DB: join(real.data, "opencode.db") },
          real,
        ),
      ).toThrow(/OPENCODE_DB/)

      expect(() =>
        assertServerIsolation(
          scratch,
          {
            ...buildServerEnv(scratch),
            OPENCODE_DB: join(scratch, "xdg-data", "opencode", "opencode.db"),
          },
          real,
        ),
      ).not.toThrow()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test("uses an unscoped session listing for the isolation check", () => {
    expect(allSessionsRequest()).toEqual({ method: "GET", path: "/api/session" })
    try {
      parseSessionList({}, "isolation")
      throw new Error("expected a malformed page to throw")
    } catch (error) {
      expect(error).toBeInstanceOf(SmokeError)
      expect((error as SmokeError).phase).toBe("isolation")
    }
  })

  test("keeps four-character credential secrets for redaction", () => {
    expect(
      credentialSecrets(JSON.stringify([{ value: { type: "api", key: "abcd" } }])),
    ).toContain("abcd")
  })

  test("scrubs credentials from a fixture database and removes secret bytes", async () => {
    const base = await mkdtemp(join(tmpdir(), "orca-scrub-"))
    const databasePath = join(base, "opencode.db")
    const secret = "fake-secret-4b1c"
    try {
      const database = new Database(databasePath)
      try {
        database.run(
          "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT)",
        )
        database.run("CREATE TABLE session (id TEXT PRIMARY KEY)")
        database.run(
          "INSERT INTO credential VALUES (?, ?, ?)",
          ["cred_1", "opencode", JSON.stringify({ type: "key", key: secret })],
        )
        database.run("INSERT INTO session VALUES (?)", ["ses_keep"])
      } finally {
        database.close()
      }

      expect((await readFile(databasePath)).includes(Buffer.from(secret))).toBe(true)
      const result = await scrubCredentialDatabase(databasePath)
      expect(result).toEqual({ verified: true, retained: true, databasePath })
      expect(existsSync(databasePath)).toBe(true)

      const bytes = await readFile(databasePath)
      expect(bytes.includes(Buffer.from(secret))).toBe(false)
      const check = new Database(databasePath, { readonly: true })
      try {
        expect(
          (check.query("SELECT COUNT(*) AS count FROM credential").get() as { count: number })
            .count,
        ).toBe(0)
        expect(
          (check.query("SELECT COUNT(*) AS count FROM session").get() as { count: number })
            .count,
        ).toBe(1)
      } finally {
        check.close()
      }
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
