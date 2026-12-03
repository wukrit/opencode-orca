import { describe, expect, test } from "bun:test"
import { DOCTOR_CHECK_NAMES, isWithin, runDoctor } from "../src/orca/doctor.ts"

const CWD = process.cwd()

const ROSTER = [
  "orca",
  "orca-coordinator",
  "orca-builder",
  "orca-general",
  "orca-reviewer",
  "orca-researcher",
]

const TOOLS = [
  { name: "orca_dispatch", options: { codemode: false } },
  { name: "orca_verify", options: { codemode: false } },
  { name: "orca_delegate", options: { codemode: false } },
  { name: "orca_escalate", options: { codemode: false } },
  { name: "orca_answer", options: { codemode: false } },
  { name: "orca_resume", options: { codemode: false } },
  { name: "orca_status", options: { codemode: true } },
  { name: "orca_fanout", options: { codemode: true } },
]

interface HarnessOptions {
  agents?: Array<Record<string, any>>
  tools?: Array<Record<string, any>>
  skills?: Array<Record<string, any>>
  /** "list" models the real host; "transform" models an alternate API with no list surface. */
  surfaces?: "list" | "transform"
  /** Return a `{ location, data }` envelope instead of a bare array from list surfaces. */
  envelope?: boolean
}

function makeHarness(options: HarnessOptions = {}) {
  const storage = new Map<string, unknown>()
  const registrations: string[] = []
  const disposals: string[] = []
  const vcsCalls = { status: 0, diff: 0 }
  const surfaces = options.surfaces ?? "list"
  const envelope = options.envelope ?? true

  const agentEntries = options.agents ?? ROSTER.map((id) => ({ id, name: id }))
  const chosenTools: Array<Record<string, any>> = options.tools ?? TOOLS
  const toolEntries: Array<Record<string, any>> = chosenTools.map((entry) => ({
    id: entry.name,
    ...entry,
  }))
  const skillEntries =
    options.skills ?? [{ id: "orca", name: "Orca", content: "# Orca\n\nUse Orca.\n" }]

  const wrap = (entries: Array<Record<string, any>>) =>
    envelope ? { location: { directory: CWD }, data: entries } : entries

  const makeTransform = (kind: string, editor: (callback: (input: any) => void) => void) =>
    async (callback: (input: any) => void) => {
      registrations.push(kind)
      editor(callback)
      return {
        dispose: async () => {
          disposals.push(kind)
        },
      }
    }

  const agentEditor = {
    get: (id: string) => agentEntries.find((entry) => entry.id === id || entry.name === id),
    list: () => agentEntries,
  }
  const toolEditor = {
    get: (id: string) => toolEntries.find((entry) => entry.id === id || entry.name === id),
    list: () => toolEntries,
  }
  const skillEditor = {
    get: (id: string) => skillEntries.find((entry) => entry.id === id),
    list: () => skillEntries,
  }

  const ctx: any = {
    options: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
      scan: async () => ({ entries: [] }),
    },
    agent: {
      ...(surfaces === "list" ? { list: async () => wrap(agentEntries) } : {}),
      transform: makeTransform("agent", (callback) => callback(agentEditor)),
    },
    tool: {
      ...(surfaces === "list" ? { list: async () => wrap(toolEntries) } : {}),
      transform: makeTransform("tool", (callback) => callback(toolEditor)),
    },
    skill: {
      ...(surfaces === "list" ? { list: async () => wrap(skillEntries) } : {}),
      transform: makeTransform("skill", (callback) => callback(skillEditor)),
    },
    vcs: {
      get: async () => ({ data: { provider: "git" } }),
      status: async () => {
        vcsCalls.status += 1
        return []
      },
      diff: async () => {
        vcsCalls.diff += 1
        return []
      },
    },
    location: {
      directory: CWD,
      project: { id: "project_test", canonical: CWD, directory: CWD },
    },
    worktree: { list: async () => [] },
  }

  return { ctx, storage, registrations, disposals, vcsCalls }
}

function check(report: Awaited<ReturnType<typeof runDoctor>>, name: string) {
  return report.checks.find((entry) => entry.name === name)
}

describe("doctor", () => {
  test("uses read-only list surfaces on every run and never registers transforms", async () => {
    const harness = makeHarness()

    const first = await runDoctor(harness.ctx)
    const second = await runDoctor(harness.ctx)

    for (const report of [first, second]) {
      expect(report.ok).toBe(true)
      expect(report.checks.map((entry) => entry.name)).toEqual([...DOCTOR_CHECK_NAMES])
      expect(report.checks.every((entry) => entry.ok)).toBe(true)
      expect(report.checks.every((entry) => entry.code === undefined)).toBe(true)
    }

    expect(harness.registrations).toEqual([])
    expect(harness.disposals).toEqual([])
    expect([...harness.storage.keys()].filter((key) => key.startsWith("orca/doctor/"))).toEqual([])
  })

  test("reuses one tree read across quick doctor retries", async () => {
    const harness = makeHarness()

    await runDoctor(harness.ctx)
    await runDoctor(harness.ctx)

    // Both runs also probe the provider, but only the first reads the tree.
    expect(harness.vcsCalls).toEqual({ status: 1, diff: 1 })
  })

  test("detects the healthy roster, tools and skill from real-shaped list results", async () => {
    const report = await runDoctor(makeHarness().ctx)

    expect(check(report, "agents")).toEqual({ name: "agents", ok: true })
    expect(check(report, "tools")).toEqual({ name: "tools", ok: true })
    expect(check(report, "skill")).toEqual({ name: "skill", ok: true })
  })

  test("accepts bare array list results from alternate list surfaces", async () => {
    const harness = makeHarness({ envelope: false })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(true)
    expect(check(report, "agents")).toEqual({ name: "agents", ok: true })
    expect(check(report, "skill")).toEqual({ name: "skill", ok: true })
    expect(harness.registrations).toEqual([])
  })

  test("reports agent_missing when the roster is incomplete", async () => {
    const harness = makeHarness({
      agents: ROSTER.filter((id) => id !== "orca-researcher").map((id) => ({ id, name: id })),
    })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(false)
    expect(check(report, "agents")).toEqual({ name: "agents", ok: false, code: "agent_missing" })
    expect(check(report, "tools")).toEqual({ name: "tools", ok: true })
    expect(check(report, "skill")).toEqual({ name: "skill", ok: true })
    expect(harness.registrations).toEqual([])
  })

  test("accepts a null-for-missing backend after removing the probe key", async () => {
    const harness = makeHarness()
    // The host storage API resolves `null` for absent keys, as the ledger expects.
    harness.ctx.storage.get = async (key: string) =>
      harness.storage.has(key) ? harness.storage.get(key) : null

    const report = await runDoctor(harness.ctx)

    expect(check(report, "storage")).toEqual({ name: "storage", ok: true })
    expect(report.ok).toBe(true)
    expect([...harness.storage.keys()].filter((key) => key.startsWith("orca/doctor/"))).toEqual([])
  })

  test("still reports remove_failed when a non-null value survives removal", async () => {
    const harness = makeHarness()
    harness.ctx.storage.remove = async (key: string) => {
      harness.storage.set(key, { retained: true })
    }

    const report = await runDoctor(harness.ctx)

    expect(check(report, "storage")).toEqual({ name: "storage", ok: false, code: "remove_failed" })
  })

  test("disposes a transform fallback when an alternate host exposes no list surface", async () => {
    const harness = makeHarness({ surfaces: "transform" })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(true)
    expect(harness.registrations).toEqual(["agent", "tool", "skill"])
    expect(harness.disposals).toEqual(["agent", "tool", "skill"])
  })
})

describe("doctor tool Code Mode contract", () => {
  const tool = (name: string, codemode: unknown) => ({
    id: name,
    name,
    options: { codemode },
  })

  test("accepts exactly status and fanout in Code Mode and the control tools direct", async () => {
    const harness = makeHarness({
      tools: [
        tool("orca_dispatch", false),
        tool("orca_verify", false),
        tool("orca_delegate", false),
        tool("orca_escalate", false),
        tool("orca_answer", false),
        tool("orca_resume", false),
        tool("orca_status", true),
        tool("orca_fanout", true),
      ],
    })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(true)
    expect(check(report, "tools")).toEqual({ name: "tools", ok: true })
  })

  test("accepts a status Code Mode object, which the host treats as enabled", async () => {
    const harness = makeHarness({
      tools: [
        tool("orca_dispatch", false),
        tool("orca_verify", false),
        tool("orca_delegate", false),
        tool("orca_escalate", false),
        tool("orca_answer", false),
        tool("orca_resume", false),
        tool("orca_status", { pinned: true }),
        tool("orca_fanout", true),
      ],
    })
    const report = await runDoctor(harness.ctx)

    expect(check(report, "tools")).toEqual({ name: "tools", ok: true })
  })

  test("reports tool_missing when the status read tool is absent", async () => {
    const harness = makeHarness({
      tools: [
        tool("orca_dispatch", false),
        tool("orca_verify", false),
        tool("orca_delegate", false),
        tool("orca_escalate", false),
        tool("orca_answer", false),
        tool("orca_resume", false),
        tool("orca_fanout", true),
      ],
    })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(false)
    expect(check(report, "tools")).toEqual({ name: "tools", ok: false, code: "tool_missing" })
  })

  test("reports tool_codemode_disabled when status is not enabled in Code Mode", async () => {
    const harness = makeHarness({
      tools: [
        tool("orca_dispatch", false),
        tool("orca_verify", false),
        tool("orca_delegate", false),
        tool("orca_escalate", false),
        tool("orca_answer", false),
        tool("orca_resume", false),
        tool("orca_status", false),
        tool("orca_fanout", true),
      ],
    })
    const report = await runDoctor(harness.ctx)

    expect(report.ok).toBe(false)
    expect(check(report, "tools")).toEqual({
      name: "tools",
      ok: false,
      code: "tool_codemode_disabled",
    })
  })

  test("reports tool_codemode_enabled when dispatch or verify leaves direct mode", async () => {
    for (const enabled of ["orca_dispatch", "orca_verify"]) {
      const harness = makeHarness({
        tools: [
          tool("orca_dispatch", enabled === "orca_dispatch"),
          tool("orca_verify", enabled === "orca_verify"),
          tool("orca_delegate", false),
          tool("orca_escalate", false),
          tool("orca_answer", false),
          tool("orca_resume", false),
          tool("orca_status", true),
          tool("orca_fanout", true),
        ],
      })
      const report = await runDoctor(harness.ctx)

      expect(check(report, "tools")).toEqual({
        name: "tools",
        ok: false,
        code: "tool_codemode_enabled",
      })
    }
  })

  test("reports tool_codemode_disabled when fanout is not enabled in Code Mode", async () => {
    const harness = makeHarness({
      tools: [
        tool("orca_dispatch", false),
        tool("orca_verify", false),
        tool("orca_delegate", false),
        tool("orca_escalate", false),
        tool("orca_answer", false),
        tool("orca_resume", false),
        tool("orca_status", true),
        tool("orca_fanout", false),
      ],
    })
    const report = await runDoctor(harness.ctx)

    expect(check(report, "tools")).toEqual({
      name: "tools",
      ok: false,
      code: "tool_codemode_disabled",
    })
  })
})

describe("path containment", () => {
  test("rejects Windows-style parent escapes", () => {
    expect(isWithin("C:\\proj\\root", "C:\\proj\\root")).toBe(true)
    expect(isWithin("C:\\proj\\root", "C:\\proj\\root\\child")).toBe(true)
    expect(isWithin("C:\\proj\\root", "C:/proj/root/child")).toBe(true)

    expect(isWithin("C:\\proj\\root", "C:\\proj\\root\\..\\other")).toBe(false)
    expect(isWithin("C:\\proj\\root", "C:\\proj\\root\\..\\root2")).toBe(false)
    expect(isWithin("C:\\proj\\root", "C:\\proj\\root2")).toBe(false)
    expect(isWithin("C:\\proj\\root", "C:\\proj\\root2\\child")).toBe(false)
    expect(isWithin("C:\\proj\\root", "D:\\proj\\root")).toBe(false)
  })

  test("keeps POSIX containment intact", () => {
    expect(isWithin("/proj/root", "/proj/root")).toBe(true)
    expect(isWithin("/proj/root", "/proj/root/child")).toBe(true)

    expect(isWithin("/proj/root", "/proj/root/../other")).toBe(false)
    expect(isWithin("/proj/root", "/proj/root/../root2")).toBe(false)
    expect(isWithin("/proj/root", "/proj/root2")).toBe(false)
    expect(isWithin("/proj/root", "/proj/root2/child")).toBe(false)
    expect(isWithin("/proj/root", "/other/root")).toBe(false)
  })
})
