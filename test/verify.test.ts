import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { registerAgents } from "../src/orca/agents.ts"
import { reviewRunEvidence } from "../src/orca/report-only.ts"
import {
  displayTreeFingerprint,
  registerVerify,
  treeFingerprint,
} from "../src/orca/verify.ts"
import type { MissionLookup } from "../src/orca/authority.ts"
import type { OrcaContext } from "../src/orca/context.ts"
import type {
  Baseline,
  OrcaOptions,
  LedgerStore,
  Order,
  Run,
  VerifyInput,
  VerifyOutput,
} from "../src/orca/types.ts"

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
  "Check a Orca run against its baseline and acceptance checks; returns verified, reviewed,",
  "unverified, or failed with reasons. A write order needs passing acceptance checks; a",
  "report-only order (no files on a trusted read-only agent) is `reviewed` when it returned a",
  "well-formed done report, needs no checks, and keeps its returned stage. A run of only",
  "reviewed reports is `reviewed`, never `verified`. Never call an order done without it.",
  "Pass the runID from orca_dispatch; omit it only when exactly one run is active.",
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
    agent: "orca-general",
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
  status?: readonly StatusEntry[] | ((call: number) => unknown)
  diff?: readonly DiffEntry[] | ((call: number) => unknown)
  /** Return bare arrays instead of `{ data }` envelopes. */
  bare?: boolean
  shell?: (input: any) => ShellResult | Promise<ShellResult>
  vcs?: {
    /** Defaults to "git"; null simulates a directory with no VCS provider. */
    provider?: string | null
    getThrows?: boolean
    statusThrows?: boolean
    diffThrows?: boolean
  }
  /**
   * Runs just before the VCS provider probe resolves. A deterministic place to
   * interleave a ledger write after the initial run read and before a
   * fail-closed verdict write.
   */
  beforeVcsGet?: () => void | Promise<void>
  /** Worktree inventory returned for the project (bare array or `{ data }` envelope). */
  worktrees?: readonly { directory: string; strategy?: string }[] | "throws" | "malformed"
  /**
   * Session directory, canonical checkout, and working-copy root for path-prefix tests.
   * `projectDirectory` defaults to `canonical`; `null` omits it.
   */
  location?: {
    directory: string
    canonical: string
    projectDirectory?: string | null
    projectID?: string | null
  }
  /** Present when the caller's main session is actually a child session. */
  sessionParentID?: string
}

function makeContext(options: FakeOptions = {}) {
  const tools: any[] = []
  const shellCalls: Array<{ name: string; input: any }> = []
  const shell = options.shell ?? (() => shellOk())
  const wrap = (value: unknown) => (options.bare ? value : { data: value })
  const provider = options.vcs?.provider === undefined ? "git" : options.vcs.provider
  const valueAt = async (
    source: readonly unknown[] | ((call: number) => unknown | Promise<unknown>) | undefined,
    call: number,
  ) => (typeof source === "function" ? await source(call) : source ?? [])
  let statusCalls = 0
  let diffCalls = 0

  const toolCall = (name: string, input: any) => {
    shellCalls.push({ name, input })
    // Async so a shell can mutate the ledger mid-check (for example, a resumed child).
    return Effect.tryPromise(async () => shell(input))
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
      get: async () => {
        if (options.vcs?.getThrows) throw new Error("vcs get failed")
        if (options.beforeVcsGet) await options.beforeVcsGet()
        return provider ? { provider, branch: {} } : { branch: {} }
      },
      status: async () => {
        statusCalls += 1
        if (options.vcs?.statusThrows) throw new Error("vcs status failed")
        return wrap(await valueAt(options.status, statusCalls))
      },
      diff: async () => {
        diffCalls += 1
        if (options.vcs?.diffThrows) throw new Error("vcs diff failed")
        return wrap(await valueAt(options.diff, diffCalls))
      },
    },
    worktree: {
      list: async () => {
        if (options.worktrees === "throws") throw new Error("worktree list failed")
        if (options.worktrees === "malformed") return [{ directory: 42 }]
        return wrap(options.worktrees ?? [])
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(options.sessionParentID !== undefined
          ? { parentID: options.sessionParentID }
          : {}),
      }),
    },
    // Enough of the agent editor for registerAgents to publish (and, after a
    // dispose, withdraw) read-only trust in the trust-revoked test.
    agent: (() => {
      const agents = new Map<string, any>()
      const editor = {
        add: (id: string, value: any) => agents.set(id, { ...value }),
        update: (id: string, value: any) => {
          const current = agents.get(id) ?? { permissions: [] }
          if (typeof value === "function") value(current)
          else Object.assign(current, value)
          agents.set(id, current)
        },
        get: (id: string) => agents.get(id),
      }
      return {
        transform: async (callback: (value: typeof editor) => void) => {
          callback(editor)
          return { dispose: async () => {} }
        },
      }
    })(),
    location: (() => {
      const source = options.location ?? { directory: "/repo", canonical: "/repo" }
      const project: { id?: string; directory?: string; canonical: string } = {
        canonical: source.canonical,
      }
      if (source.projectID !== null) project.id = source.projectID ?? "project"
      if (source.projectDirectory !== null) {
        project.directory = source.projectDirectory ?? source.canonical
      }
      return { directory: source.directory, project }
    })(),
  }

  return {
    context: context as unknown as OrcaContext,
    toolCall,
    tools,
    shellCalls,
  }
}

/** Verify is coordinator-only; every capture binds this live mission. */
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

async function captureTool(
  store: LedgerStore,
  options: FakeOptions = {},
  orca: OrcaOptions = {},
  missions: MissionLookup = LIVE_MISSIONS,
) {
  const captured = makeContext(options)
  await registerVerify(captured.context, store, orca, [], missions)
  const tool = captured.tools[0]
  if (!tool) throw new Error("orca_verify was not registered")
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
    /** Simulate a run disappearing between a snapshot read and the write. */
    drop: () => {
      current = undefined
    },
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
  agent = "orca-coordinator",
): Promise<VerifyOutput> {
  const result = await captured.tool.execute(input, {
    agent,
    sessionID,
    tool: { call: captured.toolCall },
  })
  return result.output as VerifyOutput
}

describe("registerVerify", () => {
  test("registers a direct tool named orca_verify", async () => {
    const { store } = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(store)

    expect(tool.tool.name).toBe("orca_verify")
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
    expect(tool.tool.output.properties.verdict.enum).toEqual([
      "verified",
      "reviewed",
      "unverified",
      "failed",
    ])
  })
})

describe("orca_verify evidence", () => {
  test("verifies a declared change when its acceptance check passes", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const status = [statusEntry("src/a.ts")]
    const diff = [diffEntry("src/a.ts", "@@ src/a.ts @@\n+changed")]
    const tool = await captureTool(harness.store, { status, diff })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.orders).toEqual([{ id: "W1", verdict: "verified", reasons: [] }])
    expect(output.unattributed).toEqual([])
    expect(output.checks.map((check) => check.name)).toEqual(["bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/a.ts"])
    expect(harness.run!.orders[0]!.verify?.fingerprint).toBe(treeFingerprint(status, diff))
    expect(harness.run!.orders[0]!.verify?.checks.map((check) => check.name)).toEqual([
      "bun test",
    ])
    expect(harness.run!.verdict).toBe("verified")
    expect(typeof harness.run!.verifiedAt).toBe("number")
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
    expect(harness.run!.verdict).toBe("failed")
    expect(typeof harness.run!.verifiedAt).toBe("number")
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

  test("reports a fan-out run as unverified without running checks", async () => {
    const reason =
      "fan-out runs are read-only and carry no acceptance checks; nothing to verify"
    const run = makeRun([makeOrder("F1", { files: [], acceptance: [], stage: "returned" })], {
      fanout: true,
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {}, { defaultChecks: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([{ id: "F1", verdict: "unverified", reasons: [reason] }])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).not.toBe("verified")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
    expect(harness.run!.verdict).toBeUndefined()
    expect(harness.calls.update).toEqual([])
  })

  test("does not persist a verdict for a running fan-out run", async () => {
    const reason =
      "fan-out runs are read-only and carry no acceptance checks; nothing to verify"
    const run = makeRun([makeOrder("F1", { files: [], acceptance: [], stage: "running" })], {
      fanout: true,
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {}, { defaultChecks: ["bun test default"] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([{ id: "F1", verdict: "unverified", reasons: [reason] }])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("running")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
    expect(harness.run!.verdict).toBeUndefined()
    expect(harness.run!.verifiedAt).toBeUndefined()
    expect(harness.calls.update).toEqual([])
  })

  test("never runs defaultChecks for a fan-out run", async () => {
    const reason =
      "fan-out runs are read-only and carry no acceptance checks; nothing to verify"
    const run = makeRun([makeOrder("F1", { files: [], acceptance: [], stage: "returned" })], {
      fanout: true,
    })
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      { shell: () => shellFail("default should not run") },
      { defaultChecks: ["bun test default"] },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([{ id: "F1", verdict: "unverified", reasons: [reason] }])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).not.toBe("verified")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
    expect(harness.run!.verdict).toBeUndefined()
    expect(harness.calls.update).toEqual([])
  })

  test("runs options.defaultChecks for a file-scoped order without acceptance checks", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src/a.ts"], acceptance: [] })])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
        shell: () => shellOk("default ok"),
      },
      { defaultChecks: ["bun test"] },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(tool.shellCalls.map((call) => call.input.command)).toEqual(["bun test"])
    expect(output.checks.map((check) => check.name)).toEqual(["bun test"])
    expect(harness.run!.orders[0]!.verify?.checks.map((check) => check.name)).toEqual(["bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("does not replace an explicit order's acceptance with default checks", async () => {
    const run = makeRun([
      makeOrder("W1", { files: ["src/a.ts"], acceptance: ["bun test explicit"] }),
      makeOrder("W2", { files: ["src/b.ts"], acceptance: [] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts"), statusEntry("src/b.ts")],
        diff: [diffEntry("src/a.ts"), diffEntry("src/b.ts")],
        shell: (input: any) =>
          input.command === "bun test default" ? shellFail("default failed") : shellOk("explicit ok"),
      },
      { defaultChecks: ["bun test default"] },
    )

    const output = await runVerify(tool)

    expect(tool.shellCalls.map((call) => call.input.command)).toEqual([
      "bun test explicit",
      "bun test default",
    ])
    expect(output.orders).toEqual([
      { id: "W1", verdict: "verified", reasons: [] },
      { id: "W2", verdict: "failed", reasons: ["check failed: bun test default"] },
    ])
    expect(harness.run!.orders[0]!.verify?.checks.map((check) => check.name)).toEqual([
      "bun test explicit",
    ])
    expect(harness.run!.orders[1]!.verify?.checks.map((check) => check.name)).toEqual([
      "bun test default",
    ])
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

  test("fails closed for a legacy empty-files order on a non-read-only agent", async () => {
    const run = makeRun([makeOrder("W1", { files: [], acceptance: ["ls"] })])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [],
        diff: [],
        shell: () => shellOk("must not run"),
      },
      { defaultChecks: ["default must not run"] },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      {
        id: "W1",
        verdict: "unverified",
        reasons: [
          "order declares no files but its agent is not a trusted read-only agent: orca-general",
        ],
      },
    ])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("bounds ledger evidence and gives the model only a passing check's final line", async () => {
    const outputText = `${"x".repeat(1500)}\nfinal line`
    const run = makeRun([makeOrder("W1", { files: ["src/a.ts"], acceptance: ["bun test"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => shellOk(outputText),
    })

    const output = await runVerify(tool)

    // The model gets the useful final line, not the redundant log.
    expect(output.checks[0]!.outputTail).toBe("final line")
    // The ledger keeps the full bounded evidence the panel renders.
    const stored = harness.run!.orders[0]!.verify!.checks[0]!
    expect(stored.outputTail).toHaveLength(1000)
    expect(stored.outputTail).toBe(outputText.slice(-1000))
  })

  test("rejects an explicit run owned by another root session", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_other",
      rootSessionID: "other-root",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool, { runID: "run_other" })).rejects.toThrow(
      "Orca run belongs to another session.",
    )
    expect(harness.calls.update).toEqual([])
  })

  test("a second live coordinator cannot verify another mission's run by runID", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_coord_a",
      rootSessionID: "ses_coord_a",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store)

    await expect(
      runVerify(tool, { runID: "run_coord_a" }, "ses_coord_b"),
    ).rejects.toThrow("Orca run belongs to another session.")
    expect(harness.calls.update).toEqual([])
  })

  test("a mission finalized during the checks gains no verdict", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    let state = "running"
    const missions: MissionLookup = {
      findByCoordinator: async (sessionID: string) => ({
        id: "mission_test",
        mainSessionID: "ses_main",
        coordinatorSessionID: sessionID,
        state,
        goal: "test mission",
        updatedAt: 0,
      }),
      listByMain: async () => [],
    }
    const tool = await captureTool(
      harness.store,
      {
        shell: () => {
          state = "done"
          return shellOk("ok")
        },
      },
      {},
      missions,
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toContain("mission is no longer active")
    expect(harness.calls.update).toEqual([])
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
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

  test("reads the tree fresh instead of reusing a cached display fingerprint", async () => {
    const run = makeRun([makeOrder("W1")])
    const harness = makeStore(run)
    const status = [statusEntry("src/a.ts")]
    const diff = (call: number) => [diffEntry("src/a.ts", call === 1 ? "@@ old @@" : "@@ new @@")]
    const tool = await captureTool(harness.store, { status, diff })

    // A display surface populated the short-lived cache before verification.
    const cached = await displayTreeFingerprint(tool.context)
    expect(cached).toBe(treeFingerprint(status, diff(1)))

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.fingerprint).toBe(
      treeFingerprint(status, diff(2)),
    )
    expect(harness.run!.orders[0]!.verify?.fingerprint).not.toBe(cached)
  })

  test("is unverified with no VCS evidence when there is no provider", async () => {
    const run = makeRun([
      makeOrder("W1", {
        stage: "verified",
        verify: {
          verdict: "verified",
          reasons: [],
          checks: [],
          attributed: ["src/a.ts"],
          unattributed: [],
          fingerprint: "old",
          at: 1,
        },
      }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      vcs: { provider: null },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["no VCS evidence"] },
    ])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.calls.update).toEqual(["run_test"])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("unverified")
    expect(harness.run!.orders[0]!.verify?.fingerprint).toBeUndefined()
  })

  test("is unverified with no VCS evidence when the VCS probe throws", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, { vcs: { getThrows: true } })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["no VCS evidence"])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("is unverified with no baseline evidence when the run has no baseline", async () => {
    const run = makeRun([makeOrder("W1")], { baseline: undefined })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["no baseline evidence"])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("unverified")
  })

  test("fails closed when a VCS response is not an array or envelope", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: () => "not-an-array",
      diff: [diffEntry("src/a.ts")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["no VCS evidence"])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("is unverified when acceptance checks change the working tree", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const original = diffEntry("src/a.ts", "@@ a @@\n+original")
    const rewritten = diffEntry("src/a.ts", "@@ a @@\n+rewritten")
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: (call) => [call === 1 ? original : rewritten],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["acceptance checks changed the working tree"])
    expect(output.checks.map((check) => check.name)).toEqual(["bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("unverified")
    expect(harness.run!.orders[0]!.verify?.fingerprint).toBe(
      treeFingerprint([statusEntry("src/a.ts")], [rewritten]),
    )
  })

  test("is unverified when an order resumes during acceptance checks", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: async () => {
        await harness.store.update("run_test", (next) => {
          next.orders[0]!.stage = "running"
        })
        return shellOk()
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["orders resumed during verification"])
    expect(harness.run!.orders[0]!.stage).toBe("running")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("unverified")
  })

  test("treats a background shell as incomplete, not failed", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => ({ output: { shellID: "sh_1", output: "started" } }) as any,
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.checks[0]).toMatchObject({ name: "bun test", passed: false, incomplete: true })
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["check did not finish: bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
    expect(harness.run!.orders[0]!.verify?.checks[0]?.incomplete).toBe(true)
  })

  test("treats a check that cannot start as incomplete, not failed", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => {
        throw new Error("permission denied")
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.checks[0]).toMatchObject({ name: "bun test", passed: false, incomplete: true })
    expect(output.checks[0]!.outputTail.startsWith("check could not start:")).toBe(true)
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["check did not finish: bun test"])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("prefixes order scopes with the session's repository-relative directory", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src/a.ts"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("packages/app/src/a.ts")],
      diff: [diffEntry("packages/app/src/a.ts")],
      location: { directory: "/repo/packages/app", canonical: "/repo" },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.unattributed).toEqual([])
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["packages/app/src/a.ts"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("rejects a session directory outside the project root", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      location: { directory: "/tmp/elsewhere", canonical: "/repo" },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["unsupported session location"])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("verifies a linked worktree session at its root", async () => {
    const worktree = "/home/krit/.local/share/opencode/worktree/10e3cd/neon-lagoon"
    const canonical = "/home/krit/Projects/opencode-orca"
    const run = makeRun([makeOrder("W1", { files: ["src/a.ts"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      location: { directory: worktree, canonical, projectDirectory: worktree },
      worktrees: [{ directory: worktree, strategy: "git" }, { directory: canonical }],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.unattributed).toEqual([])
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/a.ts"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("prefixes nested session paths inside a linked worktree", async () => {
    const worktree = "/home/krit/.local/share/opencode/worktree/10e3cd/neon-lagoon"
    const canonical = "/home/krit/Projects/opencode-orca"
    const run = makeRun([makeOrder("W1", { files: ["src/a.ts"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("packages/app/src/a.ts")],
      diff: [diffEntry("packages/app/src/a.ts")],
      location: {
        directory: `${worktree}/packages/app`,
        canonical,
        projectDirectory: worktree,
      },
      worktrees: [{ directory: worktree, strategy: "git" }, { directory: canonical }],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["packages/app/src/a.ts"])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("fails closed when the working-copy root evidence is missing", async () => {
    const worktree = "/home/krit/.local/share/opencode/worktree/10e3cd/neon-lagoon"
    const canonical = "/home/krit/Projects/opencode-orca"
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      location: {
        directory: worktree,
        canonical,
        projectDirectory: null,
      },
      worktrees: [{ directory: worktree, strategy: "git" }, { directory: canonical }],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["unsupported session location"])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })

  test("fails closed when the worktree inventory is missing or malformed", async () => {
    const worktree = "/home/krit/.local/share/opencode/worktree/10e3cd/neon-lagoon"
    const canonical = "/home/krit/Projects/opencode-orca"
    const location = { directory: worktree, canonical, projectDirectory: worktree }

    for (const worktrees of [undefined, "throws", "malformed"] as const) {
      const harness = makeStore(makeRun([makeOrder("W1")]))
      const tool = await captureTool(harness.store, {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
        location,
        ...(worktrees === undefined ? {} : { worktrees }),
      })

      const output = await runVerify(tool)

      expect(output.verdict).toBe("unverified")
      expect(output.orders[0]!.reasons).toEqual(["unsupported session location"])
      expect(tool.shellCalls).toEqual([])
      expect(harness.run!.orders[0]!.stage).toBe("returned")
    }
  })

  test("rejects an unrelated directory even when OpenCode reports it as a working root", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      location: {
        directory: "/tmp/elsewhere",
        canonical: "/repo",
        projectDirectory: "/tmp/elsewhere",
      },
      worktrees: [{ directory: "/repo" }],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toEqual(["unsupported session location"])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders[0]!.stage).toBe("returned")
  })
})

describe("orca_verify model-facing evidence", () => {
  test("condenses successful logs, keeps failures and decisions, and retains full ledger evidence", async () => {
    // A realistic check log: many passing cases plus the runner's summary line.
    const passingLog = (label: string): string =>
      `${Array.from({ length: 60 }, (_, index) => `✓ ${label} case ${index} ... ok`).join("\n")}` +
      `\n  42 pass\n  0 fail\nRan 42 tests across 3 files. [${label}]`
    const failingLog =
      `${Array.from({ length: 60 }, (_, index) => `✗ e2e case ${index} ... failed`).join("\n")}` +
      "\n  1 fail\nRan 1 test across 1 file. [e2e]"
    const startedLog =
      `${Array.from({ length: 60 }, (_, index) => `soak case ${index} ... started`).join("\n")}` +
      "\nwatching for 300s"

    const run = makeRun([
      makeOrder("W1", { files: ["src/a.ts"], acceptance: ["bun test"] }),
      makeOrder("W2", { files: ["src/b.ts"], acceptance: ["bunx tsc --noEmit"] }),
      makeOrder("W3", { files: ["src/c.ts"], acceptance: ["bun run lint"] }),
      makeOrder("W4", { files: ["src/d.ts"], acceptance: ["bun run e2e"] }),
      makeOrder("W5", { files: ["src/e.ts"], acceptance: ["bun run soak"] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: ["a", "b", "c", "d", "e"].map((name) => statusEntry(`src/${name}.ts`)),
      diff: ["a", "b", "c", "d", "e"].map((name) => diffEntry(`src/${name}.ts`)),
      shell: (input: any) => {
        if (input.command === "bun test") return shellOk(passingLog("bun test"))
        if (input.command === "bunx tsc --noEmit") return shellOk(passingLog("tsc"))
        if (input.command === "bun run lint") return shellOk(passingLog("lint"))
        if (input.command === "bun run e2e") return shellFail(failingLog)
        // A background shell has no exit code yet: incomplete, not failed.
        return { output: { shellID: "sh_soak", output: startedLog } } as any
      },
    })

    const output = await runVerify(tool)

    // Decisions stay exactly the same: three pass, one fails, one is incomplete.
    expect(output.verdict).toBe("failed")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "verified", reasons: [] },
      { id: "W2", verdict: "verified", reasons: [] },
      { id: "W3", verdict: "verified", reasons: [] },
      { id: "W4", verdict: "failed", reasons: ["check failed: bun run e2e"] },
      { id: "W5", verdict: "unverified", reasons: ["check did not finish: bun run soak"] },
    ])
    expect(output.checks.map((check) => [check.name, check.passed, check.incomplete])).toEqual([
      ["bun test", true, false],
      ["bunx tsc --noEmit", true, false],
      ["bun run lint", true, false],
      ["bun run e2e", false, false],
      ["bun run soak", false, true],
    ])

    // Successful model results keep only the final line; failure and incomplete
    // results keep the full bounded tail because that is the actionable part.
    expect(output.checks.slice(0, 3).map((check) => check.outputTail)).toEqual([
      "Ran 42 tests across 3 files. [bun test]",
      "Ran 42 tests across 3 files. [tsc]",
      "Ran 42 tests across 3 files. [lint]",
    ])
    expect(output.checks[3]!.outputTail).toHaveLength(1000)
    expect(output.checks[4]!.outputTail).toHaveLength(1000)

    // Every ledger check still carries the full bounded evidence for the panel.
    const ledgerChecks = harness.run!.orders.map((order) => order.verify!.checks[0]!)
    expect(ledgerChecks.map((check) => check.outputTail.length)).toEqual([1000, 1000, 1000, 1000, 1000])
    expect(ledgerChecks.map((check) => check.outputTail)).toEqual([
      passingLog("bun test").slice(-1000),
      passingLog("tsc").slice(-1000),
      passingLog("lint").slice(-1000),
      failingLog.slice(-1000),
      `still running in the background\n${startedLog}`.slice(-1000),
    ])

    // Measure the model payload before and after the projection. The "before"
    // shape is exactly what the old resultFor returned: the ledger checks.
    const before = JSON.stringify({ ...output, checks: ledgerChecks })
    const after = JSON.stringify(output)
    const beforeBytes = Buffer.byteLength(before)
    const afterBytes = Buffer.byteLength(after)
    expect(afterBytes).toBeLessThan(beforeBytes * 0.6)
    expect(beforeBytes - afterBytes).toBeGreaterThan(2_500)
  })
})

describe("orca_verify guards", () => {
  test("refuses to run for a worker agent", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store)

    await expect(
      tool.tool.execute({}, { agent: "orca-general", sessionID: "root" }),
    ).rejects.toThrow("orca_verify is only available to the Orca coordinator agent")
    expect(harness.calls.get).toEqual([])
    expect(harness.calls.active).toEqual([])
    expect(harness.calls.setStage).toBe(0)
  })

  test("throws when there is no active run", async () => {
    const harness = makeStore(undefined)
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool)).rejects.toThrow(
      "No active Orca run to verify for this session.",
    )
    expect(harness.calls.active).toEqual(["root"])
    expect(harness.calls.update).toEqual([])
  })

  test("throws when an explicit runID does not exist", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool, { runID: "run_missing" })).rejects.toThrow(
      "Orca run not found: run_missing",
    )
    expect(harness.calls.get).toEqual(["run_missing"])
    expect(harness.calls.active).toEqual([])
  })

  test("main verifies its own legacy run by explicit runID", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_legacy",
      rootSessionID: "ses_main",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
    })

    const output = await runVerify(tool, { runID: "run_legacy" }, "ses_main", "orca")

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.stage).toBe("verified")
  })

  test("main verifies the active legacy run when runID is omitted", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_legacy_active",
      rootSessionID: "ses_main",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
    })

    const output = await runVerify(tool, {}, "ses_main", "orca")

    expect(output.verdict).toBe("verified")
    expect(harness.calls.active).toEqual(["ses_main"])
  })

  test("an accepted coordinator verify notes mission progress", async () => {
    const notes: string[] = []
    const missions: MissionLookup = {
      ...LIVE_MISSIONS,
      noteProgress: async (sessionID) => {
        notes.push(sessionID)
      },
    }
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
      },
      {},
      missions,
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(notes).toEqual(["root"])
  })

  test("a failing progress note never fails an accepted verify", async () => {
    const missions: MissionLookup = {
      ...LIVE_MISSIONS,
      noteProgress: async () => {
        throw new Error("mission store down")
      },
    }
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
      },
      {},
      missions,
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
  })

  test("main legacy verification does not note coordinator progress", async () => {
    const notes: string[] = []
    const missions: MissionLookup = {
      ...LIVE_MISSIONS,
      noteProgress: async (sessionID) => {
        notes.push(sessionID)
      },
    }
    const run = makeRun([makeOrder("W1")], {
      id: "run_legacy_note",
      rootSessionID: "ses_main",
    })
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
      },
      {},
      missions,
    )

    const output = await runVerify(tool, { runID: "run_legacy_note" }, "ses_main", "orca")

    expect(output.verdict).toBe("verified")
    expect(notes).toEqual([])
  })

  test("main is rejected for a mission run and another session's run", async () => {
    for (const rootSessionID of ["ses_coord_a", "ses_other"]) {
      const run = makeRun([makeOrder("W1")], {
        id: "run_foreign",
        rootSessionID,
      })
      const harness = makeStore(run)
      const tool = await captureTool(harness.store)

      await expect(
        runVerify(tool, { runID: "run_foreign" }, "ses_main", "orca"),
      ).rejects.toThrow(/use orca_delegate/)
      expect(harness.calls.update).toEqual([])
    }
  })

  test("workers remain rejected", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store)

    await expect(runVerify(tool, {}, "root", "orca-general")).rejects.toThrow(
      "orca_verify is only available to the Orca coordinator agent",
    )
    expect(harness.calls.update).toEqual([])
  })

  test("a main session that is actually a child session is rejected", async () => {
    const run = makeRun([makeOrder("W1")], {
      id: "run_child_main",
      rootSessionID: "ses_child",
    })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, { sessionParentID: "ses_parent" })

    await expect(runVerify(tool, {}, "ses_child", "orca")).rejects.toThrow(
      /use orca_delegate/,
    )
    expect(harness.calls.update).toEqual([])
  })
})

describe("orca_verify guarded persistence", () => {
  test("does not overwrite a child report that lands after the final read", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: async (call) => {
        // The post-check read is the last await before the verdict write. A
        // child report landing here used to be overwritten by a stale verdict.
        if (call === 2) {
          await harness.store.update("run_test", (next) => {
            next.orders[0]!.stage = "needs-input"
            next.orders[0]!.note = "new child report"
            next.orders[0]!.returnedAt = 500
            next.orders[0]!.verify = undefined
          })
        }
        return [diffEntry("src/a.ts")]
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["order changed during verification"] },
    ])
    expect(harness.run!.orders[0]!.stage).toBe("needs-input")
    expect(harness.run!.orders[0]!.note).toBe("new child report")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
  })

  test("keeps unchanged orders and skips only the order whose state moved", async () => {
    const run = makeRun([
      makeOrder("W1", { files: ["src/a.ts"], acceptance: ["bun test a"] }),
      makeOrder("W2", { files: ["src/b.ts"], acceptance: ["bun test b"] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts"), statusEntry("src/b.ts")],
      diff: async (call) => {
        if (call === 2) {
          await harness.store.update("run_test", (next) => {
            next.orders[1]!.stage = "needs-input"
            next.orders[1]!.note = "new child report"
            next.orders[1]!.returnedAt = 500
          })
        }
        return [diffEntry("src/a.ts"), diffEntry("src/b.ts")]
      },
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "verified", reasons: [] },
      { id: "W2", verdict: "unverified", reasons: ["order changed during verification"] },
    ])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("verified")
    expect(harness.run!.orders[1]!.stage).toBe("needs-input")
    expect(harness.run!.orders[1]!.note).toBe("new child report")
    expect(harness.run!.orders[1]!.verify).toBeUndefined()
  })

  test("display-only usage, cost, and model refresh does not discard a real verdict", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: async (call) => {
        // A live usage/cost/model refresh is not a change to the work a verdict
        // was computed from. It must not make the guarded write skip the order.
        if (call === 2) {
          await harness.store.update("run_test", (next) => {
            next.orders[0]!.tokens = 150
            next.orders[0]!.usage = {
              input: 10,
              output: 20,
              reasoning: 30,
              cacheRead: 40,
              cacheWrite: 50,
            }
            next.orders[0]!.cost = 0.25
            next.orders[0]!.sessionModel = "opencode-go/deepseek-v4.1-flash"
          })
        }
        return [diffEntry("src/a.ts")]
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.orders).toEqual([{ id: "W1", verdict: "verified", reasons: [] }])
    expect(harness.run!.orders[0]!.stage).toBe("verified")
    expect(harness.run!.orders[0]!.tokens).toBe(150)
    expect(harness.run!.orders[0]!.usage).toEqual({
      input: 10,
      output: 20,
      reasoning: 30,
      cacheRead: 40,
      cacheWrite: 50,
    })
    expect(harness.run!.orders[0]!.cost).toBe(0.25)
    expect(harness.run!.orders[0]!.sessionModel).toBe(
      "opencode-go/deepseek-v4.1-flash",
    )
    expect(harness.run!.orders[0]!.verify?.verdict).toBe("verified")
  })

  test("does not overwrite a resume that lands after a failed verdict", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: async (call) => {
        if (call === 2) {
          await harness.store.update("run_test", (next) => {
            next.orders[0]!.stage = "running"
            next.orders[0]!.note = "resumed"
            next.orders[0]!.returnedAt = undefined
          })
        }
        return [diffEntry("src/a.ts")]
      },
      shell: () => shellFail("boom"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons[0]).toBe("order changed during verification")
    expect(harness.run!.orders[0]!.stage).toBe("running")
    expect(harness.run!.orders[0]!.note).toBe("resumed")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
  })

  test("fail-closed does not overwrite newer state that landed before its write", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      vcs: { provider: null },
      beforeVcsGet: async () => {
        await harness.store.update("run_test", (next) => {
          next.orders[0]!.stage = "failed"
          next.orders[0]!.note = "child failed"
          next.orders[0]!.returnedAt = 600
        })
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      {
        id: "W1",
        verdict: "unverified",
        reasons: ["order changed during verification", "no VCS evidence"],
      },
    ])
    expect(harness.run!.orders[0]!.stage).toBe("failed")
    expect(harness.run!.orders[0]!.note).toBe("child failed")
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
  })

  test("reports honestly when the run disappears before the verdict write", async () => {
    const harness = makeStore(makeRun([makeOrder("W1")]))
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: (call) => {
        if (call === 2) harness.drop()
        return [diffEntry("src/a.ts")]
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["run is no longer available"] },
    ])
    expect(harness.run).toBeUndefined()
  })
})

describe("orca_verify report-only orders", () => {
  function reviewOrder(id: string, overrides: Partial<Order> = {}): Order {
    return makeOrder(id, {
      files: [],
      acceptance: [],
      agent: "orca-reviewer",
      stage: "returned",
      note: "reviewed the change\nstatus: done",
      ...overrides,
    })
  }

  test("a mixed run verifies when its write order proves and its report order is reviewed", async () => {
    const run = makeRun([makeOrder("W1"), reviewOrder("R1")])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/a.ts")],
        diff: [diffEntry("src/a.ts")],
        shell: () => shellOk("ok"),
      },
      { defaultChecks: ["default must not run"] },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "verified", reasons: [] },
      { id: "R1", verdict: "reviewed", reasons: [] },
    ])
    // A report-only order contributes no check, not even a default one.
    expect(tool.shellCalls.map((call) => call.input.command)).toEqual(["bun test"])
    const reviewed = harness.run!.orders[1]!
    expect(reviewed.stage).toBe("returned")
    expect(reviewed.verify?.verdict).toBe("reviewed")
    expect(reviewed.verify?.checks).toEqual([])
    expect(harness.run!.verdict).toBe("verified")
  })

  test("a review-only run is reviewed, never verified", async () => {
    const run = makeRun([reviewOrder("R1"), reviewOrder("R2")])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      { status: [], diff: [], shell: () => shellOk("must not run") },
      { defaultChecks: ["default must not run"] },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("reviewed")
    expect(output.orders).toEqual([
      { id: "R1", verdict: "reviewed", reasons: [] },
      { id: "R2", verdict: "reviewed", reasons: [] },
    ])
    expect(output.checks).toEqual([])
    expect(tool.shellCalls).toEqual([])
    expect(harness.run!.orders.every((order) => order.stage === "returned")).toBe(true)
    expect(harness.run!.verdict).toBe("reviewed")
    expect(harness.run!.verifiedAt).toBeTypeOf("number")
  })

  test("a review-only run reports unattributed changes without claiming proof", async () => {
    const run = makeRun([reviewOrder("R1")])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/elsewhere.ts")],
      diff: [diffEntry("src/elsewhere.ts")],
    })

    const output = await runVerify(tool)

    // A report-only order cannot own a tree change, so it does not launder one
    // into proof; the run is reviewed and the paths stay visible.
    expect(output.verdict).toBe("reviewed")
    expect(output.orders).toEqual([{ id: "R1", verdict: "reviewed", reasons: [] }])
    expect(output.unattributed).toEqual(["src/elsewhere.ts"])
  })

  test("a failed report-only order fails the run", async () => {
    const run = makeRun([reviewOrder("R1", { stage: "failed", note: "child failed" })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, { status: [], diff: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("failed")
    expect(output.orders).toEqual([
      { id: "R1", verdict: "failed", reasons: ["order failed"] },
    ])
  })

  test("a needs-input report-only order blocks the run", async () => {
    const run = makeRun([
      reviewOrder("R1", { stage: "needs-input", note: "status: blocked" }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, { status: [], diff: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "R1", verdict: "unverified", reasons: ["order needs input"] },
    ])
  })

  test("a running report-only order blocks without running checks", async () => {
    const run = makeRun([reviewOrder("R1", { stage: "running" })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      shell: () => {
        throw new Error("checks must not run for an open order")
      },
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "R1", verdict: "unverified", reasons: ["order is still running"] },
    ])
    expect(tool.shellCalls).toEqual([])
    expect(harness.calls.update).toEqual([])
  })

  test("a malformed report is unverified even though it returned", async () => {
    const run = makeRun([reviewOrder("R1", { note: "I looked at it, seems fine." })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, { status: [], diff: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      {
        id: "R1",
        verdict: "unverified",
        reasons: ["report is not a well-formed done report (needs review)"],
      },
    ])
  })

  test("a needs-review footer is not a well-formed done report", async () => {
    const run = makeRun([reviewOrder("R1", { note: "please look\nstatus: needs-review" })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, { status: [], diff: [] })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
  })

  test("a file scope on a read-only agent is a write order, not a report", async () => {
    const run = makeRun([
      makeOrder("W1", { files: ["src/a.ts"], agent: "orca-reviewer", acceptance: [] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "unverified", reasons: ["no acceptance checks"] },
    ])
  })

  test("fails closed when read-only trust has been withdrawn", async () => {
    const captured = makeContext({})
    const registrations: { dispose: () => Promise<void> }[] = []
    await registerAgents(captured.context, {}, registrations as any)
    // Disposing the registration invalidates the published read-only trust.
    for (const registration of registrations) await registration.dispose()

    const harness = makeStore(makeRun([reviewOrder("R1")]))
    await registerVerify(
      captured.context,
      harness.store,
      { defaultChecks: ["default must not run"] },
      [],
      LIVE_MISSIONS,
    )
    const tool = captured.tools[0]!
    const output = (await runVerify(
      { ...captured, tool } as any,
      {},
      "root",
      "orca-coordinator",
    )) as VerifyOutput

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      {
        id: "R1",
        verdict: "unverified",
        reasons: ["read-only agent trust unavailable: orca-reviewer"],
      },
    ])
    expect(captured.shellCalls).toEqual([])
    expect(harness.run!.verdict).toBe("unverified")
  })

  test("re-reads trust after checks and fails closed when it was withdrawn", async () => {
    const registrations: { dispose: () => Promise<void> }[] = []
    const captured = makeContext({
      shell: async () => {
        // The write order's check runs while the report order is still pending.
        for (const registration of registrations) await registration.dispose()
        return shellOk("ok")
      },
    })
    await registerAgents(captured.context, {}, registrations as any)

    const harness = makeStore(makeRun([makeOrder("W1"), reviewOrder("R1")]))
    await registerVerify(captured.context, harness.store, {}, [], LIVE_MISSIONS)
    const tool = captured.tools[0]!
    const output = (await runVerify(
      { ...captured, tool } as any,
      {},
      "root",
      "orca-coordinator",
    )) as VerifyOutput

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([
      { id: "W1", verdict: "verified", reasons: [] },
      {
        id: "R1",
        verdict: "unverified",
        reasons: ["read-only agent trust unavailable: orca-reviewer"],
      },
    ])
    expect(captured.shellCalls.map((call: any) => call.input.command)).toEqual(["bun test"])
    expect(harness.run!.orders[1]!.stage).toBe("returned")
    expect(harness.run!.orders[1]!.verify?.verdict).toBe("unverified")
    expect(harness.run!.verdict).toBe("unverified")
  })

  test("re-verifying a review-only run refreshes fingerprint and unattributed evidence", async () => {
    const order = reviewOrder("R1")
    order.verify = {
      verdict: "reviewed",
      reasons: [],
      checks: [],
      attributed: [],
      unattributed: ["old/stray.ts"],
      fingerprint: "stale",
      at: 1,
    }
    const status = [statusEntry("src/stray.ts")]
    const diff = [diffEntry("src/stray.ts")]
    const harness = makeStore(makeRun([order]))
    const tool = await captureTool(harness.store, { status, diff })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("reviewed")
    expect(output.unattributed).toEqual(["src/stray.ts"])
    const stored = harness.run!.orders[0]!
    expect(stored.verify?.fingerprint).toBe(treeFingerprint(status, diff))
    expect(stored.verify?.fingerprint).not.toBe("stale")
    expect(stored.verify?.unattributed).toEqual(["src/stray.ts"])
    expect(reviewRunEvidence(harness.run!)).toEqual({
      fingerprints: [treeFingerprint(status, diff)],
      unattributed: ["src/stray.ts"],
    })
  })

  test("a fan-out run keeps its existing unverified result", async () => {
    const reason =
      "fan-out runs are read-only and carry no acceptance checks; nothing to verify"
    const run = makeRun([reviewOrder("F1")], { fanout: true })
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [],
      diff: [],
      shell: () => shellOk("must not run"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders).toEqual([{ id: "F1", verdict: "unverified", reasons: [reason] }])
    expect(harness.run!.orders[0]!.verify).toBeUndefined()
  })
})

describe("orca_verify scope matching", () => {
  test("a dir/** scope attributes a nested change", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src/**"] })])
    const harness = makeStore(run)
    const tool = await captureTool(
      harness.store,
      {
        status: [statusEntry("src/gui/panel.tsx")],
        diff: [diffEntry("src/gui/panel.tsx")],
        shell: () => shellOk("ok"),
      },
    )

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(output.unattributed).toEqual([])
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/gui/panel.tsx"])
  })

  test("a directory prefix attributes a nested change", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/gui/panel.tsx")],
      diff: [diffEntry("src/gui/panel.tsx")],
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual(["src/gui/panel.tsx"])
  })

  test("a supported glob that does not match leaves the change unattributed", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src/*.ts"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/gui/panel.tsx")],
      diff: [diffEntry("src/gui/panel.tsx")],
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.unattributed).toEqual(["src/gui/panel.tsx"])
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons).toContain("run has unattributed changes")
  })

  test("a stored legacy scope with no literal leading segment fails closed", async () => {
    const run = makeRun([
      makeOrder("W1", { files: ["**/*.ts"], acceptance: ["bun test"] }),
    ])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("src/a.ts")],
      diff: [diffEntry("src/a.ts")],
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("unverified")
    expect(output.orders[0]!.verdict).toBe("unverified")
    expect(output.orders[0]!.reasons.join("\n")).toContain(
      'unsupported file scope "**/*.ts"',
    )
  })

  test("a glob scope still applies below the session directory prefix", async () => {
    const run = makeRun([makeOrder("W1", { files: ["src/**"] })])
    const harness = makeStore(run)
    const tool = await captureTool(harness.store, {
      status: [statusEntry("packages/app/src/gui/panel.tsx")],
      diff: [diffEntry("packages/app/src/gui/panel.tsx")],
      location: { directory: "/repo/packages/app", canonical: "/repo" },
      shell: () => shellOk("ok"),
    })

    const output = await runVerify(tool)

    expect(output.verdict).toBe("verified")
    expect(harness.run!.orders[0]!.verify?.attributed).toEqual([
      "packages/app/src/gui/panel.tsx",
    ])
  })
})
