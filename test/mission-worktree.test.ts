/**
 * Linked-worktree mission tests.
 *
 * The fake host still creates a REAL git checkout through `worktree.create`:
 * the plugin's own git calls (branch creation, commits-ahead, status) then run
 * against real repositories under a scratch directory. Every repository is
 * removed in `afterEach`; no test touches the source checkout.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { disposeRegistrations } from "../src/orca/context.ts"
import { MissionStore, registerMissions } from "../src/orca/mission.ts"
import type { MissionIsolation, MissionWorktree } from "../src/orca/mission.ts"
import {
  createMissionWorktree,
  defaultGitRunner,
  readWorktreeState,
  readWorktreeStateAsync,
  shellQuote,
} from "../src/orca/mission/worktree.ts"
import type { AsyncGitRunner } from "../src/orca/mission/worktree.ts"
import { treeFingerprint } from "../src/orca/verify.ts"

const scratchDirs: string[] = []

afterEach(() => {
  for (const directory of scratchDirs.splice(0)) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // The scratch tree is ours; a failed cleanup must not fail the suite.
    }
  }
})

function newScratch(): string {
  const directory = mkdtempSync(join("/var/tmp", "orca-mission-wt-"))
  scratchDirs.push(directory)
  return directory
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  }).trim()
}

function commit(directory: string, message: string): void {
  git(
    ["-c", "user.email=orca@example.com", "-c", "user.name=Orca Test", "commit", "-m", message],
    directory,
  )
}

interface Repo {
  scratch: string
  directory: string
  head: string
  branch: string
}

function makeRepo(name = "repo"): Repo {
  const scratch = newScratch()
  const directory = join(scratch, name)
  mkdirSync(directory)
  git(["init", "-b", "main", directory], scratch)
  writeFileSync(join(directory, "README.md"), "base\n")
  git(["add", "."], directory)
  commit(directory, "init")
  return {
    scratch,
    directory,
    head: git(["rev-parse", "HEAD"], directory),
    branch: "main",
  }
}

interface PromptCall {
  sessionID: string
  text: string
}

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, label: string, attempts = 400): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return
    await sleep(1)
  }
  throw new Error(`timed out waiting for ${label}`)
}

interface Harness {
  ctx: any
  store: MissionStore
  tools: Map<string, any>
  prompts: PromptCall[]
  sessions: Map<string, any>
  creates: any[]
  createAttempts: any[]
  removals: string[]
  worktreeCalls: any[]
  worktreeRemoves: any[]
  createdDirs: string[]
  hooks: Array<(input: any) => unknown>
  feed: (event: unknown) => void
}

function createHarness(
  repo: Repo,
  options: {
    worktree?: boolean
    createImpl?: (input: any) => Promise<unknown>
    statusByDir?: Map<string, any>
    diffByDir?: Map<string, any>
    failSessionCreate?: boolean
    omitSessionLocation?: boolean
    failSessionRemove?: boolean
  } = {},
): Harness {
  const values = new Map<string, unknown>()
  const tools = new Map<string, any>()
  const prompts: PromptCall[] = []
  const sessions = new Map<string, any>()
  const creates: any[] = []
  const createAttempts: any[] = []
  const removals: string[] = []
  const worktreeCalls: any[] = []
  const worktreeRemoves: any[] = []
  const createdDirs: string[] = []
  const hooks: Array<(input: any) => unknown> = []
  let created = 0
  let createdWorktrees = 0
  const failSessionCreate = options.failSessionCreate === true
  const queue: unknown[] = []
  let wake: (() => void) | undefined

  const storage: any = {
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      values.set(key, value)
    },
    async remove(key: string) {
      values.delete(key)
    },
    async scan(input: { prefix: string; after?: string; limit?: number }) {
      const after = input.after
      const keys = [...values.keys()]
        .filter((key) => key.startsWith(input.prefix))
        .filter((key) => after === undefined || key > after)
        .sort()
      const limit = input.limit ?? keys.length
      const page = keys.slice(0, limit)
      const last = page[page.length - 1]
      return {
        entries: page.map((key) => ({ key, value: values.get(key) })),
        ...(keys.length > page.length && last !== undefined ? { next: last } : {}),
      }
    },
  }

  const session = {
    get: async (input: { sessionID: string }) => {
      if (input.sessionID === "ses_main") {
        return {
          id: "ses_main",
          projectID: "project",
          location: { directory: repo.directory },
        }
      }
      return sessions.get(input.sessionID) ?? { id: input.sessionID }
    },
    create: async (input: any) => {
      createAttempts.push({ ...input })
      if (failSessionCreate) throw new Error("session create failed")
      created += 1
      const id = `ses_coordinator_${created}`
      creates.push({ ...input })
      sessions.set(id, {
        id,
        agent: input?.agent,
        ...(!options.omitSessionLocation && input?.location !== undefined
          ? { location: input.location }
          : {}),
        ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
      })
      return {
        id,
        agent: input?.agent,
        ...(!options.omitSessionLocation && input?.location !== undefined
          ? { location: input.location }
          : {}),
      }
    },
    remove: async (input: { sessionID: string }) => {
      if (options.failSessionRemove) throw new Error("session remove failed")
      removals.push(input.sessionID)
      sessions.delete(input.sessionID)
    },
    prompt: async (input: any) => {
      prompts.push({ sessionID: input.sessionID, text: input.text })
      return { id: "inbox" }
    },
    hook: async (_name: string, callback: (input: any) => unknown) => {
      hooks.push(callback)
      return { dispose: async () => {} }
    },
  }

  const worktreeCreate = async (input: any) => {
    worktreeCalls.push({ ...input })
    if (options.createImpl) return options.createImpl(input)
    createdWorktrees += 1
    const directory = join(
      repo.scratch,
      `wt-${process.pid}-${Date.now().toString(36)}-${createdWorktrees}`,
    )
    git(["worktree", "add", "--detach", directory, input.branch], repo.directory)
    createdDirs.push(directory)
    return { directory }
  }

  const domain =
    options.worktree === false
      ? undefined
      : {
          create: worktreeCreate,
          list: async () => ({ data: [{ directory: repo.directory }] }),
          remove: async (input: unknown) => {
            worktreeRemoves.push(input)
          },
        }

  const event = {
    subscribe: (input: { signal: AbortSignal }) => {
      const signal = input.signal
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              for (;;) {
                if (signal.aborted) return { done: true, value: undefined }
                if (queue.length > 0) return { done: false, value: queue.shift() }
                await new Promise<void>((resolve) => {
                  wake = resolve
                  signal.addEventListener("abort", () => resolve(), { once: true })
                })
              }
            },
          }
        },
      }
    },
  }

  const ctx: any = {
    options: {},
    storage,
    session,
    event,
    agent: {
      list: async () => ({ data: [{ id: "orca" }, { id: "orca-coordinator" }] }),
    },
    vcs: {
      status: async (input?: any) => {
        const directory = input?.location?.directory
        if (directory !== undefined && options.statusByDir?.has(directory)) {
          return options.statusByDir.get(directory)
        }
        return { data: [] }
      },
      diff: async (input?: any) => {
        const directory = input?.location?.directory
        if (directory !== undefined && options.diffByDir?.has(directory)) {
          return options.diffByDir.get(directory)
        }
        return { data: [] }
      },
      get: async () => ({ data: { provider: "git" } }),
    },
    ...(domain !== undefined ? { worktree: domain } : {}),
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          add: (tool: any) => tools.set(tool.name, { ...tool }),
          update: () => {},
          remove: () => {},
          list: () => [...tools.values()],
          get: (id: string) => tools.get(id),
          namespace: () => {},
        })
        return { dispose: async () => {} }
      },
    },
    location: {
      directory: repo.directory,
      project: { id: "project", canonical: repo.directory, directory: repo.directory },
    },
  }

  const store = new MissionStore(storage)
  const harness: Harness = {
    ctx,
    store,
    tools,
    prompts,
    sessions,
    creates,
    createAttempts,
    removals,
    worktreeCalls,
    worktreeRemoves,
    createdDirs,
    hooks,
    feed: (entry: unknown) => {
      queue.push(entry)
      wake?.()
      wake = undefined
    },
  }
  return harness
}

async function setup(
  harness: Harness,
  options: {
    ledger?: { list: (root: string) => Promise<any[]> }
    missionIsolation?: MissionIsolation
    coordinatorParent?: boolean
  } = {},
): Promise<{ stop: () => Promise<void>; registrations: any[] }> {
  const registrations: any[] = []
  const runtime = await registerMissions(harness.ctx, harness.store, registrations, {
    ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    ...(options.missionIsolation !== undefined
      ? { missionIsolation: options.missionIsolation }
      : {}),
    ...(options.coordinatorParent !== undefined
      ? { coordinatorParent: options.coordinatorParent }
      : {}),
  })
  return { stop: runtime.stop, registrations }
}

async function delegate(
  harness: Harness,
  input: Record<string, unknown> = {},
): Promise<any> {
  const tool = harness.tools.get("orca_delegate")
  if (!tool) throw new Error("orca_delegate missing")
  return tool.execute(
    { goal: "Ship the isolated thing", brief: "Do the work.", acceptance: ["bun test"], ...input },
    { agent: "orca", sessionID: "ses_main" },
  )
}

function mainPrompts(harness: Harness): PromptCall[] {
  return harness.prompts.filter((prompt) => prompt.sessionID === "ses_main")
}

function coordinatorPrompts(harness: Harness, coordinator: string): PromptCall[] {
  return harness.prompts.filter((prompt) => prompt.sessionID === coordinator)
}

function worktreeLine(worktree: MissionWorktree): string {
  return `Worktree: ${shellQuote(worktree.directory)} (branch ${shellQuote(worktree.branch)}).`
}

async function idle(harness: Harness, coordinator: string, background: unknown[] = []): Promise<void> {
  const callback = harness.hooks[0]
  if (!callback) throw new Error("idle hook missing")
  await callback({ sessionID: coordinator, background })
  await sleep(1)
}

async function escalateFinal(
  harness: Harness,
  coordinator: string,
  outcome: "verified" | "unverified" | "failed",
  summary: string,
): Promise<any> {
  const tool = harness.tools.get("orca_escalate")
  if (!tool) throw new Error("orca_escalate missing")
  return tool.execute(
    { kind: "final", outcome, summary },
    { agent: "orca-coordinator", sessionID: coordinator },
  )
}

describe("worktree isolation", () => {
  test("creates a linked worktree from the main HEAD and locates the coordinator there", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const output = result.output
      expect(output.isolation).toBe("worktree")
      const worktree = output.worktree as MissionWorktree
      expect(worktree.baseHead).toBe(repo.head)
      expect(worktree.baseBranch).toBe("main")
      expect(worktree.branch).toBe(
        `orca/${output.missionID.replace(/^mis_/, "").slice(0, 8)}`,
      )
      expect(worktree.directory).toBe(harness.createdDirs[0])
      expect(repo.directory).not.toBe(worktree.directory)

      // Host create was asked for the exact source commit, not a guess.
      expect(harness.worktreeCalls).toHaveLength(1)
      expect(harness.worktreeCalls[0].projectID).toBe("project")
      expect(harness.worktreeCalls[0].branch).toBe(repo.head)
      expect(harness.worktreeCalls[0].name).toStartWith("orca-")

      // The coordinator (and therefore its children) lives in the worktree.
      expect(harness.creates[0].location).toEqual({ directory: worktree.directory })
      expect(harness.sessions.get(output.coordinatorSessionID)?.location).toEqual({
        directory: worktree.directory,
      })

      // The record carries the exact path and actual branch.
      const mission = await harness.store.get(output.missionID)
      expect(mission?.isolation).toBe("worktree")
      expect(mission?.worktree).toEqual({
        directory: worktree.directory,
        branch: worktree.branch,
        baseDirectory: repo.directory,
        baseBranch: worktree.baseBranch,
        baseHead: worktree.baseHead,
      })
      const actual = git(["rev-parse", "--abbrev-ref", "HEAD"], worktree.directory)
      expect(actual).toBe(worktree.branch)
      expect(git(["branch", "--list", worktree.branch], repo.directory)).toContain(worktree.branch)

      // The base checkout itself is untouched.
      expect(git(["rev-parse", "HEAD"], repo.directory)).toBe(repo.head)
      expect(git(["--no-optional-locks", "status", "--porcelain"], repo.directory)).toBe("")

      const first = coordinatorPrompts(harness, output.coordinatorSessionID)[0]!
      expect(first.text).toContain(`Work directory: ${worktree.directory}`)
      expect(first.text).toContain(`Branch: ${worktree.branch}`)
      expect(first.text).toContain(`Base: main @ ${repo.head}`)
      expect(first.text).toContain(
        "Work only inside this worktree; the base checkout must never be modified",
      )
      expect(first.text).toContain("never merge, fast-forward or push into the base branch")
      expect(first.text).toContain("never delete the worktree or branch")
      expect(first.text).toContain("no uncommitted changes")
      expect(harness.worktreeRemoves).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("reports dirty base changes and keeps them out of the worktree", async () => {
    const repo = makeRepo()
    writeFileSync(join(repo.directory, "dirty.txt"), "not included\n")
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      expect(result.output.worktree.baseDirty).toBe(true)
      expect(result.output.worktree.baseNotice).toContain("not included in this worktree")
      const first = coordinatorPrompts(harness, result.output.coordinatorSessionID)[0]!
      expect(first.text).toContain("uncommitted changes")
      expect(first.text).toContain("not included in this worktree")
      const worktree = result.output.worktree as MissionWorktree
      expect(existsSync(join(worktree.directory, "dirty.txt"))).toBe(false)
      // The base checkout is only read, never cleaned.
      expect(git(["--no-optional-locks", "status", "--porcelain"], repo.directory)).toContain(
        "dirty.txt",
      )
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("final states commits ahead, uncommitted work and the exact land command", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      writeFileSync(join(worktree.directory, "work.txt"), "done\n")
      git(["add", "work.txt"], worktree.directory)
      commit(worktree.directory, "mission work")
      writeFileSync(join(worktree.directory, "loose.txt"), "not committed\n")

      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Commit landed on the mission branch.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain(worktreeLine(worktree))
      expect(text).toContain("Commits ahead of base: 1")
      expect(text).toContain(
        "1 uncommitted paths in the worktree are NOT on the branch",
      )
      expect(text).toContain(
        `git -C ${shellQuote(repo.directory)} merge --ff-only ${shellQuote(worktree.branch)}`,
      )
      expect(text).toContain("main or the human must run")
      // Landing is not done by the plugin.
      expect(git(["rev-parse", "HEAD"], repo.directory)).toBe(repo.head)
      expect(harness.worktreeRemoves).toHaveLength(0)
      expect(existsSync(worktree.directory)).toBe(true)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("stalled and failed notices carry the worktree path and branch", async () => {
    const repo = makeRepo()
    const stalled = createHarness(repo)
    const stalledRuntime = await setup(stalled)
    try {
      const result = await delegate(stalled, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      await idle(stalled, result.output.coordinatorSessionID)
      await idle(stalled, result.output.coordinatorSessionID)
      expect(mainPrompts(stalled).length).toBe(1)
      const text = mainPrompts(stalled)[0]!.text
      expect(text).toContain("stalled")
      expect(text).toContain(worktreeLine(worktree))
    } finally {
      await stalledRuntime.stop()
      await disposeRegistrations(stalledRuntime.registrations)
    }

    const failed = createHarness(repo)
    const failedRuntime = await setup(failed)
    try {
      const result = await delegate(failed, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      failed.feed({
        type: "session.execution.failed",
        data: {
          sessionID: result.output.coordinatorSessionID,
          error: { message: "provider exploded" },
        },
      })
      await waitFor(() => mainPrompts(failed).length === 1, "failed notice")
      const text = mainPrompts(failed)[0]!.text
      expect(text).toContain("failed")
      expect(text).toContain(worktreeLine(worktree))
    } finally {
      await failedRuntime.stop()
      await disposeRegistrations(failedRuntime.registrations)
    }
  })

  test("two missions get distinct worktrees, branches and independent verification trees", async () => {
    const repo = makeRepo()
    const statusByDir = new Map<string, any>()
    const diffByDir = new Map<string, any>()
    const runsByRoot = new Map<string, any[]>()
    const ledger = {
      list: async (root: string) => runsByRoot.get(root) ?? [],
    }
    const harness = createHarness(repo, { statusByDir, diffByDir })
    const runtime = await setup(harness, { ledger })
    try {
      const first = await delegate(harness, { isolation: "worktree" })
      const second = await delegate(harness, { isolation: "worktree" })
      const firstTree = first.output.worktree as MissionWorktree
      const secondTree = second.output.worktree as MissionWorktree

      expect(firstTree.directory).not.toBe(secondTree.directory)
      expect(firstTree.branch).not.toBe(secondTree.branch)
      expect(harness.creates[0].location.directory).toBe(firstTree.directory)
      expect(harness.creates[1].location.directory).toBe(secondTree.directory)

      const firstStatus = [{ file: "one.txt", status: "added" }]
      const firstDiff = [
        { file: "one.txt", patch: "+one", additions: 1, deletions: 0, status: "added" },
      ]
      const secondStatus = [{ file: "two.txt", status: "modified" }]
      const secondDiff = [
        { file: "two.txt", patch: "+two", additions: 1, deletions: 0, status: "modified" },
      ]
      statusByDir.set(firstTree.directory, firstStatus)
      diffByDir.set(firstTree.directory, firstDiff)
      statusByDir.set(secondTree.directory, secondStatus)
      diffByDir.set(secondTree.directory, secondDiff)
      const firstFingerprint = treeFingerprint(firstStatus, firstDiff)!
      const secondFingerprint = treeFingerprint(secondStatus, secondDiff)!
      expect(firstFingerprint).not.toBe(secondFingerprint)

      const proof = (root: string, fingerprint: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["file.txt"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
      ]
      runsByRoot.set(
        first.output.coordinatorSessionID,
        proof(first.output.coordinatorSessionID, firstFingerprint),
      )
      runsByRoot.set(
        second.output.coordinatorSessionID,
        proof(second.output.coordinatorSessionID, secondFingerprint),
      )

      const firstFinal = await escalateFinal(
        harness,
        first.output.coordinatorSessionID,
        "verified",
        "First mission proven.",
      )
      const secondFinal = await escalateFinal(
        harness,
        second.output.coordinatorSessionID,
        "verified",
        "Second mission proven.",
      )
      expect(firstFinal.output.delivered).toBe(true)
      expect(secondFinal.output.delivered).toBe(true)
      expect(mainPrompts(harness).filter((prompt) => prompt.text.includes("finished: verified"))).toHaveLength(2)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("plugin option sets the default and an explicit shared request overrides it", async () => {
    const repo = makeRepo()
    const worktreeDefault = createHarness(repo)
    const worktreeRuntime = await setup(worktreeDefault, { missionIsolation: "worktree" })
    try {
      const result = await delegate(worktreeDefault)
      expect(result.output.isolation).toBe("worktree")
      expect(worktreeDefault.worktreeCalls).toHaveLength(1)
    } finally {
      await worktreeRuntime.stop()
      await disposeRegistrations(worktreeRuntime.registrations)
    }

    const shared = createHarness(repo)
    const sharedRuntime = await setup(shared, { missionIsolation: "worktree" })
    try {
      const result = await delegate(shared, { isolation: "shared" })
      expect(result.output.isolation).toBe("shared")
      expect(result.output.worktree).toBeUndefined()
      expect(shared.worktreeCalls).toHaveLength(0)
    } finally {
      await sharedRuntime.stop()
      await disposeRegistrations(sharedRuntime.registrations)
    }
  })
})

describe("worktree checkout validation", () => {
  test("refuses a host that returns the base checkout", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, {
      createImpl: async () => ({ directory: repo.directory }),
    })
    const runtime = await setup(harness)
    try {
      await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
        /base checkout.*refusing/,
      )
      expect(harness.createAttempts).toHaveLength(0)
      expect(await harness.store.listAll()).toHaveLength(0)
      expect(git(["for-each-ref", "--format=%(refname)", "refs/heads/orca"], repo.directory)).toBe("")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("refuses a subdirectory, ancestor, symlink alias or different repository", async () => {
    const repo = makeRepo()
    const subdirectory = join(repo.directory, "sub")
    mkdirSync(subdirectory)
    mkdirSync(join(repo.scratch, "alias-parent"))
    const alias = join(repo.scratch, "alias-parent", "base-link")
    symlinkSync(repo.directory, alias)
    const other = makeRepo("other")

    for (const returned of [subdirectory, repo.scratch, alias, other.directory]) {
      const harness = createHarness(repo, {
        createImpl: async () => ({ directory: returned }),
      })
      const runtime = await setup(harness)
      try {
        await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
          /nested|base checkout|common directory|worktree root|not a linked worktree|git worktree/,
        )
        expect(harness.createAttempts).toHaveLength(0)
        expect(await harness.store.listAll()).toHaveLength(0)
        expect(
          git(["for-each-ref", "--format=%(refname)", "refs/heads/orca"], repo.directory),
        ).toBe("")
      } finally {
        await runtime.stop()
        await disposeRegistrations(runtime.registrations)
      }
    }
  })
})

describe("worktree commit and verified-final proof", () => {
  test("rejects a commit made after verify until every run is re-verified", async () => {
    const repo = makeRepo()
    const statusByDir = new Map<string, any>()
    const diffByDir = new Map<string, any>()
    let ledgerFingerprint = ""
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["work.txt"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint: ledgerFingerprint },
            },
          ],
        },
      ],
    }
    const harness = createHarness(repo, { statusByDir, diffByDir })
    const runtime = await setup(harness, { ledger })
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      writeFileSync(join(worktree.directory, "work.txt"), "done\n")
      git(["add", "work.txt"], worktree.directory)
      commit(worktree.directory, "mission work")

      const clean = treeFingerprint([], [])!
      const dirty = treeFingerprint(
        [{ file: "work.txt", status: "modified" }],
        [
          {
            file: "work.txt",
            patch: "@@\n+done",
            additions: 1,
            deletions: 0,
            status: "modified",
          },
        ],
      )!
      statusByDir.set(worktree.directory, [])
      diffByDir.set(worktree.directory, [])

      ledgerFingerprint = dirty
      await expect(
        escalateFinal(
          harness,
          result.output.coordinatorSessionID,
          "verified",
          "Commit happened after verify.",
        ),
      ).rejects.toThrow(/orca_verify|re-run/i)

      ledgerFingerprint = clean
      const accepted = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "verified",
        "Re-verified after the commit.",
      )
      expect(accepted.output.delivered).toBe(true)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("rejects a committed path outside every verified write order's scope", async () => {
    const repo = makeRepo()
    const statusByDir = new Map<string, any>()
    const diffByDir = new Map<string, any>()
    const harness = createHarness(repo, { statusByDir, diffByDir })
    const fingerprint = treeFingerprint([], [])!
    const ledger = {
      list: async (root: string) => [
        {
          id: "run_write",
          rootSessionID: root,
          orders: [
            {
              files: ["inside.txt"],
              stage: "verified",
              verify: { verdict: "verified", fingerprint },
            },
          ],
        },
      ],
    }
    const runtime = await setup(harness, { ledger })
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      writeFileSync(join(worktree.directory, "inside.txt"), "inside\n")
      writeFileSync(join(worktree.directory, "outside.txt"), "outside\n")
      git(["add", "."], worktree.directory)
      commit(worktree.directory, "mixed commit")
      statusByDir.set(worktree.directory, [])
      diffByDir.set(worktree.directory, [])

      await expect(
        escalateFinal(
          harness,
          result.output.coordinatorSessionID,
          "verified",
          "Tried to launder an out-of-scope file.",
        ),
      ).rejects.toThrow(/outside\.txt/)
      expect(mainPrompts(harness)).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("final reports a branch mismatch and withholds commits-ahead", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      git(["switch", "-c", "other"], worktree.directory)
      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "On another branch.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("does not match the recorded mission branch")
      expect(text).toContain("Commits ahead of base: unknown")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("final reports a base commit that is not an ancestor", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      git(["checkout", "--orphan", "orphan"], worktree.directory)
      git(["rm", "-rf", "."], worktree.directory)
      writeFileSync(join(worktree.directory, "orphan.txt"), "orphan\n")
      git(["add", "orphan.txt"], worktree.directory)
      commit(worktree.directory, "orphan")
      const orphan = git(["rev-parse", "HEAD"], worktree.directory)
      git(["update-ref", `refs/heads/${worktree.branch}`, orphan], worktree.directory)
      git(["switch", worktree.branch], worktree.directory)

      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "History moved.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("is not an ancestor of HEAD")
      expect(text).toContain("Commits ahead of base: unknown")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("worktree record, base directory and command safety", () => {
  test("uses the recorded base directory for the land command, never session.get", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const original = harness.ctx.session.get
      harness.ctx.session.get = async (input: { sessionID: string }) =>
        input.sessionID === "ses_main"
          ? { id: "ses_main", location: { directory: "/definitely/not/the/base" } }
          : original(input)
      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Session location changed later.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain(
        `git -C ${shellQuote(repo.directory)} merge --ff-only ${shellQuote(
          (result.output.worktree as MissionWorktree).branch,
        )}`,
      )
      expect(text).not.toContain("/definitely/not/the/base")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a legacy record without baseDirectory says the base directory is unknown", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      await harness.store.update(result.output.missionID, (mission) => {
        if (mission.worktree) delete mission.worktree.baseDirectory
      })
      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Legacy worktree record.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("did not record its base checkout directory")
      expect(text).not.toContain("git -C ")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("quotes paths and branches for copy-paste and prints the command on its own line", async () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'")
    expect(shellQuote("/a b")).toBe("'/a b'")
    expect(shellQuote("a`b")).toBe("'a`b'")

    const repo = makeRepo("repo with ' quote `tick`")
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      const final = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Special characters in the path.",
      )
      expect(final.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain(
        `git -C ${shellQuote(repo.directory)} merge --ff-only ${shellQuote(worktree.branch)}`,
      )
      expect(text).toContain("Landing (not done by Orca): main or the human must run:\n")
      expect(text).toContain(worktreeLine(worktree))
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("an invalid stored worktree record fails verified finals and is named in messages", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      await harness.store.update(result.output.missionID, (mission) => {
        mission.worktree = { directory: "relative", branch: "", baseHead: "nope" } as any
      })
      harness.ctx.vcs.status = async () => {
        throw new Error("base tree must not be hashed")
      }
      harness.ctx.vcs.diff = async () => {
        throw new Error("base tree must not be hashed")
      }
      await expect(
        escalateFinal(
          harness,
          result.output.coordinatorSessionID,
          "verified",
          "Broken record.",
        ),
      ).rejects.toThrow(/worktree record/)

      const unverified = await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Broken record, unverified.",
      )
      expect(unverified.output.delivered).toBe(true)
      const text = mainPrompts(harness)[0]!.text
      expect(text).toContain("worktree record is missing or invalid")
      expect(text).not.toContain("git -C ")
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("default git runner ignores repository-location environment variables", () => {
    const repo = makeRepo()
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    }
    process.env.GIT_DIR = "/definitely/not/a/repository"
    process.env.GIT_WORK_TREE = "/definitely/not/a/worktree"
    process.env.GIT_INDEX_FILE = "/definitely/not/an/index"
    process.env.GIT_COMMON_DIR = "/definitely/not/a/common-dir"
    try {
      expect(defaultGitRunner(["rev-parse", "HEAD"], repo.directory)).toBe(repo.head)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe("worktree minor safety rules", () => {
  test("rejects coordinatorParent plus worktree before asking the host", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness, { coordinatorParent: true })
    try {
      await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
        /coordinatorParent cannot be combined/,
      )
      expect(harness.worktreeCalls).toHaveLength(0)
      expect(harness.createAttempts).toHaveLength(0)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("fails before the host when the mission branch already exists", async () => {
    const repo = makeRepo()
    git(["branch", "orca/deadbeef"], repo.directory)
    const harness = createHarness(repo)
    await expect(
      createMissionWorktree(harness.ctx, {
        missionID: "mis_deadbeef000000000000000000000000",
        mainSession: {
          id: "ses_main",
          projectID: "project",
          location: { directory: repo.directory },
        },
      }),
    ).rejects.toThrow(/already exists/)
    expect(harness.worktreeCalls).toHaveLength(0)
  })

  test("resume prompt carries the worktree line", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      const resume = harness.tools.get("orca_resume")
      const resumed = await resume.execute(
        { missionID: result.output.missionID, note: "continue" },
        { agent: "orca", sessionID: "ses_main" },
      )
      expect(resumed.output.state).toBeString()
      const last = coordinatorPrompts(harness, result.output.coordinatorSessionID).at(-1)!
      expect(last.text).toContain(worktreeLine(worktree))
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("orphan-session removal failure names the coordinator session", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, {
      omitSessionLocation: true,
      failSessionRemove: true,
    })
    const runtime = await setup(harness)
    try {
      let error: Error | undefined
      try {
        await delegate(harness, { isolation: "worktree" })
      } catch (caught) {
        error = caught as Error
      }
      expect(error).toBeDefined()
      expect(error!.message).toContain("ses_coordinator_1")
      expect(error!.message).toContain("could not be removed")
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

describe("worktree failure paths", () => {
  test("refuses a non-git checkout with no session or mission left behind", async () => {
    const scratch = newScratch()
    const repo: Repo = { scratch, directory: scratch, head: "", branch: "" }
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
        /git repository/,
      )
      expect(harness.createAttempts).toHaveLength(0)
      expect(harness.worktreeCalls).toHaveLength(0)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("refuses a host without a worktree API", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, { worktree: false })
    const runtime = await setup(harness)
    try {
      await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
        /does not expose a worktree API/,
      )
      expect(harness.createAttempts).toHaveLength(0)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a worktree create failure leaves no session or mission", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, {
      createImpl: async () => {
        throw new Error("host exploded")
      },
    })
    const runtime = await setup(harness)
    try {
      await expect(delegate(harness, { isolation: "worktree" })).rejects.toThrow(
        /Could not create a mission worktree.*host exploded/,
      )
      expect(harness.createAttempts).toHaveLength(0)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a coordinator that cannot be located in the worktree is removed and the worktree kept", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, { omitSessionLocation: true })
    const runtime = await setup(harness)
    try {
      let error: Error | undefined
      try {
        await delegate(harness, { isolation: "worktree" })
      } catch (caught) {
        error = caught as Error
      }
      expect(error).toBeDefined()
      const worktree = harness.createdDirs[0]!
      expect(error!.message).toContain("could not be located")
      expect(error!.message).toContain(worktree)
      expect(harness.creates).toHaveLength(1)
      expect(harness.removals).toHaveLength(1)
      expect(harness.worktreeRemoves).toHaveLength(0)
      expect(existsSync(worktree)).toBe(true)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("a coordinator create failure after the worktree exists names and keeps it", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo, { failSessionCreate: true })
    const runtime = await setup(harness)
    try {
      let error: Error | undefined
      try {
        await delegate(harness, { isolation: "worktree" })
      } catch (caught) {
        error = caught as Error
      }
      expect(error).toBeDefined()
      const worktree = harness.createdDirs[0]!
      const branch = harness.worktreeCalls.length > 0
        ? git(["rev-parse", "--abbrev-ref", "HEAD"], worktree)
        : ""
      expect(error!.message).toContain("mission worktree remains at")
      expect(error!.message).toContain(worktree)
      expect(error!.message).toContain(branch)
      expect(harness.createAttempts).toHaveLength(1)
      expect(harness.removals).toHaveLength(0)
      expect(harness.worktreeRemoves).toHaveLength(0)
      expect(existsSync(worktree)).toBe(true)
      expect(git(["branch", "--list", branch], repo.directory)).toContain(branch)
      expect(await harness.store.listAll()).toHaveLength(0)
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })

  test("never removes a worktree or branch on final or failure", async () => {
    const repo = makeRepo()
    const harness = createHarness(repo)
    const runtime = await setup(harness)
    try {
      const result = await delegate(harness, { isolation: "worktree" })
      const worktree = result.output.worktree as MissionWorktree
      await escalateFinal(
        harness,
        result.output.coordinatorSessionID,
        "unverified",
        "Done, not merged.",
      )
      expect(harness.worktreeRemoves).toHaveLength(0)
      expect(existsSync(worktree.directory)).toBe(true)
      expect(git(["branch", "--list", worktree.branch], repo.directory)).toContain(
        worktree.branch,
      )
    } finally {
      await runtime.stop()
      await disposeRegistrations(runtime.registrations)
    }
  })
})

interface FakeGitState {
  branch?: string
  ancestor?: boolean
  commitsAhead?: number
  status?: string
}

interface FakeGitCall {
  args: string[]
  cwd: string
  timeoutMs: number
}

function fakeAsyncGit(state: FakeGitState, calls: FakeGitCall[] = []): AsyncGitRunner {
  return async (args, cwd, options) => {
    calls.push({ args: [...args], cwd, timeoutMs: options.timeoutMs })
    const first = args[0]
    if (first === "symbolic-ref") {
      if (state.branch === undefined) throw new Error("detached HEAD")
      return state.branch
    }
    if (first === "merge-base") {
      if (state.ancestor === false) throw new Error("not an ancestor")
      return ""
    }
    if (first === "rev-list") return String(state.commitsAhead ?? 0)
    if (first === "--no-optional-locks" && args[1] === "status") return state.status ?? ""
    throw new Error(`unexpected git command: ${args.join(" ")}`)
  }
}

const FAKE_BASE = "a".repeat(40)

function worktreeRecord(
  directory: string,
  overrides: Partial<MissionWorktree> = {},
): MissionWorktree {
  return { directory, branch: "orca/test", baseHead: FAKE_BASE, ...overrides }
}

describe("async worktree state reader", () => {
  test("reads commits ahead and status through an injected async runner", async () => {
    const directory = newScratch()
    const calls: FakeGitCall[] = []
    const clean = await readWorktreeStateAsync(worktreeRecord(directory), {
      timeoutMs: 250,
      run: fakeAsyncGit(
        { branch: "orca/test", ancestor: true, commitsAhead: 3 },
        calls,
      ),
    })
    expect(clean).toMatchObject({
      commitsAhead: 3,
      uncommitted: 0,
      currentBranch: "orca/test",
      branchMatches: true,
      baseAncestor: true,
    })
    // Exactly the sync reader's read-only commands, as an argv array.
    expect(calls.map((call) => call.args.join(" "))).toEqual([
      "symbolic-ref --quiet --short HEAD",
      `merge-base --is-ancestor ${FAKE_BASE} HEAD`,
      `rev-list --count ${FAKE_BASE}..HEAD`,
      "--no-optional-locks status --porcelain",
    ])
    expect(calls.every((call) => call.cwd === directory)).toBe(true)
    expect(calls.every((call) => call.timeoutMs > 0 && call.timeoutMs <= 250)).toBe(true)

    const dirty = await readWorktreeStateAsync(worktreeRecord(directory), {
      timeoutMs: 250,
      run: fakeAsyncGit({
        branch: "orca/test",
        ancestor: true,
        commitsAhead: 3,
        status: " M a.txt\n?? b.txt\n",
      }),
    })
    expect(dirty?.uncommitted).toBe(2)
  })

  test("withholds commits ahead on a branch mismatch but still reads status", async () => {
    const state = await readWorktreeStateAsync(worktreeRecord(newScratch()), {
      timeoutMs: 250,
      run: fakeAsyncGit({ branch: "other", ancestor: true, commitsAhead: 5 }),
    })
    expect(state?.branchMatches).toBe(false)
    expect(state?.baseAncestor).toBe(true)
    expect(state?.commitsAhead).toBeUndefined()
    expect(state?.uncommitted).toBe(0)
  })

  test("withholds commits ahead when the recorded base is not an ancestor", async () => {
    const state = await readWorktreeStateAsync(worktreeRecord(newScratch()), {
      timeoutMs: 250,
      run: fakeAsyncGit({
        branch: "orca/test",
        ancestor: false,
        commitsAhead: 4,
        status: " M x.txt\n",
      }),
    })
    expect(state?.baseAncestor).toBe(false)
    expect(state?.branchMatches).toBe(true)
    expect(state?.commitsAhead).toBeUndefined()
    expect(state?.uncommitted).toBe(1)
  })

  test("resolves undefined for a missing directory without running git", async () => {
    const missing = join("/var/tmp", `orca-missing-${process.pid}-${Date.now()}`)
    let called = false
    const state = await readWorktreeStateAsync(worktreeRecord(missing), {
      timeoutMs: 250,
      run: async () => {
        called = true
        return ""
      },
    })
    expect(state).toBeUndefined()
    expect(called).toBe(false)
  })

  test("resolves undefined within the cap when the runner hangs", async () => {
    const started = Date.now()
    const state = await readWorktreeStateAsync(worktreeRecord(newScratch()), {
      timeoutMs: 50,
      run: () => new Promise<string>(() => {}),
    })
    expect(state).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("never throws when every git read fails", async () => {
    const state = await readWorktreeStateAsync(worktreeRecord(newScratch()), {
      timeoutMs: 250,
      run: async () => {
        throw new Error("git exploded")
      },
    })
    expect(state).toBeUndefined()
  })
})

describe("async worktree state reader against a real repository", () => {
  let scratch = ""
  let directory = ""
  let baseHead = ""
  const branch = "orca/async-reader"

  beforeAll(() => {
    scratch = mkdtempSync(join("/var/tmp", "orca-mission-wt-async-"))
    directory = join(scratch, "repo")
    mkdirSync(directory)
    git(["init", "-b", "main", directory], scratch)
    writeFileSync(join(directory, "README.md"), "base\n")
    git(["add", "."], directory)
    commit(directory, "init")
    baseHead = git(["rev-parse", "HEAD"], directory)
    git(["switch", "-c", branch], directory)
    writeFileSync(join(directory, "work.txt"), "done\n")
    git(["add", "work.txt"], directory)
    commit(directory, "mission work")
  })

  afterAll(() => {
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of the test's own scratch repository.
    }
  })

  function record(): MissionWorktree {
    return { directory, branch, baseHead }
  }

  test("counts commits ahead and reports a clean tree", async () => {
    const state = await readWorktreeStateAsync(record(), { timeoutMs: 5_000 })
    expect(state).toMatchObject({
      commitsAhead: 1,
      uncommitted: 0,
      currentBranch: branch,
      branchMatches: true,
      baseAncestor: true,
    })
  })

  test("reports uncommitted work and agrees with the synchronous reader", async () => {
    const loose = join(directory, "loose.txt")
    writeFileSync(loose, "not committed\n")
    try {
      const asyncState = await readWorktreeStateAsync(record(), { timeoutMs: 5_000 })
      const syncState = readWorktreeState(record())
      expect(asyncState?.commitsAhead).toBe(1)
      expect(asyncState?.uncommitted).toBe(1)
      expect(asyncState?.commitsAhead).toBe(syncState.commitsAhead)
      expect(asyncState?.uncommitted).toBe(syncState.uncommitted)
      expect(asyncState?.branchMatches).toBe(syncState.branchMatches)
      expect(asyncState?.baseAncestor).toBe(syncState.baseAncestor)
      expect(asyncState?.currentBranch).toBe(syncState.currentBranch)
    } finally {
      rmSync(loose, { force: true })
    }
  })

  test("does not move HEAD or change the worktree while reading", async () => {
    const headBefore = git(["rev-parse", "HEAD"], directory)
    const statusBefore = git(["--no-optional-locks", "status", "--porcelain"], directory)
    await readWorktreeStateAsync(record(), { timeoutMs: 5_000 })
    expect(git(["rev-parse", "HEAD"], directory)).toBe(headBefore)
    expect(git(["symbolic-ref", "--short", "HEAD"], directory)).toBe(branch)
    expect(git(["--no-optional-locks", "status", "--porcelain"], directory)).toBe(statusBefore)
  })
})
