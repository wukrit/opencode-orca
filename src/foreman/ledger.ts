/**
 * Durable run ledger for Foreman.
 *
 * Storage layout (all values are plain JSON):
 *   foreman/run/<runID>              the full Run
 *   foreman/active/<rootSessionID>   the run ID currently shown for that root
 *   foreman/index/<rootSessionID>    run IDs, newest first
 *
 * Writes are serialized per run so two concurrent tool calls cannot lose an
 * update. Every mutation bumps `revision`; `onChange` is best-effort only and
 * must never break a write.
 */

import { randomUUID } from "node:crypto"
import type {
  CreateRunInput,
  Decision,
  LedgerStore,
  Order,
  Run,
  Stage,
  StorageLike,
} from "./types.ts"

const RUN_PREFIX = "foreman/run/"
const ACTIVE_PREFIX = "foreman/active/"
const INDEX_PREFIX = "foreman/index/"

const MAX_RETAINED_RUNS = 10

/** Stages that mean a run still has work owed, so pruning must never drop it. */
const OPEN_STAGES: ReadonlySet<Stage> = new Set<Stage>([
  "queued",
  "running",
  "returned",
  "needs-input",
  "verifying",
])

function runKey(runID: string): string {
  return `${RUN_PREFIX}${runID}`
}

function activeKey(rootSessionID: string): string {
  return `${ACTIVE_PREFIX}${rootSessionID}`
}

function indexKey(rootSessionID: string): string {
  return `${INDEX_PREFIX}${rootSessionID}`
}

function randomSuffix(): string {
  return randomUUID().replace(/-/g, "").toLowerCase()
}

function runID(): string {
  return `run_${randomSuffix().slice(0, 12)}`
}

function decisionID(): string {
  return `d_${randomSuffix().slice(0, 12)}`
}

/** True when a run still owns work in one of the open stages. */
function isOpen(run: Run): boolean {
  return run.orders.some((order) => OPEN_STAGES.has(order.stage))
}

export class StorageLedger implements LedgerStore {
  private readonly storage: StorageLike
  private readonly onChange?: (run: Run) => void
  /** Tail of the write queue for each run, so mutations apply in order. */
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(storage: StorageLike, onChange?: (run: Run) => void) {
    this.storage = storage
    this.onChange = onChange
  }

  async create(input: CreateRunInput): Promise<Run> {
    const now = Date.now()
    const run: Run = {
      id: runID(),
      rootSessionID: input.rootSessionID,
      createdAt: now,
      updatedAt: now,
      revision: 0,
      baseline: input.baseline ? structuredClone(input.baseline) : undefined,
      orders: input.orders.map((order) => ({
        ...structuredClone(order),
        stage: "queued",
        createdAt: now,
      })),
      decisions: [],
      notified: {},
    }

    await this.writeRun(run)

    await this.storage.set(activeKey(run.rootSessionID), run.id)

    const index = await this.readIndex(run.rootSessionID)
    const next = [run.id, ...index.filter((id) => id !== run.id)]
    await this.writeIndex(run.rootSessionID, next)

    this.emit(run)
    return run
  }

  async get(id: string): Promise<Run | undefined> {
    const value = await this.read<Run>(runKey(id))
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    if (typeof value.id !== "string" || !Array.isArray(value.orders)) return undefined
    return value
  }

  async active(rootSessionID: string): Promise<Run | undefined> {
    const id = await this.readActiveID(rootSessionID)
    if (!id) return undefined
    return this.get(id)
  }

  async list(rootSessionID: string): Promise<Run[]> {
    const index = await this.readIndex(rootSessionID)
    const runs: Run[] = []
    for (const id of index) {
      const run = await this.get(id)
      if (run) runs.push(run)
    }
    return runs.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async update(id: string, mutate: (run: Run) => void): Promise<Run | undefined> {
    return this.enqueue(id, async () => {
      const current = await this.get(id)
      if (!current) return undefined

      const next = structuredClone(current)
      mutate(next)
      next.updatedAt = Date.now()
      next.revision = current.revision + 1

      await this.writeRun(next)
      this.emit(next)
      return next
    })
  }

  async setOrder(id: string, orderID: string, patch: Partial<Order>): Promise<Run | undefined> {
    return this.update(id, (run) => {
      const order = run.orders.find((candidate) => candidate.id === orderID)
      if (!order) return
      Object.assign(order, patch)
    })
  }

  async setStage(
    id: string,
    orderID: string,
    stage: Stage,
    patch?: Partial<Order>,
  ): Promise<Run | undefined> {
    return this.update(id, (run) => {
      const order = run.orders.find((candidate) => candidate.id === orderID)
      if (!order) return

      if (patch) Object.assign(order, patch)
      order.stage = stage

      const now = Date.now()
      if (stage === "running" && order.startedAt === undefined) order.startedAt = now
      if (
        (stage === "returned" || stage === "needs-input") &&
        order.returnedAt === undefined
      ) {
        order.returnedAt = now
      }
    })
  }

  async addDecision(
    id: string,
    decision: Omit<Decision, "id" | "at" | "status">,
  ): Promise<Run | undefined> {
    return this.update(id, (run) => {
      run.decisions.push({
        id: decisionID(),
        at: Date.now(),
        status: "open",
        ...structuredClone(decision),
      })
    })
  }

  async answerDecision(
    id: string,
    decisionIDToAnswer: string,
    answer: string,
  ): Promise<Run | undefined> {
    return this.update(id, (run) => {
      const decision = run.decisions.find((candidate) => candidate.id === decisionIDToAnswer)
      if (!decision) return
      decision.status = "answered"
      decision.answer = answer
    })
  }

  async markNotified(id: string, key: string): Promise<boolean> {
    return this.enqueue(id, async () => {
      const run = await this.get(id)
      if (!run) return false
      if (run.notified[key]) return false

      run.notified[key] = true
      await this.writeRun(run)
      return true
    })
  }

  async prune(rootSessionID: string): Promise<void> {
    const active = await this.readActiveID(rootSessionID)
    const index = await this.readIndex(rootSessionID)

    const runs: Run[] = []
    for (const id of index) {
      const run = await this.get(id)
      if (run) runs.push(run)
    }

    const recent = runs
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_RETAINED_RUNS)
      .map((run) => run.id)

    const kept = new Set<string>(recent)
    if (typeof active === "string") kept.add(active)

    const removed: string[] = []
    const nextIndex: string[] = []

    for (const run of runs) {
      const prunable = !kept.has(run.id) && !isOpen(run)
      if (prunable) {
        removed.push(run.id)
      } else {
        nextIndex.push(run.id)
      }
    }

    for (const id of removed) {
      await this.storage.remove(runKey(id))
    }

    if (removed.length > 0) {
      await this.writeIndex(rootSessionID, [...new Set(nextIndex)])
    }
  }

  private enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const next = previous.then(task, task)
    // Keep the tail settled so one failed write cannot poison the queue.
    this.queues.set(
      id,
      next.catch(() => undefined),
    )
    return next
  }

  private async read<T>(key: string): Promise<T | undefined> {
    const raw = await this.storage.get(key)
    if (raw === undefined || raw === null) return undefined

    if (typeof raw === "string") {
      try {
        return JSON.parse(raw) as T
      } catch {
        return undefined
      }
    }

    return raw as T
  }

  /**
   * Active keys hold a bare run ID. Storage hands back a plain string, but a
   * string that happens to be JSON-quoted is tolerated too.
   */
  private async readActiveID(rootSessionID: string): Promise<string | undefined> {
    const raw = await this.storage.get(activeKey(rootSessionID))
    if (typeof raw !== "string" || raw.length === 0) return undefined

    try {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed === "string") return parsed
      if (parsed === null || typeof parsed !== "object") return raw
    } catch {
      return raw
    }

    return raw
  }

  private async readIndex(rootSessionID: string): Promise<string[]> {
    const value = await this.read<unknown>(indexKey(rootSessionID))
    if (!Array.isArray(value)) return []
    return [...new Set(value.filter((id): id is string => typeof id === "string"))]
  }

  private async writeRun(run: Run): Promise<void> {
    await this.storage.set(runKey(run.id), toJson(run))
  }

  private async writeIndex(rootSessionID: string, ids: string[]): Promise<void> {
    await this.storage.set(indexKey(rootSessionID), [...new Set(ids)])
  }

  private emit(run: Run): void {
    if (!this.onChange) return
    try {
      this.onChange(run)
    } catch (error) {
      console.error("[foreman] ledger onChange failed", error)
    }
  }
}

/** Ensure only JSON-safe values reach storage. */
function toJson(run: Run): unknown {
  return JSON.parse(JSON.stringify(run)) as unknown
}
