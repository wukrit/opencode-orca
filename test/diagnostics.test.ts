import { createHash } from "node:crypto"
import { describe, expect, spyOn, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  DEFAULT_DIAGNOSTICS_LEVEL,
  DEFAULT_MAX_EVENTS,
  DIAGNOSTIC_EVENT_NAMES,
  DIAGNOSTIC_SUBSYSTEMS,
  HARD_MAX_EVENTS,
  MAX_DATA_NUMBER,
  MAX_DURATION_MS,
  MAX_EVENT_BYTES,
  configureDiagnostics,
  diagnosticsHealth,
  emitDiagnostic,
  exportDiagnostics,
  hashSessionID,
  resetDiagnosticsForTests,
  type DiagnosticEvent,
  type DiagnosticInput,
} from "../src/orca/diagnostics.ts"

function context(): OrcaContext {
  return {} as OrcaContext
}

/** Emit an intentionally hostile payload from a test. */
function emitRaw(ctx: OrcaContext, input: unknown): DiagnosticEvent | undefined {
  return emitDiagnostic(ctx, input as DiagnosticInput)
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function withClock<T>(start: number, run: () => T): T {
  let now = start
  const clock = spyOn(Date, "now").mockImplementation(() => now++)
  try {
    return run()
  } finally {
    clock.mockRestore()
  }
}

describe("diagnostics setup", () => {
  test("is a no-op without configuration", () => {
    const ctx = context()

    expect(emitDiagnostic(ctx, { event: "setup.start" })).toBeUndefined()
    expect(exportDiagnostics(ctx)).toEqual({
      v: 1,
      enabled: false,
      order: "newest",
      events: [],
      total: 0,
      truncated: false,
      dropped: 0,
    })
    expect(diagnosticsHealth(ctx)).toEqual({
      enabled: false,
      level: DEFAULT_DIAGNOSTICS_LEVEL,
      buffered: 0,
      dropped: 0,
      emitted: 0,
    })
  })

  test("stays inert while disabled and clears buffered state on reconfigure", () => {
    const ctx = context()

    configureDiagnostics(ctx, { enabled: false, level: "debug", maxEvents: 10 })
    expect(emitDiagnostic(ctx, { event: "setup.start", level: "error" })).toBeUndefined()
    expect(diagnosticsHealth(ctx)).toEqual({
      enabled: false,
      level: "debug",
      buffered: 0,
      dropped: 0,
      emitted: 0,
    })

    configureDiagnostics(ctx, { enabled: true })
    expect(emitDiagnostic(ctx, { event: "setup.start" })).toBeDefined()
    expect(diagnosticsHealth(ctx).buffered).toBe(1)

    configureDiagnostics(ctx, { enabled: false })
    expect(diagnosticsHealth(ctx).buffered).toBe(0)
    expect(exportDiagnostics(ctx).events).toEqual([])
  })

  test("reset-for-tests drops one context or every context", () => {
    const first = context()
    const second = context()
    configureDiagnostics(first, { enabled: true })
    configureDiagnostics(second, { enabled: true })
    emitDiagnostic(first, { event: "setup.start" })
    emitDiagnostic(second, { event: "setup.start" })

    resetDiagnosticsForTests(first)
    expect(diagnosticsHealth(first).enabled).toBe(false)
    expect(diagnosticsHealth(first).buffered).toBe(0)
    expect(diagnosticsHealth(second).buffered).toBe(1)

    resetDiagnosticsForTests()
    expect(diagnosticsHealth(second).enabled).toBe(false)
    expect(diagnosticsHealth(second).buffered).toBe(0)
    expect(emitDiagnostic(second, { event: "setup.start" })).toBeUndefined()
  })
})

describe("per-context isolation", () => {
  test("separate contexts keep separate events, levels and ring counters", () => {
    const left = context()
    const right = context()

    configureDiagnostics(left, { enabled: true, level: "debug", maxEvents: 2 })
    configureDiagnostics(right, { enabled: true, level: "error", maxEvents: 5 })

    emitDiagnostic(left, { event: "setup.start", level: "info" })
    expect(emitDiagnostic(right, { event: "dispatch.start", level: "debug" })).toBeUndefined()
    emitDiagnostic(right, { event: "track.error", level: "error" })

    expect(exportDiagnostics(left, { order: "oldest" }).events.map((event) => event.event)).toEqual([
      "setup.start",
    ])
    expect(exportDiagnostics(right, { order: "oldest" }).events.map((event) => event.event)).toEqual([
      "track.error",
    ])

    // Overflow on the left must not touch the right's counters.
    emitDiagnostic(left, { event: "setup.ok", data: { agents: 1, skills: 1, tools: 1 } })
    emitDiagnostic(left, { event: "setup.error", data: { phase: "agents" } })

    expect(diagnosticsHealth(left)).toMatchObject({ buffered: 2, dropped: 1, emitted: 3 })
    expect(diagnosticsHealth(right)).toMatchObject({ buffered: 1, dropped: 0, emitted: 1 })
  })
})

describe("levels", () => {
  test("filters below the configured minimum", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, level: "warn" })

    expect(emitDiagnostic(ctx, { event: "setup.start", level: "debug" })).toBeUndefined()
    expect(emitDiagnostic(ctx, { event: "setup.start", level: "info" })).toBeUndefined()
    expect(emitDiagnostic(ctx, { event: "setup.start", level: "warn" })).toBeDefined()
    expect(emitDiagnostic(ctx, { event: "setup.start", level: "error" })).toBeDefined()

    expect(exportDiagnostics(ctx, { order: "oldest" }).events.map((event) => event.level)).toEqual([
      "warn",
      "error",
    ])
    expect(diagnosticsHealth(ctx)).toMatchObject({ buffered: 2, dropped: 0, emitted: 2 })
  })

  test("defaults to info", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    expect(emitDiagnostic(ctx, { event: "setup.start", level: "debug" })).toBeUndefined()
    expect(emitDiagnostic(ctx, { event: "setup.start", level: "info" })).toBeDefined()
    expect(diagnosticsHealth(ctx).level).toBe("info")
  })

  test("treats events named *.error as error level when level is omitted", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, level: "warn" })

    expect(emitDiagnostic(ctx, { event: "track.error", data: { phase: "parse" } })).toBeDefined()
    expect(emitDiagnostic(ctx, { event: "setup.ok", data: { agents: 1 } })).toBeUndefined()
    expect(exportDiagnostics(ctx).events.map((event) => event.level)).toEqual(["error"])
  })
})

describe("rpc method allowlist", () => {
  test("records every RPC method tag on request and error", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    for (const method of [
      "state",
      "missions",
      "missionList",
      "missionDetail",
    ] as const) {
      expect(emitDiagnostic(ctx, { event: "rpc.request", data: { method } })?.data).toEqual({
        method,
      })
      expect(emitDiagnostic(ctx, { event: "rpc.error", data: { method } })?.data).toEqual({
        method,
      })
    }

    // Unknown methods are still dropped rather than stored as free-form text.
    expect(emitRaw(ctx, { event: "rpc.request", data: { method: "shell" } })?.data).toBeUndefined()
    expect(emitRaw(ctx, { event: "rpc.error", data: { method: "shell" } })?.data).toBeUndefined()
  })
})

describe("ring buffer", () => {
  test("drops the oldest event and counts it", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, maxEvents: 3 })

    withClock(100, () => {
      for (let index = 0; index < 5; index += 1) {
        emitDiagnostic(ctx, { event: "setup.start" })
      }
    })

    const exported = exportDiagnostics(ctx, { order: "oldest", limit: 10 })
    expect(exported.events.map((event) => event.ts)).toEqual([102, 103, 104])
    expect(diagnosticsHealth(ctx)).toMatchObject({ buffered: 3, dropped: 2, emitted: 5 })
  })

  test("defaults to 1000 events", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    for (let index = 0; index < DEFAULT_MAX_EVENTS + 1; index += 1) {
      emitDiagnostic(ctx, { event: "setup.start" })
    }

    expect(diagnosticsHealth(ctx)).toMatchObject({
      buffered: DEFAULT_MAX_EVENTS,
      dropped: 1,
      emitted: DEFAULT_MAX_EVENTS + 1,
    })
  })

  test("clamps maxEvents to the hard cap", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, maxEvents: 999_999 })

    for (let index = 0; index < HARD_MAX_EVENTS + 1; index += 1) {
      emitDiagnostic(ctx, { event: "setup.start" })
    }

    expect(diagnosticsHealth(ctx)).toMatchObject({
      buffered: HARD_MAX_EVENTS,
      dropped: 1,
      emitted: HARD_MAX_EVENTS + 1,
    })
  })

  test("treats a malformed maxEvents as the default", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, maxEvents: Number.NaN })

    for (let index = 0; index < DEFAULT_MAX_EVENTS + 1; index += 1) {
      emitDiagnostic(ctx, { event: "setup.start" })
    }

    expect(diagnosticsHealth(ctx)).toMatchObject({
      buffered: DEFAULT_MAX_EVENTS,
      dropped: 1,
    })
  })

  test("clamps an infinite maxEvents to the hard cap rather than the default", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, maxEvents: Number.POSITIVE_INFINITY })

    for (let index = 0; index < DEFAULT_MAX_EVENTS + 1; index += 1) {
      emitDiagnostic(ctx, { event: "setup.start" })
    }

    // More than the default survived, so Infinity took the hard-cap branch.
    expect(diagnosticsHealth(ctx)).toMatchObject({
      buffered: DEFAULT_MAX_EVENTS + 1,
      dropped: 0,
      emitted: DEFAULT_MAX_EVENTS + 1,
    })
  })
})

describe("redaction", () => {
  test("keeps only allowlisted fields and never stores content", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    const secret = "SECRET prompt /etc/passwd https://example.com token=abc"

    const event = emitRaw(ctx, {
      event: "setup.ok",
      runID: "run_ok",
      orderID: "W1",
      errorCode: "E_SETUP",
      durationMs: 12.6,
      outcome: "ok",
      rootSessionID: "ses_root_RAW",
      childSessionID: "ses_child_RAW",
      data: {
        agents: 2,
        skills: 1,
        tools: 3,
        message: secret,
        prompt: secret,
        goal: secret,
        note: secret,
        answer: secret,
        patch: secret,
        file: secret,
        content: secret,
        command: secret,
        output: secret,
        url: secret,
        path: secret,
        env: secret,
        error: new Error(secret),
      },
    })

    expect(event).toBeDefined()
    expect(event?.runID).toBe("run_ok")
    expect(event?.orderID).toBe("W1")
    expect(event?.errorCode).toBe("E_SETUP")
    expect(event?.durationMs).toBe(12.6)
    expect(event?.outcome).toBe("ok")
    expect(event?.rootSessionIDHash).toBe(hashSessionID("ses_root_RAW"))
    expect(event?.childSessionIDHash).toBe(hashSessionID("ses_child_RAW"))
    expect(event?.data).toEqual({ agents: 2, skills: 1, tools: 3 })

    const serialized = JSON.stringify(event)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain("ses_root_RAW")
    for (const forbidden of [
      "message",
      "prompt",
      "goal",
      "note",
      "answer",
      "patch",
      "file",
      "content",
      "command",
      "output",
      "url",
      "path",
      "env",
      "error",
    ]) {
      expect(serialized).not.toContain(`"${forbidden}":`)
    }
  })

  test("drops token-shaped fields that look like paths, URLs or prose", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    const event = emitRaw(ctx, {
      event: "dispatch.start",
      runID: "/absolute/run",
      orderID: "https://example.com/run",
      errorCode: "has a space",
      data: { orders: 2 },
    })

    expect(event).toBeDefined()
    expect(event?.runID).toBeUndefined()
    expect(event?.orderID).toBeUndefined()
    expect(event?.errorCode).toBeUndefined()
    expect(event?.data).toEqual({ orders: 2 })
  })

  test("ignores raw Error objects, strings, arrays and throwing getters", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    expect(emitRaw(ctx, { event: "setup.ok", data: new Error("raw error") })?.data).toBeUndefined()
    expect(emitRaw(ctx, { event: "setup.ok", data: "a prompt" })?.data).toBeUndefined()
    expect(emitRaw(ctx, { event: "setup.ok", data: ["one", "two"] })?.data).toBeUndefined()

    const hostile = {
      get agents(): number {
        throw new Error("getter must not escape")
      },
    }
    expect(() => emitRaw(ctx, { event: "setup.ok", data: hostile })).not.toThrow()
    expect(emitRaw(ctx, { event: "setup.ok", data: hostile })).toBeUndefined()
  })

  test("never accepts an unknown event name", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    expect(emitRaw(ctx, { event: "prompt.leak", data: { message: "secret" } })).toBeUndefined()
    expect(exportDiagnostics(ctx).events).toEqual([])
    expect(diagnosticsHealth(ctx)).toMatchObject({ buffered: 0, emitted: 0 })
  })

  test("compile-time unions reject unknown events and data keys", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    // @ts-expect-error setup.ok does not accept an "orders" data key.
    emitDiagnostic(ctx, { event: "setup.ok", data: { orders: 1 } })
    // @ts-expect-error no event accepts arbitrary message data.
    emitDiagnostic(ctx, { event: "track.error", data: { message: "secret" } })
    // @ts-expect-error unknown event names are not in the union.
    emitDiagnostic(ctx, { event: "prompt.leak" })
  })
})

describe("session hashing", () => {
  test("uses a SHA-256 prefix and never stores the raw session ID", () => {
    const root = "ses_root_ABC"
    const child = "ses_child_XYZ"
    const expected = createHash("sha256").update(root, "utf8").digest("hex").slice(0, 12)

    expect(hashSessionID(root)).toBe(expected)
    expect(hashSessionID(root)).toHaveLength(12)
    expect(hashSessionID(root)).not.toBe(hashSessionID(child))

    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    const event = emitDiagnostic(ctx, {
      event: "track.report",
      rootSessionID: root,
      childSessionID: child,
      data: { status: "done" },
    })

    expect(event?.rootSessionIDHash).toBe(hashSessionID(root))
    expect(event?.childSessionIDHash).toBe(hashSessionID(child))
    expect(JSON.stringify(event)).not.toContain(root)
    expect(JSON.stringify(event)).not.toContain(child)
  })

  test("drops empty or oversized session inputs", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    expect(
      emitDiagnostic(ctx, { event: "setup.start", rootSessionID: "" })?.rootSessionIDHash,
    ).toBeUndefined()
    expect(
      emitDiagnostic(ctx, { event: "setup.start", rootSessionID: "x".repeat(2048) })
        ?.rootSessionIDHash,
    ).toBeUndefined()
  })
})

describe("malformed numbers", () => {
  test("omits non-finite, negative and oversized durations", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    const values = [Number.NaN, Number.POSITIVE_INFINITY, -1, MAX_DURATION_MS + 1, 12.6, 0]
    for (const value of values) {
      emitDiagnostic(ctx, { event: "setup.start", durationMs: value })
    }

    expect(exportDiagnostics(ctx, { order: "oldest" }).events.map((event) => event.durationMs)).toEqual(
      [undefined, undefined, undefined, undefined, 12.6, 0],
    )
  })

  test("omits malformed counts from data", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })

    const values = [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, MAX_DATA_NUMBER + 1, 3]
    for (const value of values) {
      emitDiagnostic(ctx, {
        event: "verify.ok",
        data: { orders: value, verdict: "verified" },
      })
    }

    const events = exportDiagnostics(ctx, { order: "oldest" }).events
    expect(events.map((event) => (event.data as { orders?: number } | undefined)?.orders)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      3,
    ])
    // The event itself is still valid and counted.
    expect(diagnosticsHealth(ctx)).toMatchObject({ buffered: 6, emitted: 6 })
  })

  test("ignores malformed export bounds instead of leaking or crashing", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    emitDiagnostic(ctx, { event: "setup.start" })
    emitDiagnostic(ctx, { event: "setup.start" })

    expect(exportDiagnostics(ctx, { since: Number.NaN }).total).toBe(2)
    expect(exportDiagnostics(ctx, { since: Number.POSITIVE_INFINITY }).total).toBe(2)
    expect(exportDiagnostics(ctx, { limit: Number.NaN }).events).toHaveLength(2)
    expect(exportDiagnostics(ctx, { limit: Number.POSITIVE_INFINITY }).events).toHaveLength(2)
    expect(exportDiagnostics(ctx, { limit: -1 }).events).toHaveLength(2)
  })
})

describe("export", () => {
  test("filters by run, since and minimum level with explicit ordering", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, level: "debug" })

    const events = withClock(1000, () => ({
      a: emitDiagnostic(ctx, { event: "setup.start", runID: "run_a", level: "info" }),
      b: emitDiagnostic(ctx, {
        event: "dispatch.ok",
        runID: "run_a",
        level: "warn",
        data: { orders: 2, spawned: 2 },
      }),
      c: emitDiagnostic(ctx, {
        event: "track.error",
        runID: "run_b",
        level: "error",
        errorKind: "timeout",
        errorCode: "E_TIMEOUT",
        data: { phase: "resolve" },
      }),
      d: emitDiagnostic(ctx, {
        event: "verify.ok",
        runID: "run_b",
        level: "debug",
        outcome: "ok",
        data: { orders: 1, verdict: "verified" },
      }),
    }))

    const all = exportDiagnostics(ctx)
    expect(all.order).toBe("newest")
    expect(all.events.map((event) => event.event)).toEqual([
      "verify.ok",
      "track.error",
      "dispatch.ok",
      "setup.start",
    ])
    expect(all.total).toBe(4)
    expect(all.truncated).toBe(false)

    const runA = exportDiagnostics(ctx, { runID: "run_a", order: "oldest" })
    expect(runA.order).toBe("oldest")
    expect(runA.events.map((event) => event.event)).toEqual(["setup.start", "dispatch.ok"])
    expect(runA.total).toBe(2)

    const warned = exportDiagnostics(ctx, { minLevel: "warn", order: "newest" })
    expect(warned.events.map((event) => event.level)).toEqual(["error", "warn"])

    const sinceB = exportDiagnostics(ctx, { since: events.b?.ts, order: "newest" })
    expect(sinceB.events.map((event) => event.event)).toEqual([
      "verify.ok",
      "track.error",
      "dispatch.ok",
    ])
    expect(sinceB.total).toBe(3)

    const newestTwo = exportDiagnostics(ctx, { limit: 2, order: "newest" })
    expect(newestTwo.events.map((event) => event.event)).toEqual(["verify.ok", "track.error"])
    expect(newestTwo.total).toBe(4)
    expect(newestTwo.truncated).toBe(true)

    const oldestTwo = exportDiagnostics(ctx, { limit: 2, order: "oldest" })
    expect(oldestTwo.events.map((event) => event.event)).toEqual(["setup.start", "dispatch.ok"])

    const hugeLimit = exportDiagnostics(ctx, { limit: 99_999 })
    expect(hugeLimit.events).toHaveLength(4)
    expect(hugeLimit.truncated).toBe(false)
  })

  test("returns a versioned envelope with only allowlisted fields", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, level: "debug" })

    emitDiagnostic(ctx, {
      event: "track.error",
      runID: "run_schema",
      orderID: "W2",
      rootSessionID: "ses_schema_root",
      childSessionID: "ses_schema_child",
      durationMs: 5,
      outcome: "error",
      errorKind: "storage",
      errorCode: "E_STORAGE",
      data: { phase: "flush" },
    })

    const [event] = exportDiagnostics(ctx, { order: "oldest" }).events
    expect(event).toBeDefined()
    expect(event?.v).toBe(1)
    expect(Number.isFinite(event?.ts)).toBe(true)
    expect(event?.subsystem).toBe("track")
    expect(DIAGNOSTIC_EVENT_NAMES).toContain(event?.event as never)
    expect(DIAGNOSTIC_SUBSYSTEMS).toContain(event?.subsystem as never)

    const allowed = new Set([
      "v",
      "ts",
      "level",
      "event",
      "subsystem",
      "runID",
      "orderID",
      "rootSessionIDHash",
      "childSessionIDHash",
      "durationMs",
      "outcome",
      "errorKind",
      "errorCode",
      "data",
    ])
    for (const key of Object.keys(event ?? {})) {
      expect(allowed.has(key)).toBe(true)
    }
    expect(event?.data).toEqual({ phase: "flush" })
  })

  test("returns copies so a caller cannot mutate the buffer", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    const returned = emitDiagnostic(ctx, { event: "setup.start", runID: "run_original" })
    ;(returned as { runID?: string }).runID = "run_mutated"

    const first = exportDiagnostics(ctx)
    ;(first.events[0] as { runID?: string }).runID = "run_mutated"
    ;(first.events[0] as { event?: string }).event = "summary.sync"

    const second = exportDiagnostics(ctx)
    expect(second.events[0]?.runID).toBe("run_original")
    expect(second.events[0]?.event).toBe("setup.start")
  })
})

describe("sink", () => {
  test("writes one prefixed JSON line and swallows a throwing console", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, console: true })
    const lines: string[] = []
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line))
    })

    try {
      const event = emitDiagnostic(ctx, { event: "setup.start" })
      expect(event).toBeDefined()
      expect(lines).toHaveLength(1)
      expect(lines[0]?.startsWith("[orca-diag] ")).toBe(true)
      const parsed = JSON.parse((lines[0] ?? "").slice("[orca-diag] ".length))
      expect(parsed.v).toBe(1)
      expect(parsed.event).toBe("setup.start")

      log.mockImplementation(() => {
        throw new Error("broken sink")
      })
      expect(() => emitDiagnostic(ctx, { event: "setup.ok", data: { agents: 1 } })).not.toThrow()
      expect(diagnosticsHealth(ctx)).toMatchObject({ buffered: 2, dropped: 0, emitted: 2 })
    } finally {
      log.mockRestore()
    }
  })
})

describe("bounded size", () => {
  test("drops oversized fields and keeps the envelope small", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    const huge = "x".repeat(100_000)

    const event = emitRaw(ctx, {
      event: "setup.ok",
      runID: "a".repeat(10_000),
      orderID: "b".repeat(10_000),
      errorCode: "c".repeat(10_000),
      rootSessionID: huge,
      childSessionID: huge,
      data: {
        agents: "9".repeat(10_000),
        skills: 1,
        tools: 2,
        message: huge,
        prompt: huge,
        path: huge,
      },
    })

    expect(event).toBeDefined()
    expect(event?.runID).toBeUndefined()
    expect(event?.orderID).toBeUndefined()
    expect(event?.errorCode).toBeUndefined()
    expect(event?.rootSessionIDHash).toBeUndefined()
    expect(event?.childSessionIDHash).toBeUndefined()
    expect(event?.data).toEqual({ skills: 1, tools: 2 })

    const serialized = JSON.stringify(event)
    expect(serialized).not.toContain(huge)
    expect(byteLength(serialized)).toBeLessThanOrEqual(MAX_EVENT_BYTES)
  })

  test("keeps every stored envelope under the ceiling", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, maxEvents: 50 })

    for (let index = 0; index < 50; index += 1) {
      emitDiagnostic(ctx, {
        event: "verify.ok",
        runID: `run_${index}`,
        orderID: "W1",
        rootSessionID: `ses_${index}`,
        childSessionID: `child_${index}`,
        durationMs: index,
        outcome: "ok",
        errorKind: "unknown",
        errorCode: "E_X",
        data: { orders: index, verdict: "verified" },
      })
    }

    for (const event of exportDiagnostics(ctx, { limit: 50 }).events) {
      expect(byteLength(JSON.stringify(event))).toBeLessThanOrEqual(MAX_EVENT_BYTES)
    }
  })

  test("never copies extra data keys", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true })
    const data: Record<string, unknown> = { orders: 1, verdict: "verified" }
    for (let index = 0; index < 100; index += 1) {
      data[`extra_${index}`] = "x".repeat(1000)
    }

    const event = emitRaw(ctx, { event: "verify.ok", data })
    expect(event?.data).toEqual({ orders: 1, verdict: "verified" })
  })
})

describe("health", () => {
  test("exposes counters and coarse lifecycle timestamps without event content", () => {
    const ctx = context()
    configureDiagnostics(ctx, { enabled: true, level: "debug" })

    const emitted = withClock(5000, () => ({
      setup: emitDiagnostic(ctx, {
        event: "setup.start",
        runID: "run_health",
        rootSessionID: "ses_health",
      }),
      reconcile: emitDiagnostic(ctx, {
        event: "ledger.reconcile.ok",
        data: { runs: 2, pruned: 0 },
      }),
      error: emitDiagnostic(ctx, {
        event: "track.error",
        data: { phase: "parse" },
      }),
      verify: emitDiagnostic(ctx, {
        event: "verify.ok",
        data: { orders: 1, verdict: "verified" },
      }),
    }))

    const health = diagnosticsHealth(ctx)
    expect(health).toEqual({
      enabled: true,
      level: "debug",
      buffered: 4,
      dropped: 0,
      emitted: 4,
      lastSetupAt: emitted.setup?.ts,
      lastReconcileAt: emitted.reconcile?.ts,
      lastErrorAt: emitted.error?.ts,
    })

    const serialized = JSON.stringify(health)
    expect(serialized).not.toContain("run_health")
    expect(serialized).not.toContain("ses_health")
    expect(serialized).not.toContain("phase")
  })
})
