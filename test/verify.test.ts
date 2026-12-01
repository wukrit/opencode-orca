import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { registerVerify } from "../src/foreman/verify.ts"
import type { ForemanContext } from "../src/foreman/context.ts"
import type {
  Baseline,
  ForemanOptions,
  LedgerStore,
  Order,
  Run,
  VerifyInput,
  VerifyOutput,
} from "../src/foreman/types.ts"

interface DiffEntry {
  file: string
  patch: string
  additions?: number
  deletions?: number
  status?: string
}

interface StatusEntry {
  file: string
  status?: string
}

interface ShellResult {
  output: { exitCode: number; output: string }
}

const VERIFY_DESCRIPTION = [
  "Check a Foreman run against its baseline and acceptance checks.",
  "Captures the working tree, subtracts the run baseline, attributes changed paths to orders",
  "by their declared files, and runs the acceptance commands. Returns verified, unverified,",
  "or failed with reasons. Never call an order done without this.",
].join(" ")

function diffEntry(file: string, patch = `@@ ${file} @@`): DiffEntry {
  return { file, patch, additions: 1, deletions: 0, status: "modified" }
}

function statusEntry(file: string, status = "modified"): StatusEntry {
  return { file, status }
}

function sha1(value: string): string {
  return createHash("sha1").update(value).digest("hex")
}

function shellOk(output = ""): ShellResult {
  return { output: { exitCode: 0, output } }
}

function shellFail(output = ""): ShellResult {
  return { output: { exitCode: 1, output } }
}

function makeOrder(id: string, overrides: Partial<Order> = {}): Order {
  return {
    id,
    goal: `Goal ${id}`,
    files: ["src/a.ts"],
    acceptance: ["bun test"],
    agent: "foreman-general",
    prompt: `Do ${id}`,
    stage: "returned",
    createdAt: 1,
    ...overrides,
  }
}

function makeBaseline(overrides: Partial<Baseline> = {}): Baseline {
  return {
    capturedAt: 1,
    paths: [],
    untracked: [],
    diffHash: "x",
    entries: [],
    ...overrides,
  }
}

function makeRun(orders: Order[], overrides: Partial<Run> = {}): Run {
  return {
    id: "run_test",
    rootSessionID: "root",
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
    baseline: makeBaseline(),
    orders,
    decisions: [],
    notified: {},
    ...overrides,
  }
}

interface FakeOptions {
  status?: readonly StatusEntry[]
  diff?: readonly DiffEntry[]
  /** Return bare arrays instead of `{ data }` envelopes. */
  bare?: boolean
  shell?: (input: any) => ShellResult
}

function makeContext(options: FakeOptions = {}) {
  const tools: any[] = []
  const shellCalls: Array<{ name: string; input: any }> = []
  const shell = options.shell ?? (() => shellOk())
  const wrap = (value: unknown) => (options.bare ? value : { data: value })

  const toolCall = (name: string, input: any) => {
    shellCalls.push({ name, input })
    return Effect.succeed(shell(input))
  }

  const context = {
    tool: {
      transform: async (
        callback: (editor: { add: (value: unknown) => void }) => void,
      ) => {
        callback({
          add: (value) => {
            tools.push(value)
          },
        })
        return { dispose: async () => {} }
      },
      call: toolCall,
    },
    vcs: {
      status: async () => wrap(options.status ?? []),
      diff: async () => wrap(options.diff ?? []),
    },
    session: {
      get: async () => undefined,
    },
  }

  return {
    context: context as unknown as ForemanContext,
    toolCall,
    tools,
    shellCalls,
  }
}

async function captureTool(
  store: LedgerStore,
  options: FakeOptions = {},
  foreman: ForemanOptions = {},
) {
  const captured = makeContext(options)
  await registerVerify(captured.context, store, foreman)
  const tool = captured.tools[0]
  if (!tool) throw new Error("foreman_verify was not registered")
  return { ...captured, tool }
}

function makeStore(initial: Run | undefined) {
  let current = initial
  const calls = {
    get: [] as string[],
    active: [] as string[],
    update: [] as string[],
    setStage: 0,
  }

  const store = {
    get: async (id: string) => {
      calls.get.push(id)
      return current && current.id === id ? current : undefined
    },
    active: async (rootSessionID: string) => {
      calls.active.push(rootSessionID)
      return current
    },
    update: async (id: string, mutate: (run: Run) => void) => {
      calls.update.push(id)
      if (!current || current.id !== id) return undefined
      const next = structuredClone(current)
      mutate(next)
      current = next
      return next
    },
    setStage: async () => {
      calls.setStage += 1
      return current
    },
  } as unknown as LedgerStore

  return {
    store,
    calls,
    get run() {
      return current
    },
  }
}

type Captured = Awaited<ReturnType<typeof captureTool>>

async function runVerify(
  captured: Captured,
  input: VerifyInput = {},
  sessionID = "root",
): Promise<VerifyOutput> {
  const result = await captured.tool.execute(input, {
    agent: "foreman",
    sessionID,
    tool: captured.toolCall,
  })
  return result.output as VerifyOutput
}

describe("registerVerify", () => {
  test("registers a direct tool named foreman_verify", async () => {
    const { store } = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(store)

    expect(tool.tool.name).toBe("foreman_verify")
    expect(tool.tool.options).toEqual({ codemode: false })
    expect(tool.tool.description).toBe(VERIFY_DESCRIPTION)
    expect(tool.tool.input).toEqual({
      type: "object",
      properties: { runID: { type: "string" } },
      additionalProperties: false,
    })
    expect(tool.tool.output.required).toEqual([
      "runID",
      "verdict",
      "orders",
      "unattributed",
      "checks",
    ])
  })
})

describe("foreman_verify evidence", () => {
  test("verifies a declared change when its acceptance check passes", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts", "@@ src/a.ts @@\n+changed")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.orders).toEqual([{ id: "W1", verdict: "verified", reasons: [] }])
    expect(output.unattributed).toEqual([])
    expect(output.checks.map((check) => check.name)).toEqual(["bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/a.ts"])
    expect(harness.run!.orders[0]!.verify?.checks.map((check) => check.name)).toEqual([
      "bun test",
    ])
    expect(harness.calls.setStage).toBe(0)
  })

  test("fails the order and the run when an acceptance check fails", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => shellFail("boom"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("failed")
    expect(output.orders[0]!.verdict).toBe("failed")
    expect(output.orders[0]!.reasons).toContain("check failed: bun test")
    expect(output.checks[0]).toMatchObject({ name: "bun test", passed: false, outputTail: "boom" })
    expect(harness.run!.orders[0]!.stage).toBe("failed")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("failed")
  })

  test("reports a changed path no order declared as unattributed", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts"), statusEntry("src/b.ts")],
      diff: [diffEntry("src/a.ts"), diffEntry("src/b.ts")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.unattributed).toEqual(["src/b.ts"])
    expect(output.orders[0]).toEqual({
      id: "W1",
      verdict: "unverified",
      reasons: ["run has unattributed changes"],
    })
    expect(harness.run!.orders[0]!.stage).toBe("returned")
    expect(harness.run!.orders[0]!.verify?.unattributed).toEqual(["src/b.ts"])
  })

  test("treats a baseline path without a hash as ambiguous, not unchanged", async () => {
    const run = makeRun([makeOrder("W1")], {
      baseline: makeBaseline({ paths: ["src/a.ts"], entries: [] }),
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts", "@@ src/a.ts @@\n+new")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toContain(
      "src/a.ts: file had pre-existing changes at baseline",
    )
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("does not verify a file that was already dirty at baseline and changed again", async () => {
    const oldPatch = "@@ src/a.ts @@\n-old"
    const newPatch = "@@ src/a.ts @@\n+new"
    const run = makeRun([makeOrder("W1")], {
      baseline: makeBaseline({
        paths: ["src/a.ts"],
        entries: [
          {
            path: "src/a.ts",
            hash: sha1(oldPatch),
            additions: 1,
            deletions: 0,
            status: "modified",
          },
        ],
      }),
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      diff: [diffEntry("src/a.ts", newPatch)],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toContain(
      "src/a.ts: file had pre-existing changes at baseline",
    )
    expect(output.orders[0]!.verdict).not.toBe("verified")
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("subtracts a baseline patch that did not change during the run", async () => {
    const patch = "@@ src/a.ts @@\n+same"
    const run = makeRun([makeOrder("W1")], {
      baseline: makeBaseline({
        paths: ["src/a.ts"],
        entries: [
          {
            path: "src/a.ts",
            hash: sha1(patch),
            additions: 1,
            deletions: 0,
            status: "modified",
          },
        ],
      }),
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts", patch)],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.unattributed).toEqual([])
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual([])
    expect(harness.run!.orders[0]!.verify?.unattributed).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("is unverified when an order declares no acceptance checks and none are defaulted", async () => {
    const run = makeRun([makeOrder("W1", { acceptance: [] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {}, { defaultChecks: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]).toEqual({
      id: "W1",
      verdict: "unverified",
      reasons: ["no acceptance checks"],
    })
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
  })

  test("does not evaluate or run checks while an order is still running", async () => {
    const run = makeRun([makeOrder("W1", { stage: "running" })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      shell: () => {
        throw new Error("shell must not run while an order is open")
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["order is still running"] },
    ])
    expect(output.checks).toEqual([])
    expect(output.unattributed).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.calls.update).toEqual([])
    expect(harness.calls.setStage).toBe(0)
  })

  test("verifies a read-only order that changed nothing and passed its check", async () => {
    const run = makeRun([makeOrder("W1", { files: [], acceptance: ["ls"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [],
      diff: [],
      shell: () => shellOk("a.ts"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.unattributed).toEqual([])
    expect(output.checks.map((check) => check.name)).toEqual(["ls"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("keeps only the last 1000 characters of check output", async () => {
    const outputText = `${"x".repeat(1000)}${"y".repeat(1000)}`
    const run = makeRun([makeOrder("W1", { files: [], acceptance: ["bun test"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      shell: () => shellOk(outputText),
    })

    const output = await runVerify(tool)

    const check = output.checks[0]!
    expect(check.outputTail).toHaveLength(1000)
    expect(outputText.endsWith(check.outputTail)).toBe(true)
    expect(check.outputTail).toBe(outputText.slice(-1000))
  })

  test("rejects an explicit run owned by another root session", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_other",
      rootSessionID: "other-root",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool, { runID: "run_other" })).rejects.toThrow(
      "Foreman run belongs to another session.",
    )
    expect(harness.calls.update).toEqual([])
  })

  test("reads bare-array VCS output as well as { data } envelopes", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      bare: true,
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/a.ts"])
  })

  test("verifies multiple orders with disjoint declared changes", async () => {
    const run = makeRun([
      makeOrder("W1", { files: ["src/a.ts"], acceptance: ["bun test a"] }),
      makeOrder("W2", { files: ["src/b.ts"], acceptance: ["bun test b"] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts"), statusEntry("src/b.ts")],
      diff: [diffEntry("src/a.ts"), diffEntry("src/b.ts")],
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.orders.map((order) => order.verdict)).toEqual(["verified", "verified"])
    expect(output.unattributed).toEqual([])
    expect(output.checks.map((check) => check.name)).toEqual(["bun test a", "bun test b"])
    expect(harness.run!.orders.map((order) => order.stage)).toEqual(["verified", "verified"])
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/a.ts"])
    expect(harness.run!.orders[1]!.verify?.attributed).toEqual(["src/b.ts"])
  })
})

describe("foreman_verify guards", () => {
  test("refuses to run for any agent other than foreman", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store)

    await expect(
      tool.tool.execute({}, { agent: "foreman-general", sessionID: "root" }),
    ).rejects.toThrow("foreman_verify is only available to the Foreman agent.")
    expect(harness.calls.get).toEqual([])
    expect(harness.calls.active).toEqual([])
    expect(harness.calls.setStage).toBe(0)
  })

  test("throws when there is no active run", async () => {
    const harness = makeStore(undefined)
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool)).rejects.toThrow(
      "No active Foreman run to verify for this session.",
    )
    expect(harness.calls.active).toEqual(["root"])
    expect(harness.calls.update).toEqual([])
  })

  test("throws when an explicit runID does not exist", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool, { runID: "run_missing" })).rejects.toThrow(
      "Foreman run not found: run_missing",
    )
    expect(harness.calls.get).toEqual(["run_missing"])
    expect(harness.calls.active).toEqual([])
  })
})
