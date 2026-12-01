import { describe, expect, test } from "bun:test"
import { registerVerify } from "../src/foreman/verify.ts"
import type { ForemanContext } from "../src/foreman/context.ts"
import type { LedgerStore, Run, VerifyOutput } from "../src/foreman/types.ts"

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_test",
    rootSessionID: "root",
    createdAt: 0,
    updatedAt: 0,
    revision: 0,
    orders: [
      {
        id: "W1",
        goal: "first",
        files: ["src/a.ts"],
        acceptance: ["bun test"],
        agent: "foreman-general",
        prompt: "do first",
        stage: "returned",
        createdAt: 0,
      },
      {
        id: "W2",
        goal: "second",
        files: [],
        acceptance: [],
        agent: "foreman-reviewer",
        prompt: "do second",
        stage: "running",
        createdAt: 0,
      },
    ],
    decisions: [],
    notified: {},
    ...overrides,
  }
}

function makeStore(run: Run | undefined) {
  const calls = {
    get: [] as string[],
    active: [] as string[],
    setStage: 0,
  }
  const store = {
    get: async (id: string) => {
      calls.get.push(id)
      return run && run.id === id ? run : undefined
    },
    active: async (rootSessionID: string) => {
      calls.active.push(rootSessionID)
      return run
    },
    setStage: async () => {
      calls.setStage += 1
      return run
    },
  } as unknown as LedgerStore
  return { store, calls }
}

async function captureTool(store: LedgerStore) {
  let tool: { execute: (input: unknown, context: any) => Promise<any> } | undefined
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

  await registerVerify(ctx, store)
  if (!tool) throw new Error("foreman_verify was not registered")
  return tool
}

describe("registerVerify", () => {
  test("registers a direct tool named foreman_verify", async () => {
    let added: any
    const ctx = {
      tool: {
        transform: async (callback: (editor: { add: (value: unknown) => void }) => void) => {
          callback({ add: (value) => (added = value) })
          return { dispose: async () => {} }
        },
      },
    } as unknown as ForemanContext

    await registerVerify(ctx, makeStore(makeRun()).store)

    expect(added.name).toBe("foreman_verify")
    expect(added.options).toEqual({ codemode: false })
    expect(added.description).toBe(
      "Check a run against its baseline and acceptance checks. Phase 1 stub: always returns unverified; verification is implemented in Phase 2.",
    )
    expect(added.input).toEqual({
      type: "object",
      properties: { runID: { type: "string" } },
      additionalProperties: false,
    })
    expect(added.output.required).toEqual(["runID", "verdict", "orders", "unattributed", "checks"])
  })

  test("returns unverified for every order and never changes a stage", async () => {
    const run = makeRun()
    const { store, calls } = makeStore(run)
    const tool = await captureTool(store)

    const result = await tool.execute({}, { agent: "foreman", sessionID: "root" })

    const output = result.output as VerifyOutput
    expect(output).toEqual({
      runID: "run_test",
      verdict: "unverified",
      orders: [
        { id: "W1", verdict: "unverified", reasons: ["verification not implemented"] },
        { id: "W2", verdict: "unverified", reasons: ["verification not implemented"] },
      ],
      unattributed: [],
      checks: [],
    })
    expect(calls.active).toEqual(["root"])
    expect(calls.setStage).toBe(0)
  })

  test("resolves an explicit runID without consulting the active run", async () => {
    const run = makeRun({ id: "run_explicit" })
    const { store, calls } = makeStore(run)
    const tool = await captureTool(store)

    const result = await tool.execute({ runID: "run_explicit" }, { agent: "foreman", sessionID: "root" })

    expect((result.output as VerifyOutput).runID).toBe("run_explicit")
    expect(calls.get).toEqual(["run_explicit"])
    expect(calls.active).toEqual([])
  })

  test("throws when there is no active run", async () => {
    const { store, calls } = makeStore(undefined)
    const tool = await captureTool(store)

    await expect(tool.execute({}, { agent: "foreman", sessionID: "root" })).rejects.toThrow(
      "No active Foreman run to verify for this session.",
    )
    expect(calls.setStage).toBe(0)
  })

  test("throws when an explicit runID does not exist", async () => {
    const { store } = makeStore(makeRun())
    const tool = await captureTool(store)

    await expect(
      tool.execute({ runID: "run_missing" }, { agent: "foreman", sessionID: "root" }),
    ).rejects.toThrow("Foreman run not found: run_missing")
  })

  test("refuses to run for any agent other than foreman", async () => {
    const { store, calls } = makeStore(makeRun())
    const tool = await captureTool(store)

    await expect(
      tool.execute({}, { agent: "foreman-general", sessionID: "root" }),
    ).rejects.toThrow("foreman_verify is only available to the Foreman agent.")
    expect(calls.get).toEqual([])
    expect(calls.active).toEqual([])
    expect(calls.setStage).toBe(0)
  })
})
