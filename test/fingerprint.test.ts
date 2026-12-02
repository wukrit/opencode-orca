import { describe, expect, test } from "bun:test"
import type { OrcaContext } from "../src/orca/context.ts"
import {
  currentTreeFingerprint,
  DISPLAY_FINGERPRINT_TTL_MS,
  displayTreeFingerprint,
  needsCurrentFingerprint,
  treeFingerprint,
} from "../src/orca/verify.ts"
import type { Run } from "../src/orca/types.ts"

interface StatusEntry {
  file: string
  status?: string
}

interface DiffEntry {
  file: string
  patch: string
  additions?: number
  deletions?: number
  status?: string
}

const STATUS: StatusEntry[] = [{ file: "src/a.ts", status: "modified" }]
const DIFF: DiffEntry[] = [
  { file: "src/a.ts", patch: "@@ a @@\n+old", additions: 1, deletions: 0, status: "modified" },
]
const CHANGED: DiffEntry[] = [
  { file: "src/a.ts", patch: "@@ a @@\n+new", additions: 1, deletions: 0, status: "modified" },
]

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeContext(delayMs = 0) {
  let status: StatusEntry[] = STATUS
  let diff: DiffEntry[] = DIFF
  const calls = { status: 0, diff: 0 }

  const pause = () => sleep(delayMs)
  const vcs = {
    status: async () => {
      calls.status += 1
      await pause()
      return status
    },
    diff: async () => {
      calls.diff += 1
      await pause()
      return diff
    },
  }

  return {
    ctx: { vcs } as unknown as OrcaContext,
    calls,
    setTree(nextStatus: StatusEntry[], nextDiff: DiffEntry[]) {
      status = nextStatus
      diff = nextDiff
    },
  }
}

/**
 * A context whose first status/diff pass hangs until the test releases it,
 * while later passes are healthy. It records any abort signal the display
 * accessor passes down.
 */
function makeHungContext() {
  let status: StatusEntry[] = STATUS
  let diff: DiffEntry[] = DIFF
  const calls = { status: 0, diff: 0 }
  const signals: Array<AbortSignal | undefined> = []
  const hungStatus = deferred<StatusEntry[]>()
  const hungDiff = deferred<DiffEntry[]>()

  const vcs = {
    status: async (_input?: unknown, request?: { signal?: AbortSignal }) => {
      calls.status += 1
      signals.push(request?.signal)
      if (calls.status === 1) return hungStatus.promise
      return status
    },
    diff: async (_input?: unknown, request?: { signal?: AbortSignal }) => {
      calls.diff += 1
      signals.push(request?.signal)
      if (calls.diff === 1) return hungDiff.promise
      return diff
    },
  }

  return {
    ctx: { vcs } as unknown as OrcaContext,
    calls,
    signals,
    setTree(nextStatus: StatusEntry[], nextDiff: DiffEntry[]) {
      status = nextStatus
      diff = nextDiff
    },
    releaseHung(nextStatus: StatusEntry[], nextDiff: DiffEntry[]) {
      hungStatus.resolve(nextStatus)
      hungDiff.resolve(nextDiff)
    },
  }
}

function run(id: string, withVerdict: boolean): Run {
  return {
    id,
    rootSessionID: "ses_root",
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    orders: [
      {
        id: "W1",
        goal: "change a",
        files: ["src/a.ts"],
        acceptance: ["bun test"],
        agent: "orca-general",
        prompt: "Change a.",
        stage: withVerdict ? "verified" : "returned",
        createdAt: 1,
        ...(withVerdict
          ? {
              verify: {
                verdict: "verified" as const,
                reasons: [],
                checks: [],
                attributed: ["src/a.ts"],
                unattributed: [],
                fingerprint: "old",
                at: 2,
              },
            }
          : {}),
      },
    ],
    decisions: [],
    notified: {},
  }
}

describe("needsCurrentFingerprint", () => {
  test("is false when no run carries a stored verdict", () => {
    expect(needsCurrentFingerprint([])).toBe(false)
    expect(needsCurrentFingerprint([run("run_1", false), run("run_2", false)])).toBe(false)
  })

  test("is true when any order carries a stored verdict", () => {
    expect(needsCurrentFingerprint([run("run_1", false), run("run_2", true)])).toBe(true)
  })
})

describe("display tree fingerprint", () => {
  test("reads the tree and returns the same fingerprint verification stores", async () => {
    const harness = makeContext()

    const fingerprint = await displayTreeFingerprint(harness.ctx, { now: 0 })

    expect(fingerprint).toBe(treeFingerprint(STATUS, DIFF))
    expect(harness.calls).toEqual({ status: 1, diff: 1 })
  })

  test("single-flights concurrent display reads into one VCS pass", async () => {
    const harness = makeContext(5)

    const [first, second] = await Promise.all([
      displayTreeFingerprint(harness.ctx, { now: 0 }),
      displayTreeFingerprint(harness.ctx, { now: 0 }),
    ])

    expect(first).toBe(second)
    expect(harness.calls).toEqual({ status: 1, diff: 1 })
  })

  test("reuses an in-flight read even past the TTL, as a doctor retry needs", async () => {
    const harness = makeContext(5)

    const first = displayTreeFingerprint(harness.ctx, { now: 0 })
    // A retry arrives after the cache window but while the first read runs.
    const retry = displayTreeFingerprint(harness.ctx, {
      now: DISPLAY_FINGERPRINT_TTL_MS,
    })
    const [one, two] = await Promise.all([first, retry])

    expect(two).toBe(one)
    expect(harness.calls).toEqual({ status: 1, diff: 1 })
  })

  test("bounds hung display callers, aborts the host read, and throttles retries", async () => {
    const harness = makeHungContext()

    const settled = Promise.all([
      displayTreeFingerprint(harness.ctx, { now: 0, timeoutMs: 10 }),
      displayTreeFingerprint(harness.ctx, { now: 0, timeoutMs: 10 }),
    ])
    const result = await Promise.race([
      settled,
      sleep(1_000).then(() => "hung" as const),
    ])

    expect(result).not.toBe("hung")
    expect(result).toEqual([undefined, undefined])
    expect(harness.calls).toEqual({ status: 1, diff: 1 })
    expect(harness.signals).toHaveLength(2)
    expect(harness.signals.every((signal) => signal?.aborted === true)).toBe(true)

    // A retry inside the negative-cache window reuses the unavailable result
    // instead of starting another hung read.
    await displayTreeFingerprint(harness.ctx, { now: 0, timeoutMs: 10 })
    expect(harness.calls).toEqual({ status: 1, diff: 1 })
  })

  test("recovers after the cooldown and a late hung read cannot poison the cache", async () => {
    const harness = makeHungContext()

    const unavailable = await displayTreeFingerprint(harness.ctx, {
      now: 0,
      timeoutMs: 10,
    })
    expect(unavailable).toBeUndefined()
    expect(harness.calls).toEqual({ status: 1, diff: 1 })

    // After the negative-cache window a healthy VCS recovers the display.
    const recovered = await displayTreeFingerprint(harness.ctx, {
      now: DISPLAY_FINGERPRINT_TTL_MS,
      timeoutMs: 10,
    })
    expect(recovered).toBe(treeFingerprint(STATUS, DIFF))
    expect(harness.calls).toEqual({ status: 2, diff: 2 })

    // Release the abandoned first read with a different tree. Its late value
    // describes an older moment and must not overwrite the recovered cache.
    harness.releaseHung(STATUS, CHANGED)
    await sleep(5)

    const cached = await displayTreeFingerprint(harness.ctx, {
      now: DISPLAY_FINGERPRINT_TTL_MS + 1,
      timeoutMs: 10,
    })
    expect(cached).toBe(treeFingerprint(STATUS, DIFF))
    expect(harness.calls).toEqual({ status: 2, diff: 2 })
  })

  test("reuses a completed value inside the TTL and refreshes at its boundary", async () => {
    const harness = makeContext()

    await displayTreeFingerprint(harness.ctx, { now: 0 })
    await displayTreeFingerprint(harness.ctx, {
      now: DISPLAY_FINGERPRINT_TTL_MS - 1,
    })
    expect(harness.calls).toEqual({ status: 1, diff: 1 })

    await displayTreeFingerprint(harness.ctx, { now: DISPLAY_FINGERPRINT_TTL_MS })
    expect(harness.calls).toEqual({ status: 2, diff: 2 })
  })

  test("keeps the cache per context", async () => {
    const first = makeContext()
    const second = makeContext()

    await displayTreeFingerprint(first.ctx, { now: 0 })
    await displayTreeFingerprint(second.ctx, { now: 0 })

    expect(first.calls).toEqual({ status: 1, diff: 1 })
    expect(second.calls).toEqual({ status: 1, diff: 1 })
  })

  test("does not feed a cached display value into fresh verification reads", async () => {
    const harness = makeContext()
    const cached = await displayTreeFingerprint(harness.ctx, { now: 0 })

    harness.setTree(STATUS, CHANGED)
    const fresh = await currentTreeFingerprint(harness.ctx)

    expect(cached).toBe(treeFingerprint(STATUS, DIFF))
    expect(fresh).toBe(treeFingerprint(STATUS, CHANGED))
    expect(fresh).not.toBe(cached)
    expect(harness.calls).toEqual({ status: 2, diff: 2 })
  })
})
