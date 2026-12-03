/**
 * Linked-worktree support for isolated missions.
 *
 * The plugin never touches the base checkout's working tree, index or current
 * branch. It asks the host's worktree API for a new checkout, validates that
 * the returned directory really is a separate linked worktree of the base
 * repository, and only then creates the mission branch inside it. Everything
 * here is deliberately fail-closed: a missing repository, HEAD, worktree API or
 * unexpected checkout is an error, never a silent fall back to a shared mission.
 */

import { execFile, execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { stat } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

import type { OrcaContext } from "../context.ts"
import { pathMatchesScope } from "../scope.ts"
import type { Order } from "../types.ts"
import { currentTreeFingerprint, treeFingerprint } from "../verify.ts"
import type { MissionIsolation, MissionRecord, MissionWorktree } from "./types.ts"

/** A synchronous git invocation bound to one checkout. Tests may inject one. */
export type GitRunner = (args: readonly string[], cwd: string) => string

export const GIT_TIMEOUT_MS = 15_000

/**
 * Repository-location variables must never redirect a read or a write into a
 * different checkout than the one we validated. Everything else (PATH, HOME,
 * author identity, SSH configuration) is left alone.
 */
const REPO_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_COMMON_DIR",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_QUARANTINE_PATH",
  "GIT_REPLACE_REF_BASE",
] as const

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of REPO_LOCATION_ENV) delete env[key]
  return env
}

/** Trimmed stdout from `git`, throwing on a non-zero exit or timeout. */
export const defaultGitRunner: GitRunner = (args, cwd) => {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    env: sanitizedGitEnv(),
  }).trim()
}

/** Optional test seams; production leaves these undefined. */
export interface WorktreeDeps {
  git?: GitRunner
}

export interface BaseCheckout {
  /** The main session's checkout: the land target and the source of `HEAD`. */
  directory: string
  projectID: string
  baseHead: string
  baseBranch?: string
  /** Read-only dirtiness at delegate time; undefined when it could not be read. */
  dirty?: boolean
}

export interface CreatedWorktree {
  worktree: MissionWorktree
  base: BaseCheckout
}

/** The short id embedded in the mission branch, e.g. `orca/a1b2c3d4`. */
export function shortMissionID(missionID: string): string {
  const raw = missionID.replace(/^mis_/, "").replace(/[^A-Za-z0-9]/g, "")
  return (raw.slice(0, 8) || "mission").toLowerCase()
}

export function missionBranchName(missionID: string): string {
  return `orca/${shortMissionID(missionID)}`
}

export function isWorktreeIsolation(value: unknown): value is MissionIsolation {
  return value === "shared" || value === "worktree"
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** A full git object id (SHA-1 or SHA-256); short ids are not accepted here. */
export function isCommitID(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/i.test(value)
}

/** Validate a stored worktree record before any git read or message. */
export function isValidWorktreeRecord(value: unknown): value is MissionWorktree {
  if (!isRecordLike(value)) return false
  if (typeof value.directory !== "string" || !isAbsolute(value.directory)) return false
  if (typeof value.branch !== "string" || value.branch.trim().length === 0) return false
  if (!isCommitID(value.baseHead)) return false
  if (
    value.baseDirectory !== undefined &&
    (typeof value.baseDirectory !== "string" || !isAbsolute(value.baseDirectory))
  ) {
    return false
  }
  return true
}

/** Why the mission's worktree record cannot be trusted, or undefined when it is fine. */
export function missionWorktreeProblem(
  mission: Pick<MissionRecord, "isolation" | "worktree">,
): string | undefined {
  if (mission.isolation !== "worktree") return undefined
  if (!isValidWorktreeRecord(mission.worktree)) {
    return "the mission's worktree record is missing or invalid"
  }
  return undefined
}

/**
 * POSIX single-quote a value for a copy-paste shell command. The surrounding
 * single quotes are always present; an embedded quote becomes `'\''`.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function sessionLocation(session: unknown): string | undefined {
  if (session === null || typeof session !== "object") return undefined
  const location = (session as { location?: unknown }).location
  if (location === null || typeof location !== "object") return undefined
  const directory = (location as { directory?: unknown }).directory
  return typeof directory === "string" && isAbsolute(directory) ? resolve(directory) : undefined
}

function contextDirectory(ctx: OrcaContext): string | undefined {
  const directory = (ctx as { location?: { directory?: unknown } }).location?.directory
  return typeof directory === "string" && isAbsolute(directory) ? resolve(directory) : undefined
}

function projectID(ctx: OrcaContext, session: unknown): string | undefined {
  const fromSession =
    session !== null && typeof session === "object"
      ? (session as { projectID?: unknown }).projectID
      : undefined
  if (typeof fromSession === "string" && fromSession.length > 0) return fromSession
  const fromContext = (ctx as { location?: { project?: { id?: unknown } } }).location?.project?.id
  return typeof fromContext === "string" && fromContext.length > 0 ? fromContext : undefined
}

function git(deps: WorktreeDeps): GitRunner {
  return deps.git ?? defaultGitRunner
}

function readHead(directory: string, run: GitRunner): string | undefined {
  try {
    const head = run(["rev-parse", "HEAD"], directory).trim()
    return isCommitID(head) ? head : undefined
  } catch {
    return undefined
  }
}

function readBranch(directory: string, run: GitRunner): string | undefined {
  try {
    const branch = run(["symbolic-ref", "--quiet", "--short", "HEAD"], directory).trim()
    return branch.length > 0 ? branch : undefined
  } catch {
    return undefined
  }
}

/** Read-only dirty check; `--no-optional-locks` avoids an index refresh write. */
function readDirty(directory: string, run: GitRunner): boolean | undefined {
  try {
    return run(["--no-optional-locks", "status", "--porcelain"], directory).trim().length > 0
  } catch {
    return undefined
  }
}

function realpathOrFail(directory: string, label: string): string {
  try {
    return realpathSync(directory)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${label} ${directory} could not be resolved: ${reason}.`)
  }
}

/** True when `candidate` is inside `parent` (or equal to it). */
function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
}

/**
 * Prove the host returned a separate linked worktree of the base repository.
 * This runs before any mutating git call; a bad directory is named and left
 * untouched.
 */
function validateHostCheckout(
  baseDirectory: string,
  candidate: string,
  run: GitRunner,
): string {
  const directory = realpathOrFail(candidate, "The host's worktree directory")
  const base = realpathOrFail(baseDirectory, "The base checkout directory")

  if (directory === base) {
    throw new Error(
      `The host returned the base checkout ${directory} as the mission worktree; refusing to create a branch there. Nothing was deleted.`,
    )
  }
  if (isWithin(base, directory) || isWithin(directory, base)) {
    throw new Error(
      `The host returned ${directory}, which is nested with the base checkout ${base}; refusing to use it. Nothing was deleted.`,
    )
  }
  if (dirname(directory) === directory) {
    throw new Error(
      `The host returned the filesystem root ${directory} as the mission worktree; refusing to use it.`,
    )
  }

  let top = ""
  try {
    top = run(["rev-parse", "--show-toplevel"], directory).trim()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `The host returned ${candidate}, but it is not a git worktree checkout: ${reason}. Nothing was deleted.`,
    )
  }
  if (top.length === 0 || realpathOrFail(top, "The worktree root") !== directory) {
    throw new Error(
      `The host returned ${directory}, but its git worktree root is ${top || "unknown"}, not the directory itself; refusing to use it. Nothing was deleted.`,
    )
  }

  const commonText = run(["rev-parse", "--git-common-dir"], directory).trim()
  const baseCommonText = run(["rev-parse", "--git-common-dir"], base).trim()
  const common = realpathOrFail(resolve(directory, commonText), "The worktree common directory")
  const baseCommon = realpathOrFail(resolve(base, baseCommonText), "The base common directory")
  if (common !== baseCommon) {
    throw new Error(
      `The host returned ${directory}, whose git common directory ${common} is not the base repository's ${baseCommon}; refusing to use it. Nothing was deleted.`,
    )
  }

  const gitDir = realpathOrFail(
    resolve(directory, run(["rev-parse", "--git-dir"], directory).trim()),
    "The worktree git directory",
  )
  if (gitDir === common) {
    throw new Error(
      `The host returned ${directory}, which is a repository root rather than a linked worktree of ${base}; refusing to use it. Nothing was deleted.`,
    )
  }

  return directory
}

function branchExists(baseDirectory: string, branch: string, run: GitRunner): boolean {
  try {
    const found = run(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      baseDirectory,
    ).trim()
    return found.length > 0
  } catch {
    return false
  }
}

/** Resolve the main session's exact HEAD, branch and dirtiness. */
export function resolveBaseCheckout(
  ctx: OrcaContext,
  mainSession: unknown,
  deps: WorktreeDeps = {},
): BaseCheckout {
  const directory = sessionLocation(mainSession) ?? contextDirectory(ctx)
  if (directory === undefined) {
    throw new Error("Worktree isolation needs the main session's checkout directory.")
  }
  const run = git(deps)
  let inside = ""
  try {
    inside = run(["rev-parse", "--is-inside-work-tree"], directory)
  } catch {
    inside = ""
  }
  if (inside !== "true") {
    throw new Error(
      `Worktree isolation needs a git repository; ${directory} is not inside one.`,
    )
  }
  const baseHead = readHead(directory, run)
  if (baseHead === undefined) {
    throw new Error(`Worktree isolation could not resolve HEAD in ${directory}.`)
  }
  const project = projectID(ctx, mainSession)
  if (project === undefined) {
    throw new Error("Worktree isolation could not resolve the project id.")
  }
  const branch = readBranch(directory, run)
  const dirty = readDirty(directory, run)
  return {
    directory,
    projectID: project,
    baseHead,
    ...(branch !== undefined ? { baseBranch: branch } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
  }
}

function directoryFromCreateResult(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined
  const direct = (value as { directory?: unknown }).directory
  if (typeof direct === "string" && isAbsolute(direct)) return resolve(direct)
  const data = (value as { data?: unknown }).data
  if (data !== null && typeof data === "object") {
    const nested = (data as { directory?: unknown }).directory
    if (typeof nested === "string" && isAbsolute(nested)) return resolve(nested)
  }
  return undefined
}

/**
 * Create the mission's linked checkout and branch. The host owns the checkout
 * location (its configured worktree strategy); `branch: baseHead` pins the
 * exact starting commit from the main session, and the local branch is created
 * only inside the validated new checkout.
 */
export async function createMissionWorktree(
  ctx: OrcaContext,
  input: { missionID: string; mainSession: unknown },
  deps: WorktreeDeps = {},
): Promise<CreatedWorktree> {
  const base = resolveBaseCheckout(ctx, input.mainSession, deps)
  const run = git(deps)
  const requested = missionBranchName(input.missionID)
  if (branchExists(base.directory, requested, run)) {
    throw new Error(
      `Mission branch ${requested} already exists in ${base.directory}; refusing to create a worktree. Nothing was created or deleted.`,
    )
  }

  const domain = (ctx as { worktree?: { create?: unknown } }).worktree
  if (!domain || typeof domain.create !== "function") {
    throw new Error("The host does not expose a worktree API; worktree isolation is unavailable.")
  }

  let created: unknown
  try {
    created = await (domain.create as (value: unknown) => Promise<unknown>).call(domain, {
      projectID: base.projectID,
      branch: base.baseHead,
      name: `orca-${shortMissionID(input.missionID)}`,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not create a mission worktree: ${reason}`)
  }
  const returned = directoryFromCreateResult(created)
  if (returned === undefined) {
    throw new Error("The host's worktree API returned no checkout directory.")
  }

  // No mutating git call may run until this checkout is proven to be a linked
  // worktree of the base repository, never the base checkout or an alias.
  const directory = validateHostCheckout(base.directory, returned, run)

  try {
    run(["switch", "-c", requested], directory)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Could not create branch ${requested} in the mission worktree ${directory}: ${reason}. ` +
        "The worktree was left in place.",
    )
  }

  const head = readHead(directory, run)
  if (head !== base.baseHead) {
    throw new Error(
      `The mission worktree ${directory} did not start from the main session's HEAD ` +
        `${base.baseHead} (found ${head ?? "unknown"}); refusing to use it. ` +
        "The worktree was left in place.",
    )
  }
  const actualBranch = readBranch(directory, run)
  if (actualBranch === undefined) {
    throw new Error(
      `Could not read the branch of the mission worktree ${directory}; refusing to record an assumed name. ` +
        "The worktree was left in place.",
    )
  }
  return {
    base,
    worktree: {
      directory,
      branch: actualBranch,
      baseDirectory: base.directory,
      ...(base.baseBranch !== undefined ? { baseBranch: base.baseBranch } : {}),
      baseHead: base.baseHead,
    },
  }
}

function readCurrentBranch(directory: string, run: GitRunner): string | undefined {
  try {
    const branch = run(["symbolic-ref", "--quiet", "--short", "HEAD"], directory).trim()
    return branch.length > 0 ? branch : undefined
  } catch {
    return undefined
  }
}

export interface WorktreeState {
  /** Only set when the checkout is on the recorded branch and baseHead is an ancestor. */
  commitsAhead?: number
  /** Paths with uncommitted working-tree or index changes in the worktree. */
  uncommitted?: number
  /** The branch HEAD is currently on; undefined for a detached HEAD. */
  currentBranch?: string
  branchMatches: boolean
  /** True only when the recorded base commit is a verified ancestor of HEAD. */
  baseAncestor: boolean
}

/** Read the final-time state without changing the branch or the tree. */
export function readWorktreeState(
  worktree: MissionWorktree,
  deps: WorktreeDeps = {},
): WorktreeState {
  const run = git(deps)
  const currentBranch = readCurrentBranch(worktree.directory, run)
  const branchMatches = currentBranch !== undefined && currentBranch === worktree.branch
  let baseAncestor = false
  try {
    run(["merge-base", "--is-ancestor", worktree.baseHead, "HEAD"], worktree.directory)
    baseAncestor = true
  } catch {
    baseAncestor = false
  }

  let commitsAhead: number | undefined
  if (branchMatches && baseAncestor) {
    try {
      const text = run(
        ["rev-list", "--count", `${worktree.baseHead}..HEAD`],
        worktree.directory,
      ).trim()
      const count = Number.parseInt(text, 10)
      commitsAhead = Number.isInteger(count) && count >= 0 ? count : undefined
    } catch {
      commitsAhead = undefined
    }
  }

  let uncommitted: number | undefined
  try {
    const text = run(
      ["--no-optional-locks", "status", "--porcelain"],
      worktree.directory,
    ).trim()
    uncommitted =
      text.length === 0 ? 0 : text.split(/\r?\n/).filter((line) => line.length > 0).length
  } catch {
    uncommitted = undefined
  }
  return {
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    ...(uncommitted !== undefined ? { uncommitted } : {}),
    ...(currentBranch !== undefined ? { currentBranch } : {}),
    branchMatches,
    baseAncestor,
  }
}

/**
 * An asynchronous git invocation bound to one checkout. Tests inject one; the
 * production runner uses `execFile` so the RPC path never blocks the event loop.
 * The runner must reject on a non-zero exit and honour `timeoutMs`/`signal`.
 */
export type AsyncGitRunner = (
  args: readonly string[],
  cwd: string,
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<string>

/** `execFile`'s promisified form, typed for a trimmed text stdout. */
const execFileText = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options: {
    cwd: string
    encoding: "utf8"
    timeout: number
    killSignal: NodeJS.Signals
    signal?: AbortSignal
    env: NodeJS.ProcessEnv
    maxBuffer: number
    windowsHide: boolean
  },
) => Promise<{ stdout: string; stderr: string }>

/**
 * Async git read with the same repository-location sanitization as the sync
 * runner, plus `GIT_OPTIONAL_LOCKS=0` so a read can never take an optional
 * index lock or refresh the index as a side effect.
 */
export const defaultAsyncGitRunner: AsyncGitRunner = async (args, cwd, options) => {
  const env = sanitizedGitEnv()
  env.GIT_OPTIONAL_LOCKS = "0"
  const { stdout } = await execFileText("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout: Math.max(1, Math.floor(options.timeoutMs)),
    killSignal: "SIGKILL",
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    env,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  })
  return String(stdout).trim()
}

export interface AsyncWorktreeDeps {
  /** Hard upper bound for the whole read, including every git command. */
  timeoutMs: number
  signal?: AbortSignal
  run?: AsyncGitRunner
}

/**
 * Read the same state as `readWorktreeState`, but without blocking the caller:
 * every git command is spawned asynchronously and the whole read resolves
 * `undefined` at `timeoutMs` (killing the child through the abort signal).
 *
 * It is deliberately cheap and read-only: symbolic-ref, one merge-base
 * ancestry probe, one rev-list count and a porcelain status. No fetch, no
 * branch switch, no index refresh, and arguments are always an argv array.
 * A malformed record, missing directory, abort, timeout or unreadable state
 * resolves to `undefined`; a field is never fabricated as 0/false.
 */
export async function readWorktreeStateAsync(
  worktree: MissionWorktree,
  deps: AsyncWorktreeDeps,
): Promise<WorktreeState | undefined> {
  if (!isValidWorktreeRecord(worktree)) return undefined
  const budget = Number.isFinite(deps.timeoutMs) ? Math.max(0, deps.timeoutMs) : 0
  if (budget <= 0) return undefined
  if (deps.signal?.aborted === true) return undefined

  const run = deps.run ?? defaultAsyncGitRunner
  const deadlineAt = Date.now() + budget
  const controller = new AbortController()
  const onExternalAbort = (): void => controller.abort()
  deps.signal?.addEventListener("abort", onExternalAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      // Kill the in-flight child; the race below resolves `undefined` at once
      // instead of waiting for the runner to notice.
      controller.abort()
      resolve(undefined)
    }, budget)
  })

  try {
    return await Promise.race([
      readAsyncState(worktree, run, deadlineAt, controller.signal),
      deadline,
    ])
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    deps.signal?.removeEventListener("abort", onExternalAbort)
  }
}

/** The bounded async read itself; every command is capped by what remains. */
async function readAsyncState(
  worktree: MissionWorktree,
  run: AsyncGitRunner,
  deadlineAt: number,
  signal: AbortSignal,
): Promise<WorktreeState | undefined> {
  // The directory check is async too, so the whole read stays non-blocking and
  // inside the raced deadline.
  try {
    if (!(await stat(worktree.directory)).isDirectory()) return undefined
  } catch {
    return undefined
  }

  const read = async (args: readonly string[]): Promise<string | undefined> => {
    const timeoutMs = deadlineAt - Date.now()
    if (timeoutMs <= 0 || signal.aborted) return undefined
    try {
      const output = await run(args, worktree.directory, { timeoutMs, signal })
      return typeof output === "string" ? output.trim() : undefined
    } catch {
      return undefined
    }
  }

  const currentBranch = await read(["symbolic-ref", "--quiet", "--short", "HEAD"])
  const branchMatches = currentBranch !== undefined && currentBranch === worktree.branch
  let baseAncestor = false
  {
    const timeoutMs = deadlineAt - Date.now()
    if (timeoutMs > 0 && !signal.aborted) {
      try {
        await run(["merge-base", "--is-ancestor", worktree.baseHead, "HEAD"], worktree.directory, {
          timeoutMs,
          signal,
        })
        baseAncestor = true
      } catch {
        baseAncestor = false
      }
    }
  }

  let commitsAhead: number | undefined
  if (branchMatches && baseAncestor) {
    const text = await read(["rev-list", "--count", `${worktree.baseHead}..HEAD`])
    if (text !== undefined) {
      const count = Number.parseInt(text, 10)
      commitsAhead = Number.isInteger(count) && count >= 0 ? count : undefined
    }
  }

  // Exactly the sync reader's status call, so the two agree on untracked files.
  const status = await read(["--no-optional-locks", "status", "--porcelain"])
  const uncommitted =
    status === undefined
      ? undefined
      : status.length === 0
        ? 0
        : status.split(/\r?\n/).filter((line) => line.length > 0).length

  if (
    signal.aborted ||
    (commitsAhead === undefined &&
      uncommitted === undefined &&
      currentBranch === undefined &&
      !baseAncestor)
  ) {
    return undefined
  }
  return {
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    ...(uncommitted !== undefined ? { uncommitted } : {}),
    ...(currentBranch !== undefined ? { currentBranch } : {}),
    branchMatches,
    baseAncestor,
  }
}

export interface WorktreeProofCheck {
  ok: boolean
  reasons: string[]
}

/**
 * Worktree-specific proof for a verified final: the checkout must still be on
 * the recorded branch, the recorded base commit must be an ancestor of HEAD,
 * and every committed path must be inside a verified write order's scope. Any
 * read failure is a rejection.
 */
export function checkWorktreeProof(
  worktree: MissionWorktree,
  writeOrders: readonly Order[],
  deps: WorktreeDeps = {},
): WorktreeProofCheck {
  const reasons: string[] = []
  if (!isValidWorktreeRecord(worktree)) {
    return { ok: false, reasons: ["the mission's worktree record is missing or invalid"] }
  }
  const run = git(deps)
  const currentBranch = readCurrentBranch(worktree.directory, run)
  if (currentBranch === undefined) {
    reasons.push(
      `the worktree HEAD is detached, not on the recorded mission branch ${worktree.branch}`,
    )
  } else if (currentBranch !== worktree.branch) {
    reasons.push(
      `the worktree is on branch ${currentBranch}, not the recorded mission branch ${worktree.branch}`,
    )
  }

  try {
    run(["merge-base", "--is-ancestor", worktree.baseHead, "HEAD"], worktree.directory)
  } catch {
    reasons.push(
      `the recorded base commit ${worktree.baseHead} is not an ancestor of the worktree HEAD`,
    )
  }

  let changed: string[] | undefined
  try {
    const text = run(
      ["--no-optional-locks", "diff", "--name-only", "-z", worktree.baseHead, "HEAD"],
      worktree.directory,
    )
    changed = text
      .split("\0")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    reasons.push("the committed worktree paths could not be read")
  }
  if (changed !== undefined) {
    const scopes = writeOrders.flatMap((order) => order.files)
    const outside = changed.filter(
      (file) => !scopes.some((scope) => pathMatchesScope(file, scope)),
    )
    if (outside.length > 0) {
      reasons.push(
        `committed paths outside every verified write order's scope: ${outside.join(", ")}`,
      )
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/** The current tree fingerprint at the mission's own location. */
export async function missionTreeFingerprint(
  ctx: OrcaContext,
  mission: Pick<MissionRecord, "isolation" | "worktree">,
): Promise<string | undefined> {
  if (mission.isolation === "worktree") {
    if (!isValidWorktreeRecord(mission.worktree)) return undefined
    const directory = mission.worktree.directory
    try {
      const input = { location: { directory } }
      const [status, diff] = await Promise.all([
        ctx.vcs.status(input),
        ctx.vcs.diff({ mode: "working", context: 3, untracked: "files", ...input }),
      ])
      return treeFingerprint(status, diff)
    } catch {
      return undefined
    }
  }
  return currentTreeFingerprint(ctx)
}

/** A compact worktree line shared by every main-facing message. */
export function worktreeMessageLine(
  mission: Pick<MissionRecord, "isolation" | "worktree">,
): string | undefined {
  if (mission.isolation === "worktree") {
    if (!isValidWorktreeRecord(mission.worktree)) {
      return "Worktree: unavailable (the mission's worktree record is missing or invalid)."
    }
  }
  const worktree = mission.worktree
  if (!worktree) return undefined
  return `Worktree: ${shellQuote(worktree.directory)} (branch ${shellQuote(worktree.branch)}).`
}

/**
 * Final-time worktree details: branch/ancestry mismatches, commits ahead,
 * uncommitted work and the exact land command. Every read is independent and
 * fails soft to an honest unknown.
 */
export function worktreeFinalLines(
  mission: Pick<MissionRecord, "isolation" | "worktree">,
  deps: WorktreeDeps = {},
): string[] {
  if (mission.isolation === "worktree" && !isValidWorktreeRecord(mission.worktree)) {
    return [
      "Commits ahead of base: unknown",
      "Uncommitted work: unknown (the mission's worktree record is unavailable)",
      "Landing (not done by Orca): the worktree record is unavailable; main or the human must land the branch manually.",
    ]
  }
  const worktree = mission.worktree
  if (!worktree) return []
  const state = readWorktreeState(worktree, deps)
  const lines: string[] = []

  if (state.currentBranch === undefined) {
    lines.push(
      `Worktree branch: detached HEAD; recorded mission branch is ${shellQuote(worktree.branch)}. Commits ahead of base is unknown.`,
    )
  } else if (!state.branchMatches) {
    lines.push(
      `Worktree branch: current ${shellQuote(state.currentBranch)} does not match the recorded mission branch ${shellQuote(worktree.branch)}. Commits ahead of base is unknown.`,
    )
  }
  if (!state.baseAncestor) {
    lines.push(
      `Worktree base: recorded ${shellQuote(worktree.baseHead)} is not an ancestor of HEAD. Commits ahead of base is unknown.`,
    )
  }

  const ahead = state.commitsAhead === undefined ? "unknown" : String(state.commitsAhead)
  const uncommitted =
    state.uncommitted === undefined
      ? "unknown (the worktree status could not be read)"
      : state.uncommitted === 0
        ? "none"
        : `${state.uncommitted} uncommitted paths in the worktree are NOT on the branch`
  lines.push(`Commits ahead of base: ${ahead}`)
  lines.push(`Uncommitted work: ${uncommitted}`)

  const baseDirectory = worktree.baseDirectory
  if (baseDirectory === undefined) {
    lines.push(
      "Landing (not done by Orca): the mission did not record its base checkout directory; main or the human must land the branch manually.",
    )
  } else {
    lines.push("Landing (not done by Orca): main or the human must run:")
    lines.push(
      `git -C ${shellQuote(baseDirectory)} merge --ff-only ${shellQuote(worktree.branch)}`,
    )
  }
  return lines
}
