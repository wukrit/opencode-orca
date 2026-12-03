import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import {
  childSessionIDFrom,
  composeChildPrompt,
  makeBaseline,
  registerDispatch,
  validateDispatch,
} from "../src/orca/dispatch.ts"
import { StorageLedger } from "../src/orca/ledger.ts"
import { trackSessions } from "../src/orca/track.ts"
import type { MissionLookup } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import type {
  CreateRunInput,
  DispatchInput,
  OrcaOptions,
  LedgerStore,
  Order,
  Run,
  Stage,
} from "../src/orca/types.ts"

/** Dispatch is coordinator-only; every execution helper binds this live mission. */
const LIVE_MISSIONS: MissionLookup = {
  findByCoordinator: async (sessionID: string) => ({
    id: "mission_test",
    mainSessionID: "ses_main",
    coordinatorSessionID: sessionID,
    state: "running",
    goal: "test mission",
    updatedAt: 0,
  }),
  listByMain: async () => [],
}

function diffEntry(file: string, patch = `@@ ${file} @@`) {
  return { file, patch, additions: 1, deletions: 0, status: "modified" }
}

function dispatch(orders: DispatchInput["orders"], options: OrcaOptions = {}) {
  return validateDispatch({ orders }, options)
}

describe("makeBaseline", () => {
  test("collects unique changed paths", () => {
    const baseline = makeBaseline(
      [
        { file: "src/a.ts", status: "modified" },
        { file: "src/a.ts", status: "modified" },
        { file: "src/b.ts", status: "deleted" },
      ],
      [],
    )

    expect(baseline.paths).toEqual(["src/a.ts", "src/b.ts"])
    expect(baseline.untracked).toEqual([])
    expect(baseline.entries).toEqual([])
    expect(typeof baseline.capturedAt).toBe("number")
  })

  test("treats added statuses as untracked (best effort)", () => {
    const baseline = makeBaseline(
      [
        { file: "src/new.ts", status: "added" },
        { file: "src/changed.ts", status: "modified" },
        { file: "src/other-new.ts", status: "added" },
      ],
      [],
    )

    expect(baseline.untracked).toEqual(["src/new.ts", "src/other-new.ts"])
  })

  test("hashes the diff with SHA-1", () => {
    const diff = [diffEntry("src/a.ts")]
    const baseline = makeBaseline([], diff)
    const expected = createHash("sha1")
      .update(
        JSON.stringify([
          {
            file: "src/a.ts",
            patch: "@@ src/a.ts @@",
            additions: 1,
            deletions: 0,
            status: "modified",
          },
        ]),
      )
      .digest("hex")

    expect(baseline.diffHash).toBe(expected)
    expect(baseline.diffHash).toMatch(/^[0-9a-f]{40}$/)
  })

  test("is independent of diff entry order", () => {
    const entries = [
      diffEntry("src/b.ts", "@@ b @@"),
      diffEntry("src/a.ts", "@@ a @@"),
      diffEntry("src/c.ts", "@@ c @@"),
    ]

    const forward = makeBaseline([], entries)
    const reversed = makeBaseline([], [...entries].reverse())

    expect(reversed.diffHash).toBe(forward.diffHash)
  })

  test("changes the hash when the diff content changes", () => {
    const before = makeBaseline([], [diffEntry("src/a.ts", "@@ one @@")])
    const after = makeBaseline([], [diffEntry("src/a.ts", "@@ two @@")])

    expect(after.diffHash).not.toBe(before.diffHash)
  })

  test("builds per-file entries sorted by path with patch hashes", () => {
    const baseline = makeBaseline(
      [],
      [
        diffEntry("src/c.ts", "@@ c @@"),
        diffEntry("src/a.ts", "@@ a @@"),
        diffEntry("src/b.ts", "@@ b @@"),
      ],
    )

    expect(baseline.entries.map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ])
    expect(baseline.entries.map((entry) => entry.hash)).toEqual([
      createHash("sha1").update("@@ a @@").digest("hex"),
      createHash("sha1").update("@@ b @@").digest("hex"),
      createHash("sha1").update("@@ c @@").digest("hex"),
    ])
  })

  test("changes an entry hash when its patch changes", () => {
    const before = makeBaseline([], [diffEntry("src/a.ts", "@@ one @@")])
    const after = makeBaseline([], [diffEntry("src/a.ts", "@@ two @@")])

    expect(after.entries[0]!.hash).not.toBe(before.entries[0]!.hash)
  })

  test("preserves additions, deletions, and status per entry", () => {
    const baseline = makeBaseline(
      [],
      [
        {
          file: "src/a.ts",
          patch: "@@ a @@",
          additions: 7,
          deletions: 3,
          status: "modified",
        },
        {
          file: "src/new.ts",
          patch: "@@ new @@",
          additions: 12,
          deletions: 0,
          status: "added",
        },
      ],
    )

    expect(baseline.entries).toEqual([
      {
        path: "src/a.ts",
        hash: createHash("sha1").update("@@ a @@").digest("hex"),
        additions: 7,
        deletions: 3,
        status: "modified",
      },
      {
        path: "src/new.ts",
        hash: createHash("sha1").update("@@ new @@").digest("hex"),
        additions: 12,
        deletions: 0,
        status: "added",
      },
    ])
  })

  test("empty status and diff are safe", () => {
    const baseline = makeBaseline([], [])

    expect(baseline.paths).toEqual([])
    expect(baseline.untracked).toEqual([])
    expect(baseline.entries).toEqual([])
    expect(baseline.diffHash).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe("validateDispatch", () => {
  test("generates W1..Wn ids and queued stages", () => {
    const { orders, errors } = dispatch([
      { goal: "first", prompt: "do first", files: ["src/first.ts"] },
      { goal: "second", prompt: "do second", files: ["src/second.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders.map((order) => order.id)).toEqual(["W1", "W2"])
    expect(orders.map((order) => order.stage)).toEqual(["queued", "queued"])
    expect(orders.every((order) => typeof order.createdAt === "number")).toBe(true)
  })

  test("keeps explicit ids", () => {
    const { orders, errors } = dispatch([
      { id: "W7", goal: "g", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.id).toBe("W7")
  })

  test("keeps reasonable custom ids", () => {
    const { orders, errors } = dispatch([
      { id: "auth-fix", goal: "a", prompt: "pa", files: ["src/a.ts"] },
      { id: "phase_2", goal: "b", prompt: "pb", files: ["src/b.ts"] },
      { id: "fix.1", goal: "c", prompt: "pc", files: ["src/c.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders.map((order) => order.id)).toEqual(["auth-fix", "phase_2", "fix.1"])
  })

  test("rejects control characters, separators, and path-like order ids", () => {
    for (const id of [
      "has space",
      "a:b",
      "needs-input:W1",
      "src/a.ts",
      "src\\a.ts",
      "../escape",
      "..",
      "a..b",
      "line\nbreak",
      "tab\tid",
      "-leading",
      "#hash",
      "日本語",
    ]) {
      const { orders, errors } = dispatch([
        { id, goal: "g", prompt: "p", files: ["src/a.ts"] },
      ])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain("is not a valid order id")
    }
  })

  test("bounds order id length", () => {
    const atLimit = dispatch([
      { id: "a".repeat(64), goal: "g", prompt: "p", files: ["src/a.ts"] },
    ])
    const overLimit = dispatch([
      { id: "a".repeat(65), goal: "g", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(atLimit.errors).toEqual([])
    expect(overLimit.orders).toEqual([])
    expect(overLimit.errors.join("\n")).toContain("is longer than 64 characters")
  })

  test("rejects an empty order list", () => {
    const { orders, errors } = dispatch([])

    expect(orders).toEqual([])
    expect(errors.length).toBeGreaterThan(0)
  })

  test("rejects missing orders array at runtime", () => {
    const { orders, errors } = validateDispatch({} as DispatchInput, {})

    expect(orders).toEqual([])
    expect(errors.length).toBeGreaterThan(0)
  })

  test("rejects duplicate ids", () => {
    const { orders, errors } = dispatch([
      { id: "W1", goal: "a", prompt: "pa", files: ["src/a.ts"] },
      { id: "W1", goal: "b", prompt: "pb", files: ["src/b.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain('Duplicate order id "W1"')
  })

  test("caps orders at 8 by default", () => {
    const eight = Array.from({ length: 8 }, (_, index) => ({
      goal: `goal ${index}`,
      prompt: `prompt ${index}`,
      files: [`src/w${index}.ts`],
    }))
    const nine = [...eight, { goal: "goal 8", prompt: "prompt 8", files: ["src/w8.ts"] }]

    expect(dispatch(eight).errors).toEqual([])
    const { orders, errors } = dispatch(nine)
    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("limit is 8")
  })

  test("honours a custom maxOrders", () => {
    const { orders, errors } = dispatch(
      [
        { goal: "a", prompt: "pa" },
        { goal: "b", prompt: "pb" },
      ],
      { maxOrders: 1 },
    )

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("limit is 1")
  })

  test("rejects empty or whitespace prompts", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "   ", files: ["src/a.ts"] },
      { goal: "b", prompt: "", files: ["src/b.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.filter((error) => error.includes("prompt"))).toHaveLength(2)
  })

  test("rejects empty goals", () => {
    const { orders, errors } = dispatch([
      { goal: "  ", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("goal must be a non-empty string")
  })

  test("defaults the agent to orca-general", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.agent).toBe("orca-general")
  })

  test("honours a configured default agent", () => {
    const { orders } = dispatch([{ goal: "g", prompt: "p", files: ["src/a.ts"] }], {
      defaultAgent: "orca-builder",
    })

    expect(orders[0]!.agent).toBe("orca-builder")
  })

  test("rejects empty or invalid agents", () => {
    const blank = dispatch([{ goal: "g", prompt: "p", agent: "   ", files: ["src/a.ts"] }])
    const invalid = dispatch([
      { goal: "g", prompt: "p", agent: "not an agent", files: ["src/a.ts"] },
    ])

    expect(blank.orders).toEqual([])
    expect(blank.errors.join("\n")).toContain("agent must be a non-empty string")
    expect(invalid.orders).toEqual([])
    expect(invalid.errors.join("\n")).toContain("not a valid agent id")
  })

  test("keeps an explicit roster agent", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", agent: "orca-reviewer" },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.agent).toBe("orca-reviewer")
  })

  test("passes an optional model through", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", model: "anthropic/claude-haiku-4#low", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.model).toBe("anthropic/claude-haiku-4#low")
  })

  test("normalizes files to unique, trimmed paths", () => {
    const { orders, errors } = dispatch([
      {
        goal: "g",
        prompt: "p",
        files: [" src/a.ts ", "./src/a.ts", "src/a.ts", "src\\b.ts"],
      },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.files).toEqual(["src/a.ts", "src/b.ts"])
  })

  test("normalizes . segments, duplicate slashes, and trailing slashes", () => {
    const { orders, errors } = dispatch([
      {
        goal: "g",
        prompt: "p",
        files: ["a/./b", "a//b", "a/b/", "./a/b", "a\\b"],
      },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.files).toEqual(["a/b"])
  })

  test("rejects absolute paths", () => {
    for (const path of ["/etc/passwd", "//server/share/a.ts", "\\\\server\\share\\a.ts"]) {
      const { orders, errors } = dispatch([
        { goal: "g", prompt: "p", files: [path, "src/ok.ts"] },
      ])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain("not a canonical project-relative path")
      expect(errors.join("\n")).toContain("absolute paths are not allowed")
    }
  })

  test("rejects drive-letter paths", () => {
    for (const path of ["C:\\work\\a.ts", "C:/work/a.ts", "c:relative.txt"]) {
      const { orders, errors } = dispatch([{ goal: "g", prompt: "p", files: [path] }])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain("drive-letter paths are not allowed")
    }
  })

  test("rejects home-relative ~ paths", () => {
    for (const path of ["~/a.ts", "~", "~user/a.ts"]) {
      const { orders, errors } = dispatch([{ goal: "g", prompt: "p", files: [path] }])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain("home-relative (~) paths are not allowed")
    }
  })

  test("rejects parent-directory escapes", () => {
    for (const path of ["..", "../a.ts", "a/../b", "a/..", "a\\..\\b"]) {
      const { orders, errors } = dispatch([{ goal: "g", prompt: "p", files: [path] }])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain('".." segments are not allowed')
    }
  })

  test("rejects blank and non-string paths instead of dropping them", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", files: ["", "   ", 42 as unknown as string] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("path is empty")
    expect(errors.join("\n")).toContain("must be a string path")
  })

  test("reports every invalid path", () => {
    const { errors } = dispatch([
      { goal: "g", prompt: "p", files: ["/abs/a.ts", "b/../c.ts"] },
    ])

    expect(errors.filter((error) => error.includes("not a canonical"))).toHaveLength(2)
  })

  test("normalizes acceptance to non-empty strings", () => {
    const { orders, errors } = dispatch([
      {
        goal: "g",
        prompt: "p",
        acceptance: ["bun test", "  ", "", "bunx tsc --noEmit", "bun test"],
        files: ["src/a.ts"],
      },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.acceptance).toEqual(["bun test", "bunx tsc --noEmit"])
  })

  test("rejects the same file in two writing orders", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/a.ts"] },
      { goal: "b", prompt: "pb", files: ["src/a.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("overlapping files")
    expect(errors.join("\n")).toContain("src/a.ts")
  })

  test("rejects a path prefix overlap between writers", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/orca"] },
      { goal: "b", prompt: "pb", files: ["src/orca/dispatch.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("overlapping files")
  })

  test("allows siblings that share a name prefix but not a path segment", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/a.ts"] },
      { goal: "b", prompt: "pb", files: ["src/ab.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders).toHaveLength(2)
  })

  test("allows a read-only order to overlap a writer", () => {
    const { orders, errors } = dispatch([
      { goal: "write", prompt: "pw", files: ["src/a.ts"] },
      { goal: "review", prompt: "pr", agent: "orca-reviewer" },
    ])

    expect(errors).toEqual([])
    expect(orders).toHaveLength(2)
    expect(orders[1]!.files).toEqual([])
  })

  test("allows a read-only order listed first", () => {
    const { orders, errors } = dispatch([
      { goal: "review", prompt: "pr", files: [], agent: "orca-reviewer" },
      { goal: "write", prompt: "pw", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders).toHaveLength(2)
  })

  test("rejects an empty-files order on the default writing agent", () => {
    const { orders, errors } = dispatch([{ goal: "g", prompt: "p" }])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain(
      "An order with no files is read-only; use a read-only agent or declare its files.",
    )
  })

  test("rejects an empty-files order on a non-read-only agent", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", files: [], agent: "orca-builder" },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("An order with no files is read-only")
  })

  test("allows empty-files reviewer and researcher orders", () => {
    const { orders, errors } = dispatch([
      { goal: "review", prompt: "pr", files: [], agent: "orca-reviewer" },
      { goal: "research", prompt: "pr", files: [], agent: "orca-researcher" },
    ])

    expect(errors).toEqual([])
    expect(orders.map((order) => order.files)).toEqual([[], []])
  })

  test("rejects empty-files orders on a configured reviewer the plugin did not register", () => {
    const { orders, errors } = dispatch(
      [{ goal: "review", prompt: "pr", files: [], agent: "my-reviewer" }],
      { reviewerAgent: "my-reviewer" },
    )

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("An order with no files is read-only")
  })

  test("allows empty-files orders on a reviewer alias registration actually created", () => {
    const { orders, errors } = validateDispatch(
      { orders: [{ goal: "review", prompt: "pr", files: [], agent: "my-reviewer" }] },
      { reviewerAgent: "my-reviewer" },
      new Set(["orca-reviewer", "orca-researcher", "my-reviewer"]),
    )

    expect(errors).toEqual([])
    expect(orders[0]!.agent).toBe("my-reviewer")
  })

  test("rejects every order when one is invalid", () => {
    const { orders, errors } = dispatch([
      { goal: "ok", prompt: "p", files: ["src/a.ts"] },
      { goal: "", prompt: "p", files: ["src/b.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.length).toBeGreaterThan(0)
  })
})

describe("childSessionIDFrom", () => {
  test("reads the child id from result metadata", () => {
    expect(childSessionIDFrom({ metadata: { sessionID: "ses_child" } })).toBe("ses_child")
  })

  test("reads the child id from an object output", () => {
    expect(childSessionIDFrom({ output: { sessionID: "ses_child" } })).toBe("ses_child")
  })

  test("returns undefined when no session id is present", () => {
    expect(childSessionIDFrom({ metadata: {}, output: "done" })).toBeUndefined()
    expect(childSessionIDFrom({ metadata: { sessionID: "" } })).toBeUndefined()
    expect(childSessionIDFrom(null)).toBeUndefined()
    expect(childSessionIDFrom(undefined)).toBeUndefined()
  })
})

describe("composeChildPrompt", () => {
  test("sends goal, files, acceptance and the original prompt for a write order", () => {
    const order: Order = {
      id: "W1",
      goal: "Implement the parser",
      files: ["src/parser.ts", "test/parser.test.ts"],
      acceptance: ["bun test parser", "bun run typecheck"],
      agent: "orca-general",
      prompt: "Do the work carefully.",
      stage: "queued",
      createdAt: 1,
    }

    expect(composeChildPrompt(order)).toBe(
      [
        "Goal: Implement the parser",
        "Write only these files:",
        "- src/parser.ts",
        "- test/parser.test.ts",
        "Acceptance:",
        "- bun test parser",
        "- bun run typecheck",
        "",
        "Do the work carefully.",
      ].join("\n"),
    )
  })

  test("marks a read-only order and omits an empty acceptance section", () => {
    const order: Order = {
      id: "W2",
      goal: "Review the change",
      files: [],
      acceptance: [],
      agent: "orca-reviewer",
      prompt: "Review only.",
      stage: "queued",
      createdAt: 1,
    }

    expect(composeChildPrompt(order)).toBe(
      ["Goal: Review the change", "Read-only: do not write files.", "", "Review only."].join(
        "\n",
      ),
    )
  })
})

describe("registerDispatch guards", () => {
  async function captureTool() {
    let tool: { execute: (input: unknown, context: any) => Promise<unknown> } | undefined
    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
          callback({
            add: (value) => {
              tool = value as typeof tool
            },
          })
          return { dispose: async () => {} }
        },
      },
    } as unknown as OrcaContext

    await registerDispatch(ctx, {} as LedgerStore, {}, [], LIVE_MISSIONS)
    if (!tool) throw new Error("orca_dispatch was not registered")
    return tool
  }

  test("registers a direct tool named orca_dispatch", async () => {
    let added: any
    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
          callback({ add: (value) => (added = value) })
          return { dispose: async () => {} }
        },
      },
    } as unknown as OrcaContext

    await registerDispatch(ctx, {} as LedgerStore, {}, [], LIVE_MISSIONS)

    expect(added.name).toBe("orca_dispatch")
    expect(added.options).toEqual({ codemode: false })
    expect(added.input.required).toEqual(["orders"])
    expect(added.output.required).toEqual(["runID", "orders"])
    expect(added.output.properties.orders.items.required).toEqual(["id", "agent", "stage"])
  })

  test("refuses to run for a roster worker", async () => {
    const tool = await captureTool()

    await expect(
      tool.execute({ orders: [{ goal: "g", prompt: "p" }] }, { agent: "orca-general" }),
    ).rejects.toThrow("orca_dispatch is only available to the Orca coordinator agent")
  })

  test("surfaces validation errors as one joined message", async () => {
    const tool = await captureTool()

    await expect(
      tool.execute({ orders: [{ goal: "g", prompt: "  " }] }, { agent: "orca-coordinator" }),
    ).rejects.toThrow("prompt must be a non-empty string")
  })
})

describe("registerDispatch execution", () => {
  async function dispatchRun(result: unknown) {
    let tool: any
    const stages: { orderID: string; stage: Stage; patch?: Partial<Order> }[] = []
    const run: Run = {
      id: "run_test",
      rootSessionID: "ses_root",
      createdAt: 0,
      updatedAt: 0,
      revision: 0,
      orders: [],
      decisions: [],
      notified: {},
    }

    const store = {
      create: async (input: CreateRunInput) => {
        run.orders = input.orders.map((order) => ({ ...order, stage: "queued" as const }))
        return run
      },
      get: async () => run,
      setStage: async (_id: string, orderID: string, stage: Stage, patch?: Partial<Order>) => {
        stages.push({ orderID, stage, ...(patch ? { patch } : {}) })
        const order = run.orders.find((candidate) => candidate.id === orderID)
        if (order) Object.assign(order, patch, { stage })
        return run
      },
    } as unknown as LedgerStore

    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
          callback({
            add: (value) => {
              tool = value
            },
          })
          return { dispose: async () => {} }
        },
      },
      session: { get: async () => ({ id: "ses_root" }) },
      vcs: { status: async () => [], diff: async () => [] },
    } as unknown as OrcaContext

    await registerDispatch(ctx, store, {}, [], LIVE_MISSIONS)
    if (!tool) throw new Error("orca_dispatch was not registered")

    const executed = (await tool.execute(
      { orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }] },
      {
        agent: "orca-coordinator",
        sessionID: "ses_root",
        tool: { call: () => Effect.succeed(result) },
      },
    )) as any
    const output = (executed?.output ?? executed) as {
      runID: string
      orders: { id: string; agent: string; stage: Stage; childSessionID?: string }[]
    }
    return { output, stages }
  }

  test("binds the child session id and moves the order to running", async () => {
    const { output, stages } = await dispatchRun({ metadata: { sessionID: "ses_child" } })

    expect(stages).toEqual([
      { orderID: "W1", stage: "running", patch: { childSessionID: "ses_child" } },
    ])
    expect(output.orders[0]).toMatchObject({ stage: "running", childSessionID: "ses_child" })
  })

  test("fails the order when the subagent returns no session id", async () => {
    const { output, stages } = await dispatchRun({ metadata: {} })

    expect(stages).toEqual([
      {
        orderID: "W1",
        stage: "failed",
        patch: { note: "subagent returned no session id" },
      },
    ])
    expect(output.orders[0]!.stage).toBe("failed")
  })
})

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  check: () => boolean,
  label = "condition",
  attempts = 200,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeFeed() {
  const queue: any[] = []
  let resolveNext: ((result: IteratorResult<any>) => void) | undefined
  let done = false

  const iterator: AsyncIterator<any> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (done) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    return() {
      done = true
      const resolve = resolveNext
      resolveNext = undefined
      resolve?.({ value: undefined, done: true })
      return Promise.resolve({ value: undefined, done: true })
    },
  }

  return {
    iterable: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<any>,
    push(event: any) {
      if (done) return
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    end() {
      void iterator.return?.()
    },
  }
}

function trackerContext(feed: ReturnType<typeof makeFeed>): OrcaContext {
  return {
    event: {
      subscribe: (options: any) => {
        options?.signal?.addEventListener("abort", () => feed.end())
        return feed.iterable
      },
    },
  } as unknown as OrcaContext
}

interface HarnessOptions {
  orders: DispatchInput["orders"]
  subagent?: (args: { agent: string; prompt: string }) => unknown
  createError?: Error
  sessionGet?: () => Promise<unknown>
  status?: () => Promise<unknown>
  diff?: () => Promise<unknown>
  store?: LedgerStore
  missions?: MissionLookup
}

async function makeHarness(options: HarnessOptions) {
  let tool: any
  const stages: { orderID: string; stage: Stage; patch?: Partial<Order> }[] = []
  const spawns: { agent: string; prompt: string }[] = []
  const calls = { session: 0, status: 0, diff: 0, create: 0, find: 0 }
  const run: Run = {
    id: "run_test",
    rootSessionID: "ses_root",
    createdAt: 0,
    updatedAt: 0,
    revision: 0,
    orders: [],
    decisions: [],
    notified: {},
  }

  const fakeStore = {
    create: async (input: CreateRunInput) => {
      calls.create += 1
      if (options.createError) throw options.createError
      run.orders = input.orders.map((order) => ({ ...order, stage: "queued" as const }))
      run.baseline = input.baseline
      return run
    },
    get: async () => run,
    setStage: async (_id: string, orderID: string, stage: Stage, patch?: Partial<Order>) => {
      stages.push({ orderID, stage, ...(patch ? { patch } : {}) })
      const order = run.orders.find((candidate) => candidate.id === orderID)
      if (order) Object.assign(order, patch, { stage })
      return run
    },
    findByChild: async (childSessionID: string) => {
      calls.find += 1
      const order = run.orders.find(
        (candidate) => candidate.childSessionID === childSessionID,
      )
      return order ? { run, order } : undefined
    },
    listOpen: async () => [],
  } as unknown as LedgerStore
  const store = options.store ?? fakeStore

  const ctx = {
    tool: {
      transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
        callback({ add: (value) => (tool = value) })
        return { dispose: async () => {} }
      },
    },
    session: {
      get: async () => {
        calls.session += 1
        return options.sessionGet ? options.sessionGet() : { id: "ses_root" }
      },
    },
    vcs: {
      status: async () => {
        calls.status += 1
        return options.status ? options.status() : []
      },
      diff: async () => {
        calls.diff += 1
        return options.diff ? options.diff() : []
      },
    },
  } as unknown as OrcaContext

  await registerDispatch(ctx, store, {}, [], options.missions ?? LIVE_MISSIONS)
  if (!tool) throw new Error("orca_dispatch was not registered")

  const handler =
    options.subagent ?? (() => ({ metadata: { sessionID: "ses_child" } }))

  const execute = async () => {
    const executed = (await tool.execute(
      { orders: options.orders },
      {
        agent: "orca-coordinator",
        sessionID: "ses_root",
        tool: {
          call: (_name: string, args: any) => {
            spawns.push(args)
            return Effect.tryPromise({
              try: () => Promise.resolve(handler(args)),
              catch: (error) =>
                error instanceof Error ? error : new Error(String(error)),
            })
          },
        },
      },
    )) as any
    return (executed?.output ?? executed) as {
      runID: string
      orders: { id: string; agent: string; stage: Stage; childSessionID?: string }[]
    }
  }

  return { execute, run, stages, spawns, calls, store }
}

describe("registerDispatch failure modes", () => {
  test("keeps spawning after one child fails", async () => {
    const harness = await makeHarness({
      orders: [
        { id: "ok", goal: "ok", prompt: "ok", files: ["src/a.ts"] },
        { id: "bad", goal: "bad", prompt: "bad", files: ["src/b.ts"] },
      ],
      subagent: (args) => {
        if (args.prompt.endsWith("bad")) throw new Error("child exploded")
        return { metadata: { sessionID: "ses_ok" } }
      },
    })

    const output = await harness.execute()

    expect(harness.spawns).toHaveLength(2)
    expect(output.orders).toEqual([
      { id: "ok", agent: "orca-general", stage: "running", childSessionID: "ses_ok" },
      { id: "bad", agent: "orca-general", stage: "failed" },
    ])
    expect(harness.run.orders.find((order) => order.id === "bad")?.note).toContain(
      "child exploded",
    )
    expect(harness.stages).toHaveLength(2)
    expect(harness.stages).toContainEqual({
      orderID: "ok",
      stage: "running",
      patch: { childSessionID: "ses_ok" },
    })
    expect(harness.stages).toContainEqual({
      orderID: "bad",
      stage: "failed",
      patch: { note: "Error: child exploded" },
    })
  })

  test("fails the order when the subagent rejects", async () => {
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      subagent: () => Promise.reject(new Error("no capacity")),
    })

    const output = await harness.execute()

    expect(output.orders).toEqual([
      { id: "W1", agent: "orca-general", stage: "failed" },
    ])
    expect(harness.stages).toEqual([
      { orderID: "W1", stage: "failed", patch: { note: "Error: no capacity" } },
    ])
  })

  test("dispatch failures reach the ledger as completed orders", async () => {
    const values = new Map<string, unknown>()
    const ledger = new StorageLedger({
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => {
        values.set(key, value)
      },
      remove: async (key: string) => {
        values.delete(key)
      },
    })
    const harness = await makeHarness({
      store: ledger,
      orders: [
        { id: "note", goal: "note", prompt: "note", files: ["src/a.ts"] },
        { id: "silent", goal: "silent", prompt: "silent", files: ["src/b.ts"] },
      ],
      subagent: (args) => {
        if (args.prompt.endsWith("note")) throw new Error("child exploded")
        return { metadata: {} }
      },
    })

    const output = await harness.execute()
    const run = await ledger.get(output.runID)
    const noted = run?.orders.find((order) => order.id === "note")
    const silent = run?.orders.find((order) => order.id === "silent")

    // Dispatch relies on the ledger default, so both failure paths still get a
    // completion watermark even though neither passes `returnedAt`.
    expect(noted?.stage).toBe("failed")
    expect(noted?.note).toContain("child exploded")
    expect(typeof noted?.returnedAt).toBe("number")
    expect(silent?.stage).toBe("failed")
    expect(silent?.note).toBe("subagent returned no session id")
    expect(typeof silent?.returnedAt).toBe("number")
  })

  test("an accepted dispatch notes mission progress best-effort", async () => {
    const notes: string[] = []
    const missions: MissionLookup = {
      ...LIVE_MISSIONS,
      noteProgress: async (sessionID) => {
        notes.push(sessionID)
      },
    }
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      missions,
    })

    await harness.execute()

    expect(notes).toEqual(["ses_root"])
  })

  test("a failing progress note never fails an accepted dispatch", async () => {
    const missions: MissionLookup = {
      ...LIVE_MISSIONS,
      noteProgress: async () => {
        throw new Error("mission store down")
      },
    }
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      missions,
    })

    const output = await harness.execute()

    expect(output.runID).toBe("run_test")
    expect(harness.calls.create).toBe(1)
  })

  test("a mission finalized during baseline capture creates no run", async () => {
    let resolves = 0
    const missions: MissionLookup = {
      findByCoordinator: async (sessionID) => {
        resolves += 1
        return {
          id: "mission_test",
          mainSessionID: "ses_main",
          coordinatorSessionID: sessionID,
          state: resolves === 1 ? "running" : "done",
          goal: "test mission",
          updatedAt: 0,
        }
      },
      listByMain: async () => [],
    }
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      missions,
    })

    await expect(harness.execute()).rejects.toThrow(
      "the mission bound to this coordinator session is finished",
    )
    expect(harness.calls.create).toBe(0)
    expect(harness.spawns).toEqual([])
  })

  test("rejects when baseline capture fails before creating a run", async () => {
    for (const failure of ["status", "diff"] as const) {
      const harness = await makeHarness({
        orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
        [failure]: async () => {
          throw new Error("vcs down")
        },
      })

      await expect(harness.execute()).rejects.toThrow("vcs down")
      expect(harness.calls.create).toBe(0)
      expect(harness.spawns).toHaveLength(0)
    }
  })

  test("rejects and spawns nothing when the run cannot be created", async () => {
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      createError: new Error("ledger unavailable"),
    })

    await expect(harness.execute()).rejects.toThrow("ledger unavailable")
    expect(harness.calls.create).toBe(1)
    expect(harness.spawns).toHaveLength(0)
  })

  test("allows a coordinator session that carries a parentID", async () => {
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      sessionGet: async () => ({ id: "ses_child", parentID: "ses_main" }),
    })

    const output = await harness.execute()
    expect(output.orders[0]).toMatchObject({ stage: "running" })
    expect(harness.calls.create).toBe(1)
    expect(harness.spawns).toHaveLength(1)
  })

  test("flushes a report buffered before the child was bound", async () => {
    const harness = await makeHarness({
      orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }],
      subagent: () => ({ metadata: { sessionID: "ses_late" } }),
    })

    const feed = makeFeed()
    const stop = await trackSessions(trackerContext(feed), harness.store)

    try {
      feed.push({
        type: "session.synthetic",
        data: {
          metadata: { source: "subagent", childID: "ses_late" },
          text: "Finished before binding",
        },
      })
      await waitFor(() => harness.calls.find > 0, "unmatched child lookup")
      await sleep(1)

      const output = await harness.execute()

      expect(harness.run.orders[0]!.stage).toBe("returned")
      expect(harness.run.orders[0]!.note).toBe("Finished before binding")
      expect(output.orders).toEqual([
        { id: "W1", agent: "orca-general", stage: "returned", childSessionID: "ses_late" },
      ])
    } finally {
      stop()
    }
  })
})

describe("registerDispatch baseline validation", () => {
  const order = { goal: "g", prompt: "p", files: ["src/a.ts"] }

  async function expectRejected(
    status: unknown,
    diff: unknown,
    message: string,
  ): Promise<void> {
    const harness = await makeHarness({
      orders: [order],
      status: async () => status,
      diff: async () => diff,
    })

    await expect(harness.execute()).rejects.toThrow(message)
    expect(harness.calls.create).toBe(0)
    expect(harness.spawns).toHaveLength(0)
  }

  test("accepts a real empty status and diff as a valid baseline", async () => {
    for (const wrapper of [
      (entries: unknown[]) => entries,
      (entries: unknown[]) => ({ data: entries }),
    ]) {
      const harness = await makeHarness({
        orders: [order],
        status: async () => wrapper([]),
        diff: async () => wrapper([]),
      })

      const output = await harness.execute()

      expect(output.orders).toEqual([
        { id: "W1", agent: "orca-general", stage: "running", childSessionID: "ses_child" },
      ])
      expect(harness.calls.create).toBe(1)
      expect(harness.spawns).toHaveLength(1)
    }
  })

  test("rejects malformed status envelopes before creating or spawning", async () => {
    for (const status of [null, undefined, {}, { data: null }, { data: {} }, "[]", 42]) {
      await expectRejected(
        status,
        { data: [] },
        "VCS status response is malformed",
      )
    }
  })

  test("rejects malformed diff envelopes before creating or spawning", async () => {
    for (const diff of [null, undefined, {}, { data: null }, { data: {} }, "[]", 42]) {
      await expectRejected(
        { data: [] },
        diff,
        "VCS diff response is malformed",
      )
    }
  })

  test("rejects malformed status entries instead of treating them as a clean tree", async () => {
    for (const status of [
      [null],
      [[]],
      [{}],
      [{ file: "" }],
      [{ file: "   ", status: "modified" }],
      [{ file: 42, status: "modified" }],
      [{ file: "src/a.ts" }],
      [{ file: "src/a.ts", status: 1 }],
      [{ file: "src/a.ts", status: "" }],
    ]) {
      await expectRejected(
        { data: status },
        { data: [] },
        "VCS status response is malformed",
      )
    }
  })

  test("rejects malformed diff entries instead of folding them into the baseline", async () => {
    const valid = {
      file: "src/a.ts",
      patch: "@@ a @@",
      additions: 1,
      deletions: 0,
      status: "modified",
    }
    for (const diff of [
      [null],
      [[]],
      [{}],
      [{ ...valid, file: "" }],
      [{ ...valid, file: 42 }],
      [{ ...valid, patch: undefined }],
      [{ ...valid, patch: 1 }],
      [{ ...valid, additions: "1" }],
      [{ ...valid, additions: -1 }],
      [{ ...valid, additions: 1.5 }],
      [{ ...valid, deletions: undefined }],
      [{ ...valid, deletions: null }],
      [{ ...valid, status: undefined }],
      [{ ...valid, status: 1 }],
    ]) {
      await expectRejected(
        { data: [] },
        { data: diff },
        "VCS diff response is malformed",
      )
    }
  })

  test("a malformed entry in an otherwise valid response rejects the whole baseline", async () => {
    await expectRejected(
      { data: [{ file: "src/a.ts", status: "modified" }, { file: "" }] },
      { data: [] },
      "VCS status response is malformed",
    )
  })
})

describe("validateDispatch file scopes", () => {
  test("accepts directory prefixes and simple globs as scopes", () => {
    const { orders, errors } = dispatch([
      { goal: "dir", prompt: "p", files: ["src"] },
      { goal: "glob", prompt: "p", files: ["test/**"] },
      { goal: "typed", prompt: "p", files: ["docs/*.md"] },
      { goal: "root", prompt: "p", files: ["scripts/**/*.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders.map((order) => order.files)).toEqual([
      ["src"],
      ["test/**"],
      ["docs/*.md"],
      ["scripts/**/*.ts"],
    ])
  })

  test("rejects a glob that overlaps another writer's directory", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/**"] },
      { goal: "b", prompt: "pb", files: ["src/gui/panel.tsx"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("overlapping files")
    expect(errors.join("\n")).toContain("src/**")
  })

  test("rejects a typed glob that overlaps a matching file", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/*.ts"] },
      { goal: "b", prompt: "pb", files: ["src/a.ts"] },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("overlapping files")
  })

  test("allows globs whose literal prefixes diverge", () => {
    const { orders, errors } = dispatch([
      { goal: "a", prompt: "pa", files: ["src/**"] },
      { goal: "b", prompt: "pb", files: ["test/**"] },
    ])

    expect(errors).toEqual([])
    expect(orders).toHaveLength(2)
  })

  test("rejects unsupported glob syntax at dispatch instead of accepting a silent non-match", () => {
    for (const scope of [
      "src/{a,b}.ts",
      "src/a?.ts",
      "src/[ab].ts",
      "!src/a.ts",
      "src/a**b.ts",
      "*",
      "**",
      "**/*.ts",
    ]) {
      const { orders, errors } = dispatch([{ goal: "g", prompt: "p", files: [scope] }])

      expect(orders).toEqual([])
      expect(errors.join("\n")).toContain("is not a supported file scope")
      expect(errors.join("\n")).toMatch(
        /unsupported glob syntax|whole path segment|must start with a literal segment/,
      )
    }
  })

  test("case-only and normalization-only names overlap at dispatch", () => {
    const upper = dispatch([
      { goal: "a", prompt: "pa", files: ["src/A.ts"] },
      { goal: "b", prompt: "pb", files: ["src/a.ts"] },
    ])
    expect(upper.orders).toEqual([])
    expect(upper.errors.join("\n")).toContain("overlapping files")

    const normalized = dispatch([
      { goal: "a", prompt: "pa", files: ["src/Café.ts"] },
      { goal: "b", prompt: "pb", files: ["src/Cafe\u0301.ts"] },
    ])
    expect(normalized.orders).toEqual([])
    expect(normalized.errors.join("\n")).toContain("overlapping files")
  })

  test("marks only an empty-scope order on a read-only agent as report-only", () => {
    const { orders, errors } = dispatch([
      { goal: "review", prompt: "p", files: [], agent: "orca-reviewer" },
      { goal: "write", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.reportOnly).toBe(true)
    expect(orders[1]!.reportOnly).toBeUndefined()
  })
})
