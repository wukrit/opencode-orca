import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import {
  childSessionIDFrom,
  makeBaseline,
  registerDispatch,
  validateDispatch,
} from "../src/foreman/dispatch.ts"
import type { ForemanContext } from "../src/foreman/context.ts"
import type {
  CreateRunInput,
  DispatchInput,
  ForemanOptions,
  LedgerStore,
  Order,
  Run,
  Stage,
} from "../src/foreman/types.ts"

function diffEntry(file: string, patch = `@@ ${file} @@`) {
  return { file, patch, additions: 1, deletions: 0, status: "modified" }
}

function dispatch(orders: DispatchInput["orders"], options: ForemanOptions = {}) {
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

  test("defaults the agent to foreman-general", () => {
    const { orders, errors } = dispatch([
      { goal: "g", prompt: "p", files: ["src/a.ts"] },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.agent).toBe("foreman-general")
  })

  test("honours a configured default agent", () => {
    const { orders } = dispatch([{ goal: "g", prompt: "p", files: ["src/a.ts"] }], {
      defaultAgent: "foreman-builder",
    })

    expect(orders[0]!.agent).toBe("foreman-builder")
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
      { goal: "g", prompt: "p", agent: "foreman-reviewer" },
    ])

    expect(errors).toEqual([])
    expect(orders[0]!.agent).toBe("foreman-reviewer")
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
      { goal: "a", prompt: "pa", files: ["src/foreman"] },
      { goal: "b", prompt: "pb", files: ["src/foreman/dispatch.ts"] },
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
      { goal: "review", prompt: "pr", agent: "foreman-reviewer" },
    ])

    expect(errors).toEqual([])
    expect(orders).toHaveLength(2)
    expect(orders[1]!.files).toEqual([])
  })

  test("allows a read-only order listed first", () => {
    const { orders, errors } = dispatch([
      { goal: "review", prompt: "pr", files: [], agent: "foreman-reviewer" },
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
      { goal: "g", prompt: "p", files: [], agent: "foreman-builder" },
    ])

    expect(orders).toEqual([])
    expect(errors.join("\n")).toContain("An order with no files is read-only")
  })

  test("allows empty-files reviewer and researcher orders", () => {
    const { orders, errors } = dispatch([
      { goal: "review", prompt: "pr", files: [], agent: "foreman-reviewer" },
      { goal: "research", prompt: "pr", files: [], agent: "foreman-researcher" },
    ])

    expect(errors).toEqual([])
    expect(orders.map((order) => order.files)).toEqual([[], []])
  })

  test("allows empty-files orders on a custom reviewer agent", () => {
    const { orders, errors } = dispatch(
      [{ goal: "review", prompt: "pr", files: [], agent: "my-reviewer" }],
      { reviewerAgent: "my-reviewer" },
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
    } as unknown as ForemanContext

    await registerDispatch(ctx, {} as LedgerStore, {})
    if (!tool) throw new Error("foreman_dispatch was not registered")
    return tool
  }

  test("registers a direct tool named foreman_dispatch", async () => {
    let added: any
    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
          callback({ add: (value) => (added = value) })
          return { dispose: async () => {} }
        },
      },
    } as unknown as ForemanContext

    await registerDispatch(ctx, {} as LedgerStore, {})

    expect(added.name).toBe("foreman_dispatch")
    expect(added.options).toEqual({ codemode: false })
    expect(added.input.required).toEqual(["orders"])
    expect(added.output.required).toEqual(["runID", "orders"])
  })

  test("refuses to run for any agent other than foreman", async () => {
    const tool = await captureTool()

    await expect(
      tool.execute({ orders: [{ goal: "g", prompt: "p" }] }, { agent: "foreman-general" }),
    ).rejects.toThrow("foreman_dispatch is only available to the Foreman agent.")
  })

  test("surfaces validation errors as one joined message", async () => {
    const tool = await captureTool()

    await expect(
      tool.execute({ orders: [{ goal: "g", prompt: "  " }] }, { agent: "foreman" }),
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
    } as unknown as ForemanContext

    await registerDispatch(ctx, store, {})
    if (!tool) throw new Error("foreman_dispatch was not registered")

    const executed = (await tool.execute(
      { orders: [{ goal: "g", prompt: "p", files: ["src/a.ts"] }] },
      {
        agent: "foreman",
        sessionID: "ses_root",
        tool: { call: () => Effect.succeed(result) },
      },
    )) as any
    const output = (executed?.output ?? executed) as {
      runID: string
      orders: { id: string; stage: Stage; childSessionID?: string }[]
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
