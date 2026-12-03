/**
 * Durable run ledger for Orca.
 *
 * Storage layout (all values are plain JSON):
 *   orca/run/<runID>              the full Run
 *   orca/active/<rootSessionID>   the run ID currently shown for that root
 *   orca/index/<rootSessionID>    run IDs, newest first
 *   orca/child/<childSessionID>   { runID, orderID } that owns the child
 *   orca/panel/<rootSessionID>    derived open/recent metadata for the Run panel
 *
 * Writes are serialized per run so two concurrent tool calls cannot lose an
 * update, and create/index/prune/panel-metadata are serialized per root so two
 * concurrent dispatches cannot overwrite each other's run IDs. Every applied
 * mutation bumps `revision`; a mutation that leaves the run unchanged writes
 * nothing and emits nothing. `onChange` is best-effort only and must never
 * break a write.
 *
 * Storage offers no transaction, so multi-key writes are ordered and
 * compensated rather than assumed atomic. A create writes its child bindings,
 * then the run key, then the index, then the active pointer. Every crash
 * prefix therefore keeps a valid previous active pointer: `active` is only
 * replaced by a run that already exists, and the index never names a missing
 * run. A run that landed before the index/active writes is still discoverable
 * because `listOpen` scans run keys, so startup reconciliation can recover it;
 * a child entry written before its run is inert because `findByChild` requires
 * the run and its ownership. A rejected create rolls its own keys back and
 * restores the previous index and active pointer. An update writes new child
 * bindings before its run key. Compensation is best-effort: if storage keeps
 * failing, a landed run is kept visible for startup reconciliation. There is
 * no atomic commit across keys.
 */

import { createHash, randomUUID } from "node:crypto"
import type {
  CreateRunInput,
  Decision,
  LedgerStore,
  Order,
  Run,
  Stage,
  StorageLike,
  TokenBreakdown,
} from "./types.ts"
import { isReviewedOrder } from "./report-only.ts"
import { sessionCost } from "./usage.ts"

const RUN_PREFIX = "orca/run/"
const ACTIVE_PREFIX = "orca/active/"
const INDEX_PREFIX = "orca/index/"
const CHILD_PREFIX = "orca/child/"
const PANEL_PREFIX = "orca/panel/"

const MAX_RETAINED_RUNS = 10
/**
 * Closed runs the Run panel reads beyond the open/unsettled ones. This bounds
 * the panel's history slice; `list` still returns the full history.
 */
export const PANEL_HISTORY_LIMIT = 10
/** Version of the derived per-root panel index; a mismatch triggers a rebuild. */
const PANEL_INDEX_VERSION = 1
let warnedNoScan = false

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

function childKey(childSessionID: string): string {
  return `${CHILD_PREFIX}${childSessionID}`
}

function panelKey(rootSessionID: string): string {
  return `${PANEL_PREFIX}${rootSessionID}`
}

/** What a child index entry records: the run and order that spawned the child. */
interface ChildRef {
  runID: string
  orderID: string
}

/** A child binding that belongs in the durable child index. */
interface ChildBinding {
  childSessionID: string
  orderID: string
}

/**
 * One run the panel may need to read without opening every run body: whether
 * it is open and how recently it changed. Entries are the open runs plus a
 * bounded settled slice, never the full history.
 */
interface PanelEntry {
  id: string
  updatedAt: number
  open: boolean
}

/**
 * Derived per-root panel metadata. `indexHash` fingerprints the root index the
 * metadata was built from; a mismatch means a create/prune was interrupted or
 * an older build wrote the root, so the next read rebuilds it once.
 */
interface PanelIndex {
  version: number
  /** Fingerprint of the root index this metadata was built from. */
  indexHash: string
  entries: PanelEntry[]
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

/**
 * True when a run still owes work: an order sits in an open stage, or a
 * decision is still waiting for an answer.
 */
function isOpen(run: Run): boolean {
  // A reviewed report-only order keeps the `returned` done stage (it is never
  // labelled `verified`), but it no longer owes work.
  if (run.orders.some((order) => OPEN_STAGES.has(order.stage) && !isReviewedOrder(order))) {
    return true
  }
  return (run.decisions ?? []).some((decision) => decision.status === "open")
}

/**
 * The shared ledger contract plus the derived, bounded Run-panel read. Kept
 * here so drivers that only need the persisted ledger do not depend on a
 * panel-specific method; `StorageLedger` is the concrete implementation.
 */
export interface PanelLedgerStore extends LedgerStore {
  listForPanel(rootSessionID: string): Promise<Run[]>
}

/** Most run bodies a default `listForStatus` / `orca_status` read may open. */
export const STATUS_RUN_LIMIT = 20

/**
 * Hard ceiling for an opt-in status read. Default calls stay at
 * `STATUS_RUN_LIMIT`; a caller that explicitly raises `maxLimit` (the active
 * mission read) may page up to this many bodies. Kept equal to the status
 * total run budget so one read can never open more than the advertised total.
 */
export const STATUS_RUN_HARD_CAP = 60

/**
 * Bounded paging for a status read. Both fields are opt-in: omitting them keeps
 * the historical `1..STATUS_RUN_LIMIT` clamp, so timeline and legacy callers
 * are unchanged.
 */
export interface StatusReadPageOptions {
  /**
   * Candidates to skip, in the stable active, open-metadata, index order.
   * Defaults to 0. Paging with `offset` is gap-free and duplicate-free because
   * every page is a plain slice of the same candidate list.
   */
  offset?: number
  /**
   * Raise this read's ceiling above `STATUS_RUN_LIMIT`, up to
   * `STATUS_RUN_HARD_CAP`. Values below 1 clamp to 1; non-finite values fall
   * back to the default clamp rather than opening an unbounded read.
   */
  maxLimit?: number
}

/**
 * The bounded, read-only snapshot `orca_status` renders.
 *
 * `runs` contains at most the per-page limit; `indexedRuns` is the exact
 * root-index length, so a caller can say "showing N of M" without reading the
 * omitted bodies. `truncated` is true when candidates remain after this page
 * (not merely when earlier pages exist). `unreadable` counts candidates on this
 * page that were missing, malformed, or owned by another root; those are never
 * returned as this root's work and must be summed when pages are merged.
 */
export interface StatusLedgerSnapshot {
  runs: Run[]
  indexedRuns: number
  truncated: boolean
  unreadable: number
  activeID?: string
}

/**
 * Read-only status access. Kept separate from `LedgerStore` so write-only
 * callers and tests do not have to implement a panel/status read they never
 * use. Implementations must not rebuild or write derived indexes.
 */
export interface StatusLedgerStore extends LedgerStore {
  listForStatus(
    rootSessionID: string,
    limit?: number,
    options?: StatusReadPageOptions,
  ): Promise<StatusLedgerSnapshot>
}

export class StorageLedger implements PanelLedgerStore {
  private readonly storage: StorageLike
  private readonly onChange?: (run: Run) => void
  /** Tail of the write queue for each run, so mutations apply in order. */
  private readonly queues = new Map<string, Promise<unknown>>()
  /**
   * Tail of the queue for each root. Covers create, active/index mutation and
   * prune, which touch state shared by every run of the root.
   */
  private readonly rootQueues = new Map<string, Promise<unknown>>()

  constructor(storage: StorageLike, onChange?: (run: Run) => void) {
    this.storage = storage
    this.onChange = onChange
  }

  async create(input: CreateRunInput): Promise<Run> {
    // Serialized per root: the whole child-index / run / index / active write
    // sequence is one critical section, so concurrent creates cannot drop
    // each other from the index and the last create wins active.
    return this.enqueueRoot(input.rootSessionID, async () => {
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
        ...(input.fanout === true ? { fanout: true } : {}),
      }

      const previousIndex = await this.readIndex(run.rootSessionID)
      const previousActive = await this.readActiveID(run.rootSessionID)
      const nextIndex = [run.id, ...previousIndex.filter((id) => id !== run.id)]
      const prebound: ChildBinding[] = run.orders
        .filter((order) => Boolean(order.childSessionID))
        .map((order) => ({
          childSessionID: order.childSessionID as string,
          orderID: order.id,
        }))
      const written: ChildBinding[] = []

      try {
        // Storage has no transaction. Order the writes so no crash prefix can
        // leave `active` (or the index) naming a run that does not exist:
        //
        //   1. child bindings  inert until the run exists; `findByChild`
        //                      requires the run and its ownership
        //   2. run key         from here on the run exists and is open, so
        //                      `listOpen` can recover it on restart
        //   3. index           the run is now listed as well as recoverable
        //   4. active pointer  only now may the new run take over
        //
        // A crash between (2) and (3) leaves an unindexed open run, which
        // startup reconciliation finds with `listOpen`. A crash before (2)
        // leaves only inert child entries. The previous active run is never
        // lost because its pointer is the last key replaced. Compensation
        // below handles rejected writes; there is no atomic commit across
        // keys.
        for (const binding of prebound) {
          // Record each binding before the write: a write that lands and then
          // rejects must still be compensated.
          written.push(binding)
          await this.writeChildRef(binding.childSessionID, run.id, binding.orderID)
        }

        // Publish the new open run in the panel metadata before the run key is
        // written. A refresh after the create then reads a bounded set, and if
        // the create is interrupted the index mismatch triggers a rebuild.
        await this.writePanelRun(
          run.rootSessionID,
          run,
          indexHash(previousIndex),
          indexHash(nextIndex),
        )

        await this.writeRun(run)
        await this.writeIndex(run.rootSessionID, nextIndex)
        await this.storage.set(activeKey(run.rootSessionID), run.id)
      } catch (error) {
        await this.compensateCreate(run, previousIndex, previousActive, written)
        throw error
      }

      this.emit(run)
      return run
    })
  }

  async get(id: string): Promise<Run | undefined> {
    const value = await this.read<Run>(runKey(id))
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    if (typeof value.id !== "string" || !Array.isArray(value.orders)) return undefined
    return normalizeRun(value)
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

  /**
   * The bounded history the Run panel shows: every run that still owes work or
   * waits on a decision, the active run, and the most recent
   * `PANEL_HISTORY_LIMIT` settled runs. Reading the metadata is cheap; only the
   * selected run bodies are read, so repeated refreshes do not scan the whole
   * history. Nothing is deleted and `list` keeps returning everything.
   *
   * The metadata is derived. A missing, old, or index-mismatched value is
   * rebuilt once from the indexed runs, which is also the legacy fallback for
   * roots that predate this key.
   */
  async listForPanel(rootSessionID: string): Promise<Run[]> {
    const snapshot = await this.enqueueRoot<{
      index: PanelIndex
      activeID?: string
      prefetched?: Map<string, Run>
    }>(rootSessionID, async () => {
      const ids = await this.readIndex(rootSessionID)
      const activeID = await this.readActiveID(rootSessionID)
      const stored = await this.readPanelIndex(rootSessionID)
      if (stored && stored.indexHash === indexHash(ids)) return { index: stored, activeID }

      // One-time fallback: legacy storage has no panel metadata, and recovery
      // from an interrupted create/prune sees an id mismatch. Read every
      // indexed body once, then keep the rebuilt metadata for later refreshes.
      const runs: Run[] = []
      for (const id of ids) {
        const run = await this.get(id)
        if (run) runs.push(run)
      }
      const index = panelIndexFromRuns(ids, runs)
      try {
        await this.writePanelIndex(rootSessionID, index)
      } catch (error) {
        console.warn("[orca] failed to rebuild the panel index", error)
      }
      return { index, activeID, prefetched: new Map(runs.map((run) => [run.id, run])) }
    })

    const wanted = new Set<string>()
    for (const entry of snapshot.index.entries) wanted.add(entry.id)
    if (snapshot.activeID !== undefined) wanted.add(snapshot.activeID)

    const runs: Run[] = []
    for (const id of wanted) {
      const cached = snapshot.prefetched?.get(id)
      if (cached) {
        runs.push(cached)
        continue
      }
      const run = await this.get(id)
      if (run) runs.push(run)
    }

    return selectPanelRuns(runs, snapshot.activeID)
  }

  /**
   * A strictly read-only, bounded snapshot for `orca_status`.
   *
   * The read never rebuilds the panel index and never writes any key. It reads
   * the root index and active pointer, then uses existing panel metadata (when
   * present and valid) only to prefer open runs inside the indexed set. That
   * keeps legacy roots working: without metadata, the newest indexed runs plus
   * the active run are the bounded fallback. At most `limit` run bodies are
   * opened, and every body is checked against the requested root before it can
   * enter the result, so a corrupt index or active pointer cannot expose
   * another session's run.
   *
   * A default call clamps to `1..STATUS_RUN_LIMIT`. Passing
   * `options.maxLimit` opts into a larger ceiling (hard-capped at
   * `STATUS_RUN_HARD_CAP`), and `options.offset` reads a later page of the same
   * stable candidate order. Both are read-only and bounded.
   */
  async listForStatus(
    rootSessionID: string,
    limit = STATUS_RUN_LIMIT,
    options: StatusReadPageOptions = {},
  ): Promise<StatusLedgerSnapshot> {
    const ceiling =
      options.maxLimit === undefined
        ? STATUS_RUN_LIMIT
        : Math.max(
            1,
            Math.min(
              STATUS_RUN_HARD_CAP,
              Number.isFinite(options.maxLimit) ? Math.floor(options.maxLimit) : STATUS_RUN_LIMIT,
            ),
          )
    const bounded = Math.max(
      1,
      Math.min(ceiling, Number.isFinite(limit) ? Math.floor(limit) : STATUS_RUN_LIMIT),
    )
    const offset =
      options.offset === undefined
        ? 0
        : Math.max(0, Number.isFinite(options.offset) ? Math.floor(options.offset) : 0)
    const ids = await this.readIndex(rootSessionID)
    const activeID = await this.readActiveID(rootSessionID)
    // Read-only: an invalid or legacy value is simply ignored, never rebuilt.
    const panel = await this.readPanelIndex(rootSessionID)

    const candidates: string[] = []
    const seen = new Set<string>()
    const add = (id: string | undefined): void => {
      if (id === undefined || id.length === 0 || seen.has(id)) return
      seen.add(id)
      candidates.push(id)
    }

    // The active run is the current panel selection and stays visible even when
    // it is older than the bounded newest slice.
    add(activeID)
    if (panel) {
      const indexed = new Set(ids)
      for (const entry of panel.entries) {
        // A stale metadata id that is no longer indexed must not be opened.
        if (entry.open && indexed.has(entry.id)) add(entry.id)
      }
    }
    for (const id of ids) add(id)

    const truncated = candidates.length > offset + bounded
    const runs: Run[] = []
    let unreadable = 0
    for (const id of candidates.slice(offset, offset + bounded)) {
      const run = await this.get(id)
      if (!run || run.rootSessionID !== rootSessionID) {
        // Missing, malformed, or foreign: count it, never return it.
        unreadable += 1
        continue
      }
      runs.push(run)
    }

    return {
      runs,
      indexedRuns: ids.length,
      truncated,
      unreadable,
      ...(activeID !== undefined ? { activeID } : {}),
    }
  }

  /** Read the derived panel metadata; an invalid or legacy value is ignored. */
  private async readPanelIndex(rootSessionID: string): Promise<PanelIndex | undefined> {
    return asPanelIndex(await this.read<unknown>(panelKey(rootSessionID)))
  }

  private async writePanelIndex(rootSessionID: string, index: PanelIndex): Promise<void> {
    await this.storage.set(panelKey(rootSessionID), toJson(index))
  }

  /**
   * Drop the derived metadata so the next read rebuilds it. Used when a write
   * fails: stale metadata must never be trusted to hide a newly open run.
   */
  private async invalidatePanelIndex(rootSessionID: string): Promise<void> {
    try {
      await this.storage.remove(panelKey(rootSessionID))
    } catch (error) {
      console.warn("[orca] failed to invalidate the panel index", error)
    }
  }

  /**
   * Record a run in the panel metadata. The caller holds the root queue. The
   * write only happens when the stored metadata still describes `expectedHash`;
   * otherwise a rebuild is cheaper and safer than merging into a stale cache.
   * Returns true when the metadata was written.
   */
  private async writePanelRun(
    rootSessionID: string,
    run: Run,
    expectedHash: string,
    nextHash: string = expectedHash,
  ): Promise<boolean> {
    const stored = await this.readPanelIndex(rootSessionID)
    if (!stored || stored.indexHash !== expectedHash) return false
    try {
      await this.writePanelIndex(rootSessionID, {
        version: PANEL_INDEX_VERSION,
        indexHash: nextHash,
        entries: upsertPanelEntry(stored.entries, run),
      })
      return true
    } catch (error) {
      console.warn("[orca] failed to update the panel index", error)
      await this.invalidatePanelIndex(rootSessionID)
      return false
    }
  }

  /** Remove pruned runs from the metadata while preserving the rest. */
  private async prunePanelIndex(
    rootSessionID: string,
    previousHash: string,
    nextHash: string,
    nextIds: readonly string[],
  ): Promise<void> {
    const stored = await this.readPanelIndex(rootSessionID)
    if (!stored || stored.indexHash !== previousHash) return
    const alive = new Set(nextIds)
    try {
      await this.writePanelIndex(rootSessionID, {
        version: PANEL_INDEX_VERSION,
        indexHash: nextHash,
        entries: stored.entries.filter((entry) => alive.has(entry.id)),
      })
    } catch (error) {
      console.warn("[orca] failed to prune the panel index", error)
      await this.invalidatePanelIndex(rootSessionID)
    }
  }

  /**
   * Mark a run open before its body is written. Returns true when the metadata
   * was written; on any failure the metadata is invalidated so the next read
   * rebuilds rather than trusting a cache that could hide open work.
   */
  private async markPanelRun(rootSessionID: string, run: Run): Promise<boolean> {
    try {
      return await this.enqueueRoot(rootSessionID, async () => {
        const ids = await this.readIndex(rootSessionID)
        return this.writePanelRun(rootSessionID, run, indexHash(ids))
      })
    } catch (error) {
      console.warn("[orca] failed to mark open work in the panel index", error)
      await this.invalidatePanelIndex(rootSessionID)
      return false
    }
  }

  /** Refresh a run's timestamp/open flag after its body was written. */
  private async syncPanelRun(rootSessionID: string, run: Run): Promise<void> {
    try {
      await this.enqueueRoot(rootSessionID, async () => {
        const ids = await this.readIndex(rootSessionID)
        await this.writePanelRun(rootSessionID, run, indexHash(ids))
      })
    } catch (error) {
      console.warn("[orca] failed to sync the panel index", error)
      await this.invalidatePanelIndex(rootSessionID)
    }
  }

  /** The run and order that own a child session, via the durable child index. */
  async findByChild(
    childSessionID: string,
  ): Promise<{ run: Run; order: Order } | undefined> {
    const ref = await this.read<ChildRef>(childKey(childSessionID))
    if (
      !ref ||
      typeof ref !== "object" ||
      typeof ref.runID !== "string" ||
      typeof ref.orderID !== "string"
    ) {
      return undefined
    }

    const run = await this.get(ref.runID)
    if (!run) return undefined
    const order = run.orders.find((candidate) => candidate.id === ref.orderID)
    // The run is authoritative. A stale index entry (a failed remove, or a
    // write that landed before its run write) must not resolve an order that
    // no longer owns this child.
    if (!order || order.childSessionID !== childSessionID) return undefined
    return { run, order }
  }

  /**
   * Every run that still owes work, across all roots, newest first.
   * Requires a storage backend with `scan`; without it there is no durable
   * enumeration and the caller gets an empty list.
   */
  async listOpen(): Promise<Run[]> {
    if (typeof this.storage.scan !== "function") {
      if (!warnedNoScan) {
        warnedNoScan = true
        console.warn("[orca] storage.scan is unavailable; startup reconciliation is disabled")
      }
      return []
    }

    const found = new Map<string, Run>()
    let after: string | undefined

    for (;;) {
      const page = await this.storage.scan({
        prefix: RUN_PREFIX,
        limit: 200,
        ...(after !== undefined ? { after } : {}),
      })

      for (const entry of page.entries) {
        const run = asRun(entry.value)
        if (run && isOpen(run)) found.set(run.id, run)
      }

      const next = page.next
      if (next === undefined || next === after || next.length === 0) break
      after = next
    }

    return [...found.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    )
  }

  async update(id: string, mutate: (run: Run) => void): Promise<Run | undefined> {
    return this.enqueue(id, async () => {
      const current = await this.get(id)
      if (!current) return undefined

      const next = structuredClone(current)
      mutate(next)
      // A mutator that found its order missing, or reapplied values that are
      // already stored, must not create a revision or a change event. The
      // comparison runs inside the run's queue, so it sees every earlier write
      // and a real change still gets the next revision in order.
      if (runContentUnchanged(current, next)) return current
      next.updatedAt = Date.now()
      next.revision = current.revision + 1

      const previousChildren = new Map<string, string>()
      for (const order of current.orders) {
        if (order.childSessionID) previousChildren.set(order.id, order.childSessionID)
      }
      const nextChildren = new Map<string, string>()
      for (const order of next.orders) {
        if (order.childSessionID) nextChildren.set(order.id, order.childSessionID)
      }

      const added: ChildBinding[] = []
      for (const [orderID, childSessionID] of nextChildren) {
        if (previousChildren.get(orderID) !== childSessionID) {
          added.push({ childSessionID, orderID })
        }
      }

      const stillOwned = new Set(nextChildren.values())
      const removed: ChildBinding[] = []
      for (const [orderID, childSessionID] of previousChildren) {
        if (nextChildren.get(orderID) === childSessionID) continue
        if (stillOwned.has(childSessionID)) continue
        removed.push({ childSessionID, orderID })
      }

      // Bind new children before the run write. If a child-index write fails,
      // the run still says it owns no such child, so a report for it misses and
      // buffers instead of resolving to a half-applied update.
      const written: ChildBinding[] = []
      try {
        for (const binding of added) {
          // Record before writing, so an ambiguous write is compensated too.
          written.push(binding)
          await this.writeChildRef(binding.childSessionID, next.id, binding.orderID)
        }
      } catch (error) {
        await this.removeChildRefs(written)
        throw error
      }

      // A closed run that becomes open must be visible in the metadata before
      // its body can be read as open. The reverse transition removes it only
      // after the run write, so stale metadata can only over-select, never hide.
      const wasOpen = isOpen(current)
      const nowOpen = isOpen(next)
      const panelMarked = !wasOpen && nowOpen ? await this.markPanelRun(next.rootSessionID, next) : false

      try {
        await this.writeRun(next)
      } catch (error) {
        // The run write may have landed before it rejected. Restore the
        // previous run so the durable run and the child index agree again.
        let restored = false
        try {
          await this.writeRun(current)
          restored = true
        } catch {
          // The outcome stays ambiguous; keep the new child entries so a run
          // that did land remains resolvable. If it did not land, they are
          // inert because `findByChild` checks ownership.
          console.warn("[orca] failed to roll back a partially written run update")
        }
        if (restored) {
          await this.removeChildRefs(written)
          // The run is durable again in its old stage; undo a pre-write open
          // marker so stale metadata cannot keep over-selecting it.
          if (panelMarked) await this.syncPanelRun(next.rootSessionID, current)
        }
        throw error
      }

      // The run now owns the new bindings, so any stale entry left by a failed
      // remove cannot resolve: `findByChild` checks ownership. Removal is
      // cleanup, and it must not turn a committed update into a failure.
      for (const binding of removed) {
        try {
          await this.storage.remove(childKey(binding.childSessionID))
        } catch (error) {
          console.warn("[orca] failed to remove a stale child index entry", error)
        }
      }

      // Metadata is derived: a failure here must not turn a committed run
      // update into a failed one. The sync above already made new open work
      // visible; this refreshes the timestamp/open flag for every transition.
      if (!panelMarked) await this.syncPanelRun(next.rootSessionID, next)

      this.emit(next)
      return next
    })
  }

  async setOrder(id: string, orderID: string, patch: Partial<Order>): Promise<Run | undefined> {
    return this.update(id, (run) => {
      const order = run.orders.find((candidate) => candidate.id === orderID)
      if (!order) return

      // A new child or a move out of `verified` means any stored verdict was
      // computed for different work. An explicit `verify` in the patch wins.
      const childChanged =
        Object.hasOwn(patch, "childSessionID") &&
        patch.childSessionID !== order.childSessionID
      const stageLeftVerified =
        Object.hasOwn(patch, "stage") &&
        patch.stage !== undefined &&
        patch.stage !== "verified"
      const hadVerify = order.verify !== undefined
      const wasVerified = order.stage === "verified"

      Object.assign(order, patch)

      // Usage belongs to one child session. A different child is a different
      // run of work, so old totals and an old resolved model must not follow it.
      if (childChanged) {
        if (!Object.hasOwn(patch, "tokens")) order.tokens = undefined
        if (!Object.hasOwn(patch, "usage")) order.usage = undefined
        if (!Object.hasOwn(patch, "cost")) order.cost = undefined
        if (!Object.hasOwn(patch, "sessionModel")) order.sessionModel = undefined
      }

      if (
        order.verify !== undefined &&
        !Object.hasOwn(patch, "verify") &&
        (childChanged || stageLeftVerified)
      ) {
        order.verify = undefined
      }

      // The stored run-level verdict describes the verification whose evidence
      // just changed. Clearing it keeps a resumed or rebound run from showing a
      // stale verdict until it is verified again.
      if ((hadVerify && order.verify === undefined) || (wasVerified && order.stage !== "verified")) {
        run.verdict = undefined
        run.verifiedAt = undefined
      }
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

      const childChanged =
        patch !== undefined &&
        Object.hasOwn(patch, "childSessionID") &&
        patch.childSessionID !== order.childSessionID
      const hadVerify = order.verify !== undefined
      const wasVerified = order.stage === "verified"
      if (patch) Object.assign(order, patch)
      order.stage = stage

      // A rebind starts a different child session; its usage has not been read
      // yet and the previous child's totals must not be attributed to it.
      if (childChanged) {
        if (!patch || !Object.hasOwn(patch, "tokens")) order.tokens = undefined
        if (!patch || !Object.hasOwn(patch, "usage")) order.usage = undefined
        if (!patch || !Object.hasOwn(patch, "cost")) order.cost = undefined
        if (!patch || !Object.hasOwn(patch, "sessionModel")) {
          order.sessionModel = undefined
        }
      }

      // Verification is only valid for the tree and report it was computed
      // from. Any later stage (resume, new report, failure) invalidates it.
      if (stage !== "verified") order.verify = undefined
      if (
        (hadVerify && order.verify === undefined) ||
        (wasVerified && order.stage !== "verified")
      ) {
        run.verdict = undefined
        run.verifiedAt = undefined
      }

      const now = Date.now()
      if (stage === "running" && order.startedAt === undefined) order.startedAt = now
      if (stage === "failed") {
        // A failure describes the current terminal event, so an earlier
        // completion time belongs to older work and must be refreshed. A caller
        // that knows the exact event time (a buffered terminal, a live
        // execution failure) passes it in the patch and keeps it.
        if (patch?.returnedAt === undefined) order.returnedAt = now
      } else if (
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
    // Same root queue as create: a create that lands mid-prune must not be
    // erased by prune's stale index read.
    return this.enqueueRoot(rootSessionID, async () => {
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

      const removed: Run[] = []
      const nextIndex: string[] = []

      for (const run of runs) {
        const prunable = !kept.has(run.id) && !isOpen(run)
        if (prunable) {
          removed.push(run)
        } else {
          nextIndex.push(run.id)
        }
      }

      for (const run of removed) {
        for (const order of run.orders) {
          if (order.childSessionID) {
            await this.storage.remove(childKey(order.childSessionID))
          }
        }
        await this.storage.remove(runKey(run.id))
      }

      if (removed.length > 0) {
        const keptIds = [...new Set(nextIndex)]
        await this.writeIndex(rootSessionID, keptIds)
        await this.prunePanelIndex(
          rootSessionID,
          indexHash(index),
          indexHash(keptIds),
          keptIds,
        )
      }
    })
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

  private enqueueRoot<T>(rootSessionID: string, task: () => Promise<T>): Promise<T> {
    const previous = this.rootQueues.get(rootSessionID) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.rootQueues.set(
      rootSessionID,
      next.catch(() => undefined),
    )
    return next
  }

  /**
   * Roll back a create that failed partway. Storage has no transaction, so
   * this is explicit compensation, and it must never guess that a run exists:
   *
   * - Try to remove the run key. If that succeeds, the run is gone.
   * - If removal fails, read the run back. Only a run that is actually there
   *   may be exposed at all; an absent or unreadable run is never indexed.
   * - Restore the previous active pointer and index unconditionally. A failed
   *   create must not keep `active` (even a run that did land stays indexed for
   *   reconciliation but does not hijack the pointer).
   *
   * Every step is best-effort. There is no atomic commit across keys, so when
   * storage keeps failing this warns instead of pretending recovery succeeded;
   * a run whose existence could not be proven is still reachable by the
   * startup scan (`listOpen`) rather than hidden behind a phantom active entry.
   */
  private async compensateCreate(
    run: Run,
    previousIndex: readonly string[],
    previousActive: string | undefined,
    written: readonly ChildBinding[],
  ): Promise<void> {
    // `undefined` means existence could not be established either way.
    let runExists: boolean | undefined
    try {
      await this.storage.remove(runKey(run.id))
      runExists = false
    } catch (error) {
      console.warn("[orca] failed to roll back a partially created run", error)
      try {
        runExists = (await this.get(run.id)) !== undefined
      } catch (readError) {
        console.warn("[orca] failed to read back a partially created run", readError)
        runExists = undefined
      }
    }

    // A run proven absent cannot own any child. An existing or unproven run
    // keeps its bindings: if it did land, its child index stays consistent, and
    // if it did not, `findByChild` ignores the inert entries.
    if (runExists === false) await this.removeChildRefs(written)

    // Never lose the pointer that was active before this create, and never
    // leave `active` naming a run that may not exist.
    try {
      if (previousActive === undefined) {
        await this.storage.remove(activeKey(run.rootSessionID))
      } else {
        await this.storage.set(activeKey(run.rootSessionID), previousActive)
      }
    } catch (error) {
      console.warn("[orca] failed to restore the active run pointer", error)
    }

    // Only a proven-existing run is worth listing; anything else must not be
    // exposed as a run that can be read.
    const restoredIndex =
      runExists === true
        ? [run.id, ...previousIndex.filter((id) => id !== run.id)]
        : [...previousIndex]
    try {
      await this.writeIndex(run.rootSessionID, restoredIndex)
    } catch (error) {
      console.warn("[orca] failed to restore the run index", error)
    }
  }

  /** Best-effort cleanup of child index entries written by a failed mutation. */
  private async removeChildRefs(bindings: readonly ChildBinding[]): Promise<void> {
    for (const binding of bindings) {
      try {
        await this.storage.remove(childKey(binding.childSessionID))
      } catch (error) {
        console.warn("[orca] failed to remove a child index entry", error)
      }
    }
  }

  private async writeChildRef(
    childSessionID: string,
    runIDValue: string,
    orderID: string,
  ): Promise<void> {
    const ref: ChildRef = { runID: runIDValue, orderID }
    await this.storage.set(childKey(childSessionID), ref)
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
      console.error("[orca] ledger onChange failed", error)
    }
  }
}

/**
 * Validate a persisted five-part breakdown. Unlike the host's `TokenUsageInfo`
 * this is already flattened to `cacheRead`/`cacheWrite`; a malformed part drops
 * the whole breakdown rather than zero-filling it.
 */
function storedTokenBreakdown(value: unknown): TokenBreakdown | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Partial<TokenBreakdown>
  const parts = [
    raw.input,
    raw.output,
    raw.reasoning,
    raw.cacheRead,
    raw.cacheWrite,
  ]
  if (
    !parts.every(
      (part) => typeof part === "number" && Number.isFinite(part) && part >= 0,
    )
  ) {
    return undefined
  }
  return {
    input: raw.input as number,
    output: raw.output as number,
    reasoning: raw.reasoning as number,
    cacheRead: raw.cacheRead as number,
    cacheWrite: raw.cacheWrite as number,
  }
}

/**
 * Ensure only JSON-safe values reach storage.
 */
function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown
}

/**
 * Fill fields a run stored by an older build may not have. They are the closed
 * collections the view and the open-work scan need, not guesses about stages.
 */
function normalizeRun(run: Run): Run {
  if (!Array.isArray(run.decisions)) run.decisions = []
  if (!run.notified || typeof run.notified !== "object" || Array.isArray(run.notified)) {
    run.notified = {}
  }
  if (typeof run.revision !== "number" || !Number.isFinite(run.revision)) run.revision = 0
  if (typeof run.updatedAt !== "number" || !Number.isFinite(run.updatedAt)) {
    run.updatedAt = typeof run.createdAt === "number" ? run.createdAt : 0
  }
  // Additive run-level verdict: absent on legacy records, and malformed values
  // are dropped rather than reported as evidence.
  if (
    run.verdict !== "verified" &&
    run.verdict !== "reviewed" &&
    run.verdict !== "unverified" &&
    run.verdict !== "failed"
  ) {
    delete run.verdict
  }
  if (typeof run.verifiedAt !== "number" || !Number.isFinite(run.verifiedAt)) {
    delete run.verifiedAt
  }
  // Additive fan-out marker: anything other than an explicit `true` is a
  // normal write run, so old records and malformed values stay write runs.
  if (run.fanout !== true) delete run.fanout
  for (const order of run.orders) {
    if (!Array.isArray(order.files)) order.files = []
    if (!Array.isArray(order.acceptance)) order.acceptance = []
    // Malformed persisted usage is unavailable, not a made-up value. Clearing
    // it also lets the state read hydrate it from the child session again.
    if (
      typeof order.tokens !== "number" ||
      !Number.isFinite(order.tokens) ||
      order.tokens < 0
    ) {
      delete order.tokens
    }
    const usage = storedTokenBreakdown(order.usage)
    if (usage === undefined) delete order.usage
    else order.usage = usage
    const cost = sessionCost(order.cost)
    if (cost === undefined) delete order.cost
    else order.cost = cost
    if (typeof order.sessionModel !== "string" || order.sessionModel.trim() === "") {
      delete order.sessionModel
    }
  }
  return run
}

/** Parse and shape-check a run read from storage or from a scan page. */
function asRun(value: unknown): Run | undefined {
  let raw = value
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined

  const run = raw as Run
  // A legacy run may predate `decisions`/`notified`; only the identity and
  // orders are required to read it. The closed collections are filled below.
  if (typeof run.id !== "string" || !Array.isArray(run.orders)) return undefined
  return normalizeRun(run)
}

/**
 * Deep equality for persisted run data. Optional keys set to `undefined` are
 * absent, matching what `toJson` would store. Revision, `updatedAt` and the
 * reassigned identity are deliberately excluded: they describe the write, not
 * the mutation that preceded it.
 */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameValue(value, right[index]))
  }

  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a).filter((key) => a[key] !== undefined)
  const otherKeys = Object.keys(b).filter((key) => b[key] !== undefined)
  if (keys.length !== otherKeys.length) return false
  return keys.every(
    (key) =>
      Object.hasOwn(b, key) && b[key] !== undefined && sameValue(a[key], b[key]),
  )
}

/** True when a mutation left every persisted field as it already was. */
function runContentUnchanged(current: Run, next: Run): boolean {
  return (
    current.id === next.id &&
    current.rootSessionID === next.rootSessionID &&
    current.createdAt === next.createdAt &&
    sameValue(current.baseline, next.baseline) &&
    sameValue(current.orders, next.orders) &&
    sameValue(current.decisions, next.decisions) &&
    sameValue(current.notified, next.notified) &&
    current.verdict === next.verdict &&
    current.verifiedAt === next.verifiedAt
  )
}

function panelEntry(run: Run): PanelEntry {
  return { id: run.id, updatedAt: run.updatedAt, open: isOpen(run) }
}

function newestFirst(left: PanelEntry, right: PanelEntry): number {
  return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
}

/**
 * Keep every open entry but only the newest settled entries. The panel never
 * needs old settled metadata: `list` reads the full root index directly.
 */
function boundPanelEntries(entries: readonly PanelEntry[]): PanelEntry[] {
  const byID = new Map<string, PanelEntry>()
  for (const entry of entries) byID.set(entry.id, entry)
  const all = [...byID.values()]
  const open = all.filter((entry) => entry.open)
  const settled = all
    .filter((entry) => !entry.open)
    .sort(newestFirst)
    .slice(0, PANEL_HISTORY_LIMIT)
  return [...open, ...settled].sort(newestFirst)
}

function upsertPanelEntry(entries: readonly PanelEntry[], run: Run): PanelEntry[] {
  return boundPanelEntries([...entries.filter((entry) => entry.id !== run.id), panelEntry(run)])
}

function panelIndexFromRuns(ids: readonly string[], runs: readonly Run[]): PanelIndex {
  return {
    version: PANEL_INDEX_VERSION,
    indexHash: indexHash(ids),
    entries: boundPanelEntries(runs.map(panelEntry)),
  }
}

/** Stable fingerprint of the root index, so metadata stays a bounded value. */
function indexHash(ids: readonly string[]): string {
  return createHash("sha1").update(ids.join("\u0000")).digest("hex")
}

/** Parse the derived metadata; anything unrecognised forces a rebuild. */
function asPanelIndex(value: unknown): PanelIndex | undefined {
  let raw = value
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined

  const index = raw as PanelIndex
  if (
    index.version !== PANEL_INDEX_VERSION ||
    typeof index.indexHash !== "string" ||
    !Array.isArray(index.entries)
  ) {
    return undefined
  }

  const entries: PanelEntry[] = []
  for (const value of index.entries) {
    if (!value || typeof value !== "object") return undefined
    const entry = value as PanelEntry
    if (
      typeof entry.id !== "string" ||
      typeof entry.updatedAt !== "number" ||
      !Number.isFinite(entry.updatedAt) ||
      typeof entry.open !== "boolean"
    ) {
      return undefined
    }
    entries.push({ id: entry.id, updatedAt: entry.updatedAt, open: entry.open })
  }
  return {
    version: PANEL_INDEX_VERSION,
    indexHash: index.indexHash,
    entries: boundPanelEntries(entries),
  }
}

/** Select open work, the active run, and the newest settled history. */
function selectPanelRuns(runs: readonly Run[], activeID?: string): Run[] {
  const sorted = [...runs].sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  )
  const keep = new Set<string>()
  for (const run of sorted) {
    if (isOpen(run) || run.id === activeID) keep.add(run.id)
  }

  let history = 0
  for (const run of sorted) {
    if (keep.has(run.id)) continue
    if (history >= PANEL_HISTORY_LIMIT) break
    keep.add(run.id)
    history += 1
  }

  return sorted.filter((run) => keep.has(run.id))
}
