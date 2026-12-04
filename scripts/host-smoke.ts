#!/usr/bin/env bun
/**
 * Real-host smoke harness for Orca.
 *
 * Scenarios:
 *   doctor     zero provider calls. Creates an isolated scratch git repo and an
 *              `opencode serve` on loopback/ephemeral port, calls the `doctor` RPC
 *              over raw HTTP, then exports diagnostics and checks setup events
 *              and redaction.
 *   mission    one provider prompt to the main `orca` session. Main delegates a
 *              mission; the plugin-created `orca-coordinator` dispatches exactly
 *              two independent orca-builder orders, verifies them, and escalates
 *              one final report. The harness never prompts again and proves from
 *              host session/inbox/message state that both worker completions
 *              reached the coordinator, main received zero worker or
 *              coordinator-idle deliveries and exactly one final delivery, main
 *              stayed idle while the coordinator worked, both files exist, the
 *              run verified, and diagnostics dropped no events.
 *   decision   two provider prompts to the main `orca` session, a hard budget.
 *              Prompt 1 delegates a mission whose coordinator dispatches one
 *              builder, escalates one decision, and waits. The harness proves
 *              the decision reached main exactly once, the first worker
 *              completion reached the coordinator, main stayed isolated, and
 *              the coordinator was neither nudged nor stalled while the
 *              decision was open. Prompt 2 answers `beta`; the resumed
 *              coordinator dispatches a second builder, verifies both runs and
 *              escalates one verified final. The harness proves exactly one
 *              answer, both exact files, two verified runs, two unsolicited
 *              main deliveries (decision + final), and no dropped diagnostics.
 *   canonical  one provider prompt to main. Main delegates a mission; the
 *              coordinator dispatches one read-only orca-researcher order,
 *              verifies it; report-only verification returns `reviewed`
 *              without checks, so the coordinator escalates one `unverified`
 *              final because the gate needs a verified write order. Main
 *              receives only that final.
 *   worktree   one provider prompt to main in a linked worktree. The
 *              coordinator runs one writing orca-builder order, verifies it and
 *              escalates one final. An external edit makes the persisted
 *              verdict stale; a server restart preserves it with no replayed
 *              deliveries. No extra prompt is spent on the restart.
 *   worktree-mission one provider prompt to main. Main delegates two missions
 *              with `isolation: "worktree"`; each coordinator dispatches one
 *              orca-builder order, verifies it, commits its exact file on its
 *              own mission branch, verifies the clean committed tree again, and
 *              reports one verified final. The harness proves the base checkout
 *              is untouched, the two worktrees and `orca/<name>` branches are
 *              distinct, outside the base and still present, each file exists
 *              only on its own branch and checkout, and each final names its
 *              branch, worktree path, commits ahead of base and exact landing
 *              command.
 *   stalled-resume two provider prompts to main, a hard budget. Prompt 1
 *              delegates a mission whose coordinator does nothing until the
 *              literal word RESUME-NOTE arrives. It is nudged once, then the
 *              mission stalls and main receives one stalled notice. Prompt 2
 *              calls orca_resume with a RESUME-NOTE that makes the coordinator
 *              dispatch one builder, verify, and escalate one verified final.
 *   failed     one provider prompt to main. The coordinator is told to start a
 *              long local command; the harness interrupts that execution with a
 *              non-shutdown reason. Main receives exactly one failed notice and
 *              no decision or final. The dispatch-rejected assertion is skipped
 *              because exercising it would spend another provider prompt.
 *   restart    two provider prompts to main. Main delegates the decision
 *              mission, then the isolated smoke server is stopped and started
 *              on the same scratch data while the decision is open. The
 *              decision is not redelivered, the coordinator is not nudged or
 *              stalled, and prompt 2 answers it exactly once for one final.
 *
 * `--plugin-dir <path>` (or ORCA_SMOKE_PLUGIN_DIR) makes the isolated server
 * load a frozen plugin snapshot instead of this source worktree. The default is
 * still the checkout that owns this script.
 *
 * Nothing here changes global OpenCode config. The scratch project points at the
 * absolute source worktree plugin, sets all four XDG roots (config, data, state,
 * cache) inside the scratch directory, and keeps its artifacts under
 * `$ORCA_SMOKE_ROOT`, else `$TMPDIR/opencode`. A hard preflight rejects any
 * environment that resolves into the user's real OpenCode data, the server must
 * list zero pre-existing sessions, and provider credentials are imported into
 * the scratch database only (never written to the real store). The admin
 * password announced by the server is used only for loopback requests and is
 * redacted from the retained log.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync, realpathSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Database } from "bun:sqlite"
import { DIAGNOSTIC_EVENT_NAMES, DIAGNOSTIC_SUBSYSTEMS } from "../src/orca/diagnostics.ts"
import { DOCTOR_CHECK_CODES, DOCTOR_CHECK_NAMES, isWithin } from "../src/orca/doctor.ts"

// `/tmp` is often a small tmpfs. Prefer an explicit root, then `TMPDIR`, and
// only then the historical `/tmp/opencode` default.
const SMOKE_ROOT =
  process.env.ORCA_SMOKE_ROOT ?? join(process.env.TMPDIR ?? "/tmp", "opencode")
const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const CANONICAL_AGENT = "orca"
const CANONICAL_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as const
const PROVIDER_BUDGET = 2
const COORDINATOR_AGENT = "orca-coordinator"
const MISSION_PROVIDER_BUDGET = 1
const DECISION_PROVIDER_BUDGET = 2
const MISSION_COORDINATOR_TIMEOUT_MS = 180_000
const MISSION_COMPLETE_TIMEOUT_MS = 600_000
const DECISION_COORDINATOR_TIMEOUT_MS = 180_000
const DECISION_OPEN_TIMEOUT_MS = 300_000
const DECISION_MAIN_TURN_TIMEOUT_MS = 300_000
const DECISION_COMPLETE_TIMEOUT_MS = 600_000
const MISSION_ALPHA_FILE = "mission-alpha.txt"
const MISSION_ALPHA_LINE = "mission alpha 7f3a"
const MISSION_BETA_FILE = "mission-beta.txt"
const MISSION_BETA_LINE = "mission beta 9c2d"
// `grep -c ''` counts the final unterminated line, so one exact line passes.
const MISSION_ALPHA_CHECK = `test "$(grep -c '' ${MISSION_ALPHA_FILE})" = 1 && grep -qx '${MISSION_ALPHA_LINE}' ${MISSION_ALPHA_FILE}`
const MISSION_BETA_CHECK = `test "$(grep -c '' ${MISSION_BETA_FILE})" = 1 && grep -qx '${MISSION_BETA_LINE}' ${MISSION_BETA_FILE}`
const MISSION_DELEGATE_MARKER = "Call the orca_delegate tool exactly once"
const DECISION_A_FILE = "decision-a.txt"
const DECISION_A_LINE = "decision alpha 4b1c"
const DECISION_B_FILE = "decision-b.txt"
const DECISION_ANSWER = "beta"
const DECISION_B_LINE = `choice=${DECISION_ANSWER}`
// `grep -c ''` counts the final unterminated line, so one exact line passes.
const DECISION_A_CHECK = `test "$(grep -c '' ${DECISION_A_FILE})" = 1 && grep -qx '${DECISION_A_LINE}' ${DECISION_A_FILE}`
// The brief carries a template, never the answer itself: the coordinator derives
// the line and the check from the answer text it received.
const DECISION_B_CHECK_TEMPLATE = `test "$(grep -c '' ${DECISION_B_FILE})" = 1 && grep -qx 'choice=<ANSWER>' ${DECISION_B_FILE}`
const DECISION_DELEGATE_MARKER = "Call the orca_delegate tool exactly once"
const DECISION_MISSION_AGENT = "orca-builder"
const MISSION_AGENT = "orca-builder"
const READ_ONLY_AGENT = "orca-researcher"
const SMOKE_ORDER_ID = "smoke-read"
const DEFAULT_CHECK = "git status --porcelain"
const PROMPT_MARKER = "Inspect the current directory using only native read-only tools"
const DISPATCH_MARKER = "Call the orca_dispatch tool exactly once"
const WORKTREE_AGENT = "orca-builder"
const WORKTREE_ORDER_ID = "smoke-write"
const WORKTREE_NAME = "smoke"
const WORKTREE_FILE = "smoke.txt"
const WORKTREE_CONTENT = "orca worktree smoke"
// One line, exact text, nothing else. `grep -c ''` counts a final unterminated line.
const WORKTREE_CHECK = `test "$(grep -c '' ${WORKTREE_FILE})" = 1 && grep -qx '${WORKTREE_CONTENT}' ${WORKTREE_FILE}`
const WORKTREE_MARKER = "Create smoke.txt in the current directory"
const WORKTREE_MISSION_BUDGET = 1
const WORKTREE_MISSION_A_FILE = "wt-a.txt"
const WORKTREE_MISSION_A_LINE = "worktree mission a 2d4e"
const WORKTREE_MISSION_B_FILE = "wt-b.txt"
const WORKTREE_MISSION_B_LINE = "worktree mission b 6f81"
// One line, exact text, nothing else. `grep -c ''` counts a final unterminated line.
const WORKTREE_MISSION_A_CHECK = `test "$(grep -c '' ${WORKTREE_MISSION_A_FILE})" = 1 && grep -qx '${WORKTREE_MISSION_A_LINE}' ${WORKTREE_MISSION_A_FILE}`
const WORKTREE_MISSION_B_CHECK = `test "$(grep -c '' ${WORKTREE_MISSION_B_FILE})" = 1 && grep -qx '${WORKTREE_MISSION_B_LINE}' ${WORKTREE_MISSION_B_FILE}`
const WORKTREE_MISSION_MARKER = "Call the orca_delegate tool exactly twice"
const WORKTREE_MISSION_AGENT = "orca-builder"
export const WORKTREE_BRANCH_PREFIX = "orca/"

const STALLED_FILE = "stalled-resume.txt"
const STALLED_LINE = "resumed 5e8b"
const STALLED_CHECK = `test "$(grep -c '' ${STALLED_FILE})" = 1 && grep -qx '${STALLED_LINE}' ${STALLED_FILE}`
const STALLED_DELEGATE_MARKER = "Call the orca_delegate tool exactly once"
const RESUME_NOTE_WORD = "RESUME-NOTE"
const FAILED_DELAY_MS = 3_000
/** Default plugin directory for the scratch config: this source worktree. */
export const DEFAULT_PLUGIN_DIR = SOURCE_ROOT

type Scenario =
  | "doctor"
  | "canonical"
  | "worktree"
  | "worktree-mission"
  | "mission"
  | "decision"
  | "stalled-resume"
  | "failed"
  | "restart"

/** The scenarios this harness will start without extra approval. */
export const ACTIVE_SCENARIOS: ReadonlySet<Scenario> = new Set([
  "doctor",
  "mission",
  "decision",
  "canonical",
  "worktree",
  "worktree-mission",
  "stalled-resume",
  "failed",
  "restart",
])

/**
 * The hard number of harness prompts sent to the main session per scenario.
 * The coordinator and workers spend their own provider calls beyond this cap.
 */
export const SCENARIO_PROMPT_BUDGETS: Readonly<Record<Scenario, number>> = {
  doctor: 0,
  mission: 1,
  decision: 2,
  canonical: 1,
  worktree: 1,
  "worktree-mission": 1,
  "stalled-resume": 2,
  failed: 1,
  restart: 2,
}

export function scenarioPromptBudget(scenario: Scenario): number {
  return SCENARIO_PROMPT_BUDGETS[scenario]
}

/**
 * The OpenCode integration that owns the credentials behind the `opencode-go`
 * provider. `opencode auth export opencode-go` is empty because credentials are
 * stored against the integration, not the provider id.
 */
const PROVIDER_CREDENTIAL_INTEGRATION = "opencode"
const CREDENTIAL_FILE = ".credentials.json"

interface ServerHandle {
  child: ChildProcess
  logPath: string
  url?: string
  password?: string
  stopped: boolean
  spawnError: boolean
  /** Credential values to scrub from the retained server log. */
  secrets?: readonly string[]
}

interface HttpClient {
  baseUrl: string
  password: string
}

interface HttpResult {
  status: number
  body: unknown
}

interface DoctorCheck {
  name: string
  ok: boolean
  code?: string
}

interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

/** The request shape used by the raw loopback HTTP client. */
export interface RequestShape {
  method: "GET" | "POST"
  path: string
  body?: unknown
}

/** GET `/api/location` returns the resolved working copy and its project. */
export interface SmokeLocation {
  directory: string
  project: {
    id: string
    directory: string
    canonical: string
  }
}

export interface DiagnosticEvent {
  v: number
  ts: number
  level: string
  event: string
  subsystem: string
  runID?: string
  orderID?: string
  rootSessionIDHash?: string
  childSessionIDHash?: string
  durationMs?: number
  outcome?: string
  errorKind?: string
  errorCode?: string
  data?: Record<string, string | number | boolean>
}

interface DiagnosticsExport {
  v: number
  enabled: boolean
  order: string
  events: DiagnosticEvent[]
  total: number
  truncated: boolean
  dropped: number
}

interface RunOrderLike {
  id: string
  stage: string
  agent: string
  files: string[]
  childSessionID?: string
  verdict?: string
  stale?: boolean
  reasons?: string[]
  changedFiles?: string[]
  checks?: Array<{ name?: string; passed?: boolean; incomplete?: boolean }>
}

interface RunLike {
  id: string
  rootSessionID: string
  revision: number
  updatedAt?: number
  orders: RunOrderLike[]
  unattributed: string[]
}

const EXPORT_KEYS = new Set(["v", "enabled", "order", "events", "total", "truncated", "dropped"])
const EVENT_KEYS = new Set([
  "v",
  "ts",
  "level",
  "event",
  "subsystem",
  "runID",
  "orderID",
  "rootSessionIDHash",
  "childSessionIDHash",
  "durationMs",
  "outcome",
  "errorKind",
  "errorCode",
  "data",
])
const DATA_KEYS = new Set([
  "phase",
  "agents",
  "skills",
  "tools",
  "runs",
  "missions",
  "pruned",
  "operation",
  "orders",
  "spawned",
  "stage",
  "verdict",
  "status",
  "method",
  "ok",
])
const FORBIDDEN_KEYS = new Set([
  "prompt",
  "prompts",
  "command",
  "commands",
  "content",
  "contents",
  "text",
  "message",
  "messages",
  "path",
  "paths",
  "directory",
  "directories",
  "environment",
  "env",
  "url",
  "urls",
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "error",
  "stack",
])
const LEVELS = new Set(["debug", "info", "warn", "error"])
const DOCTOR_CODES = new Set<string>(DOCTOR_CHECK_CODES)

export class SmokeError extends Error {
  constructor(
    readonly phase: string,
    message: string,
  ) {
    super(message)
    this.name = "SmokeError"
  }
}

class ScenarioFailure extends Error {
  constructor(
    readonly scratch: string,
    readonly phase: string,
    message: string,
  ) {
    super(message)
    this.name = "ScenarioFailure"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new SmokeError("diagnostics", `${label} has an unexpected field`)
  }
}

/** The HTTP RPC wraps successful values in `{ output }`; errors carry `_tag`. */
export function rpcOutput(body: unknown): unknown {
  if (!isRecord(body)) return undefined
  if ("output" in body) return body.output
  if (typeof body._tag === "string") return undefined
  return body
}

/** A safe error label: tag/type only, never a raw message or body value. */
export function rpcErrorLabel(body: unknown): string {
  if (!isRecord(body)) return "no-body"
  const tag = typeof body._tag === "string" ? body._tag : "unknown"
  const type = typeof body.type === "string" ? body.type : undefined
  return type ? `${tag}:${type}` : tag
}

/** Parse the two lines the serve command prints before it accepts requests. */
export function parseServerAnnouncement(log: string): { url?: string; password?: string } {
  const url = log.match(/^server listening on (http:\/\/\S+)$/m)?.[1]
  const password = log.match(/^server password (\S+)$/m)?.[1]
  return {
    ...(url !== undefined ? { url } : {}),
    ...(password !== undefined ? { password } : {}),
  }
}

/** Remove the announced password and any known secret from a retained log. */
export function redactLog(text: string, secrets: readonly string[] = []): string {
  let output = text.replace(/^(server password )\S+$/gm, "$1[redacted]")
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 4) continue
    output = output.split(secret).join("[redacted]")
  }
  return output
}

/** Exact request shapes for the OpenCode location and worktree routes. */
export function locationRequest(directory: string): RequestShape {
  const query = new URLSearchParams({ "location[directory]": directory }).toString()
  return { method: "GET", path: `/api/location?${query}` }
}

export function worktreeListRequest(projectID: string): RequestShape {
  const query = new URLSearchParams({ projectID }).toString()
  return { method: "GET", path: `/api/worktree?${query}` }
}

/** Sessions at a location, including plugin-created coordinator sessions. */
export function sessionListRequest(directory: string): RequestShape {
  const query = new URLSearchParams({ directory }).toString()
  return { method: "GET", path: `/api/session?${query}` }
}

/** Unscoped session listing, used to prove this server holds no foreign state. */
export function allSessionsRequest(): RequestShape {
  return { method: "GET", path: "/api/session" }
}

export function sessionGetRequest(sessionID: string): RequestShape {
  return { method: "GET", path: `/api/session/${sessionID}` }
}

/** Pending items; delivered synthetic/user items move to `/message`. */
export function sessionInboxRequest(sessionID: string): RequestShape {
  return { method: "GET", path: `/api/session/${sessionID}/inbox` }
}

/**
 * The host rejects `limit` above 200 (`Expected a value less than or equal to
 * 200`), even though the OpenAPI schema only says string. Stay at the cap.
 */
export const MESSAGE_PAGE_LIMIT = 200
/** Bound on cursor following; 20 pages of 200 is far above any smoke session. */
export const MESSAGE_PAGE_MAX = 20

/** Oldest first, one capped page, then follow `cursor.next` when present. */
export function sessionMessageRequest(sessionID: string, cursor?: string): RequestShape {
  const query = new URLSearchParams({ limit: String(MESSAGE_PAGE_LIMIT), order: "asc" })
  if (cursor !== undefined) {
    query.set("cursor", cursor)
    query.delete("order")
  }
  return { method: "GET", path: `/api/session/${sessionID}/message?${query.toString()}` }
}

/** One prompt; the mission scenario spends exactly one of these. */
export function sessionPromptRequest(
  sessionID: string,
  text: string,
  delivery: "steer" | "queue" = "steer",
): RequestShape {
  return { method: "POST", path: `/api/session/${sessionID}/prompt`, body: { text, delivery } }
}

/** A read-only VCS touch; the host initializes its provider lazily on this route. */
export function vcsStatusRequest(directory: string): RequestShape {
  const query = new URLSearchParams({ "location[directory]": directory }).toString()
  return { method: "GET", path: `/api/vcs/status?${query}` }
}

/**
 * `directory` is the parent for the new checkout, not the checkout itself.
 * OpenCode returns the actual created directory.
 */
export function worktreeCreateRequest(
  projectID: string,
  parentDirectory: string,
  name = WORKTREE_NAME,
): RequestShape {
  return {
    method: "POST",
    path: "/api/worktree",
    body: { projectID, directory: parentDirectory, name },
  }
}

/** A sibling of the scratch repository, never nested inside the canonical root. */
export function linkedWorktreeParent(scratch: string): string {
  const root = resolve(scratch)
  return join(dirname(root), `${basename(root)}-linked`)
}

function objectData(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  if (isRecord(value.data)) return value.data
  return value
}

function absoluteDirectory(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) return undefined
  return resolve(value)
}

/** Validate the public location response without leaking a raw body on failure. */
export function parseLocation(value: unknown): SmokeLocation {
  const data = objectData(value)
  if (!data) throw new SmokeError("worktree", "location returned a malformed response")
  const directory = absoluteDirectory(data.directory)
  const project = isRecord(data.project) ? data.project : undefined
  const id = project?.id
  const projectDirectory = absoluteDirectory(project?.directory)
  const canonical = absoluteDirectory(project?.canonical)
  if (!directory || !project || typeof id !== "string" || id.length === 0 || !projectDirectory || !canonical) {
    throw new SmokeError("worktree", "location returned a malformed project")
  }
  return { directory, project: { id, directory: projectDirectory, canonical } }
}

/** Parse the `{ directory }` response from worktree.create. */
export function parseWorktreeDirectory(value: unknown): string {
  const data = objectData(value)
  const directory = absoluteDirectory(data?.directory)
  if (!directory) throw new SmokeError("worktree", "worktree create returned no directory")
  return directory
}

/** Parse the bare (or `{ data }`) array returned by worktree.list. */
export function parseWorktreeList(value: unknown): string[] {
  const entries = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : undefined
  if (!entries) throw new SmokeError("worktree", "worktree inventory is malformed")
  return entries.map((entry) => {
    const directory = absoluteDirectory(isRecord(entry) ? entry.directory : undefined)
    if (!directory) throw new SmokeError("worktree", "worktree inventory has a malformed entry")
    return directory
  })
}

/** The subset of `Session.Info` the mission scenario observes. */
export interface SessionObservation {
  id: string
  parentID?: string
  agent?: string
  /** The resolved working-copy directory, when the host exposes it. */
  directory?: string
  time: { created?: number; updated?: number; busy?: number; idle?: number }
}

export function parseSessionInfo(value: unknown): SessionObservation {
  const data = objectData(value)
  if (!data || typeof data.id !== "string" || data.id.length === 0) {
    throw new SmokeError("mission-session", "session lookup returned a malformed session")
  }
  const time = isRecord(data.time) ? data.time : {}
  const number = (key: string): number | undefined =>
    typeof time[key] === "number" ? (time[key] as number) : undefined
  const directory = absoluteDirectory(data.directory)
  return {
    id: data.id,
    ...(typeof data.parentID === "string" ? { parentID: data.parentID } : {}),
    ...(typeof data.agent === "string" ? { agent: data.agent } : {}),
    ...(directory !== undefined ? { directory } : {}),
    time: {
      ...(number("created") !== undefined ? { created: number("created") } : {}),
      ...(number("updated") !== undefined ? { updated: number("updated") } : {}),
      ...(number("busy") !== undefined ? { busy: number("busy") } : {}),
      ...(number("idle") !== undefined ? { idle: number("idle") } : {}),
    },
  }
}

/** `session.list` returns `{ data: [...] }`; keep the fields we classify on. */
export function parseSessionList(
  value: unknown,
  phase = "mission-coordinator",
): SessionObservation[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new SmokeError(phase, "session list returned a malformed page")
  }
  return value.data.map((entry) => parseSessionInfo(entry))
}

/**
 * Main is idle when its last busy timestamp is not newer than its last idle
 * timestamp. Undefined idle means it has never finished a turn.
 */
export function isSessionIdle(session: SessionObservation): boolean {
  const busy = session.time.busy
  const idle = session.time.idle
  if (idle === undefined) return false
  return busy === undefined || idle >= busy
}

/**
 * A linked location must resolve to the linked checkout, keep the canonical
 * project id, and still point its working-copy root at the linked root.
 */
export function assertLinkedWorktree(
  location: SmokeLocation,
  canonical: string,
  linked: string,
): void {
  const root = resolve(linked)
  if (root === resolve(canonical)) {
    throw new SmokeError("worktree", "the linked checkout resolved to the canonical root")
  }
  if (resolve(location.directory) !== root || resolve(location.project.directory) !== root) {
    throw new SmokeError("worktree", "the linked location did not resolve to its checkout")
  }
  if (resolve(location.project.canonical) !== resolve(canonical)) {
    throw new SmokeError("worktree", "the linked location does not belong to the scratch project")
  }
}

/**
 * The provider budget for the worktree-mission scenario: one main prompt that
 * delegates two independent missions. Coordinators and builders spend more.
 */
export function worktreeMissionPromptBudget(): number {
  return WORKTREE_MISSION_BUDGET
}

/** The two isolation modes `orca_delegate` accepts. */
export type MissionIsolation = "shared" | "worktree"

/**
 * The mission-record projection for an isolated mission. `baseHead` is the
 * commit the mission branch was cut from; `baseBranch` is present when the host
 * could resolve it. Paths are absolute and branches are fully qualified short
 * refs (`orca/<short mission id>`).
 */
export interface MissionWorktree {
  directory: string
  branch: string
  baseBranch?: string
  baseHead: string
  /** The base checkout's directory, when the record carries it. */
  baseDirectory?: string
}

/** Parse the mission record's `worktree` object, rejecting a malformed shape. */
export function parseMissionWorktree(value: unknown): MissionWorktree {
  if (!isRecord(value)) {
    throw new SmokeError("worktree-mission-record", "the mission worktree is not an object")
  }
  const directory = absoluteDirectory(value.directory)
  const branch = typeof value.branch === "string" ? value.branch.trim() : ""
  const baseHead = typeof value.baseHead === "string" ? value.baseHead.trim() : ""
  const baseBranch =
    typeof value.baseBranch === "string" && value.baseBranch.trim().length > 0
      ? value.baseBranch.trim()
      : undefined
  const baseDirectory = absoluteDirectory(value.baseDirectory)
  if (!directory) {
    throw new SmokeError("worktree-mission-record", "the mission worktree has no absolute directory")
  }
  if (branch.length === 0 || /\s/.test(branch)) {
    throw new SmokeError("worktree-mission-record", "the mission worktree has no branch")
  }
  if (baseHead.length === 0) {
    throw new SmokeError("worktree-mission-record", "the mission worktree has no base commit")
  }
  if (!/^[0-9a-f]{40,64}$/i.test(baseHead)) {
    throw new SmokeError("worktree-mission-record", "the mission worktree base commit is not a full id")
  }
  return {
    directory,
    branch,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    baseHead,
    ...(baseDirectory !== undefined ? { baseDirectory } : {}),
  }
}

/** One parsed checkout from `git worktree list --porcelain`. */
export interface GitWorktreeEntry {
  directory: string
  head?: string
  branch?: string
  detached: boolean
}

/** Parse `git worktree list --porcelain`; a bare or malformed block is rejected. */
export function parseGitWorktreePorcelain(text: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.length > 0)
    if (lines.length === 0) continue
    let directory: string | undefined
    let head: string | undefined
    let branch: string | undefined
    let detached = false
    for (const line of lines) {
      const separator = line.indexOf(" ")
      const key = separator < 0 ? line : line.slice(0, separator)
      const value = separator < 0 ? "" : line.slice(separator + 1)
      if (key === "worktree") directory = value
      else if (key === "HEAD") head = value
      else if (key === "branch") branch = value.replace(/^refs\/heads\//, "")
      else if (key === "detached") detached = true
    }
    const resolved = absoluteDirectory(directory)
    if (!resolved) {
      throw new SmokeError(
        "worktree-mission-git",
        "git worktree list returned an entry without an absolute worktree path",
      )
    }
    entries.push({
      directory: resolved,
      ...(head !== undefined && head.length > 0 ? { head } : {}),
      ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
      detached,
    })
  }
  if (entries.length === 0) {
    throw new SmokeError("worktree-mission-git", "git worktree list returned no checkouts")
  }
  return entries
}

/** The base scratch checkout as observed before or after the two missions. */
export interface WorktreeMissionBaseSnapshot {
  head: string
  branch: string
  status: string
  /** `git ls-files -s` for the base checkout's index. */
  index: string
  /** Mission files that exist in the base checkout (they must not). */
  files: readonly string[]
}

/** Assert the base checkout was never touched: same HEAD, branch, tree, files. */
export function assertWorktreeMissionBase(
  actual: WorktreeMissionBaseSnapshot,
  expected: WorktreeMissionBaseSnapshot,
): void {
  if (actual.head !== expected.head) {
    throw new SmokeError(
      "worktree-mission-base",
      "the base checkout HEAD changed during the mission",
    )
  }
  if (actual.branch !== expected.branch) {
    throw new SmokeError(
      "worktree-mission-base",
      `the base checkout left branch ${expected.branch} for ${actual.branch}`,
    )
  }
  if (actual.status.trim().length > 0) {
    throw new SmokeError("worktree-mission-base", "the base checkout has uncommitted changes")
  }
  if (actual.index !== expected.index) {
    throw new SmokeError("worktree-mission-base", "the base checkout index changed")
  }
  for (const file of expected.files) {
    if (actual.files.includes(file)) {
      throw new SmokeError("worktree-mission-base", `the base checkout contains ${file}`)
    }
  }
}

/** The read-model projection: git is authoritative for `baseHead`. */
export interface MissionWorktreeRef {
  directory: string
  branch: string
  baseBranch?: string
  baseHead?: string
  baseDirectory?: string
}

/** Parse the bounded `missions` RPC worktree projection (no base commit). */
export function parseMissionWorktreeRef(value: unknown): MissionWorktreeRef {
  if (!isRecord(value)) {
    throw new SmokeError("worktree-mission-record", "the mission worktree is not an object")
  }
  const directory = absoluteDirectory(value.directory)
  const branch = typeof value.branch === "string" ? value.branch.trim() : ""
  const baseBranch =
    typeof value.baseBranch === "string" && value.baseBranch.trim().length > 0
      ? value.baseBranch.trim()
      : undefined
  const baseHead =
    typeof value.baseHead === "string" && value.baseHead.trim().length > 0
      ? value.baseHead.trim()
      : undefined
  const baseDirectory = absoluteDirectory(value.baseDirectory)
  if (!directory) {
    throw new SmokeError("worktree-mission-record", "the mission worktree has no absolute directory")
  }
  if (branch.length === 0 || /\s/.test(branch)) {
    throw new SmokeError("worktree-mission-record", "the mission worktree has no branch")
  }
  return {
    directory,
    branch,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(baseHead !== undefined ? { baseHead } : {}),
    ...(baseDirectory !== undefined ? { baseDirectory } : {}),
  }
}

/** One `orca_delegate` result observed in main's transcript. */
export interface DelegateWorktreeOutput {
  missionID: string
  coordinatorSessionID: string
  isolation: MissionIsolation
  worktree?: MissionWorktree
}

function parseEmbeddedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (start < 0 || end <= start) return undefined
    try {
      return JSON.parse(text.slice(start, end + 1)) as unknown
    } catch {
      return undefined
    }
  }
}

function delegateOutputValue(part: unknown): unknown {
  if (!isRecord(part)) return undefined
  if (part.type !== "tool" && part.type !== "tool-invocation") return undefined
  const tool = part.tool ?? part.toolName ?? part.name
  if (typeof tool !== "string" || !/(?:^|\.)orca_delegate$/.test(tool)) return undefined
  const state = isRecord(part.state) ? part.state : part
  let output = state.output ?? state.result ?? part.output
  if (isRecord(output) && isRecord(output.output)) output = output.output
  if (typeof output === "string") output = parseEmbeddedJson(output)
  if (isRecord(output) && isRecord(output.output)) output = output.output
  if (typeof output === "string") output = parseEmbeddedJson(output)
  return output
}

/**
 * Extract the mission worktree records from `orca_delegate` tool output parts
 * in the main session transcript. The `missions` RPC does not expose
 * isolation/worktree, so this transcript is the host-visible record source.
 */
export function parseDelegateWorktreeOutputs(
  messages: readonly unknown[],
): DelegateWorktreeOutput[] {
  const byMission = new Map<string, DelegateWorktreeOutput>()
  for (const message of messages) {
    if (!isRecord(message)) continue
    const parts = Array.isArray(message.parts)
      ? message.parts
      : Array.isArray(message.content)
        ? message.content
        : []
    for (const part of parts) {
      const output = delegateOutputValue(part)
      if (!isRecord(output) || typeof output.missionID !== "string" || output.missionID.length === 0) {
        continue
      }
      if (
        typeof output.coordinatorSessionID !== "string" ||
        output.coordinatorSessionID.length === 0
      ) {
        throw new SmokeError(
          "worktree-mission-record",
          "an orca_delegate output has no coordinator session id",
        )
      }
      if (output.isolation !== "shared" && output.isolation !== "worktree") {
        throw new SmokeError(
          "worktree-mission-record",
          "an orca_delegate output has no valid isolation mode",
        )
      }
      const worktree =
        output.worktree === undefined ? undefined : parseMissionWorktree(output.worktree)
      byMission.set(output.missionID, {
        missionID: output.missionID,
        coordinatorSessionID: output.coordinatorSessionID,
        isolation: output.isolation,
        ...(worktree !== undefined ? { worktree } : {}),
      })
    }
  }
  return [...byMission.values()]
}

/** What a transcript worktree record must match. */
export interface MissionWorktreeRecordExpectation {
  missionID: string
  coordinatorSessionID: string
  branch: string
  directory: string
  baseHead: string
  baseBranch?: string
  baseDirectory?: string
}

/**
 * Require one worktree-isolated record per mission with all host-visible
 * worktree fields: directory, branch and base commit. An optional base branch or
 * base directory must match when the record carries it.
 */
export function assertMissionWorktreeRecords(
  records: readonly DelegateWorktreeOutput[],
  expected: readonly MissionWorktreeRecordExpectation[],
): void {
  if (records.length !== expected.length) {
    throw new SmokeError(
      "worktree-mission-record",
      `main's transcript has ${records.length} orca_delegate worktree records, expected ${expected.length}`,
    )
  }
  for (const mission of expected) {
    const record = records.find((candidate) => candidate.missionID === mission.missionID)
    if (record === undefined) {
      throw new SmokeError(
        "worktree-mission-record",
        `main's transcript has no orca_delegate output for mission ${mission.missionID}`,
      )
    }
    if (record.isolation !== "worktree") {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} was delegated as ${record.isolation}, not worktree`,
      )
    }
    if (record.coordinatorSessionID !== mission.coordinatorSessionID) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records a different coordinator session`,
      )
    }
    if (record.worktree === undefined) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} has no worktree record in the delegate output`,
      )
    }
    const worktree = record.worktree
    if (resolve(worktree.directory) !== resolve(mission.directory)) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records worktree ${worktree.directory}, expected ${mission.directory}`,
      )
    }
    if (worktree.branch !== mission.branch) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records branch ${worktree.branch}, expected ${mission.branch}`,
      )
    }
    if (worktree.baseHead !== mission.baseHead) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records a different base commit`,
      )
    }
    if (
      mission.baseBranch !== undefined &&
      worktree.baseBranch !== undefined &&
      worktree.baseBranch !== mission.baseBranch
    ) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records base branch ${worktree.baseBranch}, expected ${mission.baseBranch}`,
      )
    }
    if (
      mission.baseDirectory !== undefined &&
      worktree.baseDirectory !== undefined &&
      resolve(worktree.baseDirectory) !== resolve(mission.baseDirectory)
    ) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} records base directory ${worktree.baseDirectory}, expected ${mission.baseDirectory}`,
      )
    }
  }
}

/** Layout entries only need the bounded projection. */
export interface WorktreeMissionLayoutMission {
  missionID: string
  isolation?: MissionIsolation
  worktree?: MissionWorktreeRef
}

/**
 * Exactly two isolated missions on two distinct linked checkouts with two
 * distinct `orca/*` branches, both listed by git. Sharing a worktree or branch,
 * reusing the base checkout, or a branch outside `orca/*` fails.
 */
/** Where a linked checkout is allowed to live: inside the scratch root, outside the base. */
export interface WorktreeLayoutScope {
  baseDirectory: string
  scratchRoot: string
}

/**
 * A linked checkout must be a realpath outside the base checkout (not the base,
 * not an ancestor or descendant of it) and inside the scratch root. Symlinked
 * aliases are compared after resolving the longest existing prefix.
 */
export function assertLinkedWorktreeScope(
  directory: string,
  scope: WorktreeLayoutScope,
): void {
  const target = resolveIsolationPath(directory)
  const base = resolveIsolationPath(scope.baseDirectory)
  const root = resolveIsolationPath(scope.scratchRoot)
  if (target === base) {
    throw new SmokeError("worktree-mission-layout", "a mission worktree is the base checkout")
  }
  if (isWithin(base, target)) {
    throw new SmokeError(
      "worktree-mission-layout",
      `mission worktree ${directory} is nested inside the base checkout`,
    )
  }
  if (isWithin(target, base)) {
    throw new SmokeError(
      "worktree-mission-layout",
      `mission worktree ${directory} is an ancestor of the base checkout`,
    )
  }
  if (!isWithin(root, target)) {
    throw new SmokeError(
      "worktree-mission-layout",
      `mission worktree ${directory} is outside the scratch root`,
    )
  }
}

export function assertWorktreeMissionLayout(
  missions: readonly WorktreeMissionLayoutMission[],
  gitWorktrees: readonly GitWorktreeEntry[],
  scope?: WorktreeLayoutScope,
): void {
  if (missions.length !== 2) {
    throw new SmokeError(
      "worktree-mission-layout",
      `expected exactly two isolated missions, found ${missions.length}`,
    )
  }
  for (const entry of gitWorktrees) {
    if (
      scope !== undefined &&
      resolveIsolationPath(entry.directory) !== resolveIsolationPath(scope.baseDirectory)
    ) {
      assertLinkedWorktreeScope(entry.directory, scope)
    }
  }
  const branches = new Set<string>()
  const directories = new Set<string>()
  for (const mission of missions) {
    if (mission.isolation !== "worktree") {
      throw new SmokeError(
        "worktree-mission-layout",
        `mission ${mission.missionID} was not isolated in a worktree`,
      )
    }
    const worktree = mission.worktree
    if (worktree === undefined) {
      throw new SmokeError(
        "worktree-mission-record",
        `mission ${mission.missionID} has no worktree record`,
      )
    }
    if (
      !worktree.branch.startsWith(WORKTREE_BRANCH_PREFIX) ||
      worktree.branch.length <= WORKTREE_BRANCH_PREFIX.length
    ) {
      throw new SmokeError(
        "worktree-mission-branch",
        `mission ${mission.missionID} uses branch ${worktree.branch}, expected ${WORKTREE_BRANCH_PREFIX}<name>`,
      )
    }
    const directory = resolve(worktree.directory)
    if (directories.has(directory)) {
      throw new SmokeError(
        "worktree-mission-layout",
        "two missions share the same worktree",
      )
    }
    if (branches.has(worktree.branch)) {
      throw new SmokeError(
        "worktree-mission-branch",
        `two missions share branch ${worktree.branch}`,
      )
    }
    directories.add(directory)
    branches.add(worktree.branch)

    const entry = gitWorktrees.find((candidate) => resolve(candidate.directory) === directory)
    if (entry === undefined) {
      throw new SmokeError(
        "worktree-mission-layout",
        `mission ${mission.missionID} worktree is not a linked checkout`,
      )
    }
    if (entry.branch !== worktree.branch) {
      throw new SmokeError(
        "worktree-mission-branch",
        `worktree ${directory} is on branch ${entry.branch ?? "detached"}, expected ${worktree.branch}`,
      )
    }
    if (entry.detached) {
      throw new SmokeError(
        "worktree-mission-branch",
        `worktree ${directory} is detached instead of on ${worktree.branch}`,
      )
    }
  }
}

/** One mission branch as read back from git and from its checkout. */
export interface WorktreeBranchSnapshot {
  branch: string
  directory: string
  /** Paths tracked on the branch (`git ls-tree -r --name-only`). */
  paths: readonly string[]
  /** Exact committed content for each mission file present on the branch. */
  committed: Readonly<Record<string, string>>
  /** Exact on-disk content for each mission file present in the worktree. */
  disk: Readonly<Record<string, string>>
  /** `git rev-list --count <baseHead>..<branch>`. */
  commitsAhead: number
}

/** Which mission owns which exact file. */
export interface WorktreeMissionFileOwner {
  missionID: string
  branch: string
  directory: string
  file: string
  content: string
}

function sameExactLine(content: string | undefined, expected: string): boolean {
  return content === expected || content === `${expected}\n`
}

/**
 * Each expected file exists only in its own worktree and only on its own
 * branch, with the exact line, and each branch is at least one commit ahead of
 * base. A file duplicated onto the other branch or checkout fails.
 */
export function assertWorktreeMissionFiles(
  owners: readonly WorktreeMissionFileOwner[],
  branches: Readonly<Record<string, WorktreeBranchSnapshot>>,
  expectedFiles: readonly string[],
): void {
  if (owners.length !== 2) {
    throw new SmokeError(
      "worktree-mission-files",
      `expected two file owners, found ${owners.length}`,
    )
  }
  const seenFiles = new Set<string>()
  for (const owner of owners) {
    if (seenFiles.has(owner.file)) {
      throw new SmokeError(
        "worktree-mission-files",
        `two missions claim ${owner.file}`,
      )
    }
    seenFiles.add(owner.file)
  }
  for (const file of expectedFiles) {
    if (!seenFiles.has(file)) {
      throw new SmokeError("worktree-mission-files", `no mission produced ${file}`)
    }
  }

  for (const owner of owners) {
    const snapshot = branches[owner.branch]
    if (snapshot === undefined) {
      throw new SmokeError(
        "worktree-mission-files",
        `no branch snapshot for ${owner.branch}`,
      )
    }
    if (snapshot.branch !== owner.branch || resolve(snapshot.directory) !== resolve(owner.directory)) {
      throw new SmokeError(
        "worktree-mission-files",
        `branch ${owner.branch} is not checked out at ${owner.directory}`,
      )
    }
    if (!snapshot.paths.includes(owner.file)) {
      throw new SmokeError(
        "worktree-mission-files",
        `${owner.file} is not committed on branch ${owner.branch}`,
      )
    }
    if (!sameExactLine(snapshot.committed[owner.file], owner.content)) {
      throw new SmokeError(
        "worktree-mission-files",
        `${owner.file} does not contain exactly its line on branch ${owner.branch}`,
      )
    }
    if (!sameExactLine(snapshot.disk[owner.file], owner.content)) {
      throw new SmokeError(
        "worktree-mission-files",
        `${owner.file} is missing its exact line in worktree ${owner.directory}`,
      )
    }
    if (snapshot.commitsAhead < 1) {
      throw new SmokeError(
        "worktree-mission-files",
        `branch ${owner.branch} has no commit ahead of base`,
      )
    }
    for (const other of expectedFiles) {
      if (other === owner.file) continue
      if (snapshot.paths.includes(other)) {
        throw new SmokeError(
          "worktree-mission-placement",
          `${other} exists on the wrong branch ${owner.branch}`,
        )
      }
      if (snapshot.disk[other] !== undefined) {
        throw new SmokeError(
          "worktree-mission-placement",
          `${other} exists in the wrong worktree ${owner.directory}`,
        )
      }
    }
  }
}

/** The report fields a final delivery must carry for an isolated mission. */
export interface WorktreeFinalReport {
  branch?: string
  directory?: string
  commitsAhead?: number
  landCommand?: string
  /** Base checkout named by the landing command's `-C`. */
  landBaseDirectory?: string
  /** Branch named by the landing command's `--ff-only`. */
  landBranch?: string
}

const LANDING_PATTERN =
  /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+merge\s+--ff-only\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i

function bareLandingToken(token: string): string {
  return token.replace(/^[`"'(\[]+/, "").replace(/[`"')\],.;]+$/, "")
}

/**
 * Parse the branch, worktree path, commits-ahead count and the plugin's exact
 * landing command from a final report. The landing command must be
 * `git -C <base> merge --ff-only <branch>`; quoted and unquoted tokens are
 * accepted, but a generic merge/cherry-pick mention is not.
 */
export function parseWorktreeFinalReport(text: string): WorktreeFinalReport {
  const branch =
    text.match(/\bbranch\b[^\n]*?\b(orca\/[A-Za-z0-9._-]+)/i)?.[1] ??
    text.match(/\b(orca\/[A-Za-z0-9._-]+)\b/)?.[1]
  const directory = text.match(
    /\b(?:worktree|directory|checkout)\b[^\n]*?(\/[^\s"'`),;]+)/i,
  )?.[1]
  const aheadText =
    text.match(/(?:commits?\s+ahead(?:\s+of\s+[^\n:]+)?|ahead\s+of\s+[^\s:]+)[^\d\n]*(\d+)/i)?.[1] ??
    text.match(/(\d+)\s+commits?\s+ahead/i)?.[1]
  const landing = LANDING_PATTERN.exec(text)
  const landBaseDirectory =
    landing === null
      ? undefined
      : (landing[1] ?? landing[2] ?? bareLandingToken(landing[3]!)).trim()
  const landBranch =
    landing === null
      ? undefined
      : (landing[4] ?? landing[5] ?? bareLandingToken(landing[6]!)).trim()
  const landCommand =
    landBaseDirectory !== undefined && landBranch !== undefined
      ? `git -C ${landBaseDirectory} merge --ff-only ${landBranch}`
      : undefined
  return {
    ...(branch !== undefined ? { branch } : {}),
    ...(directory !== undefined ? { directory: resolve(directory) } : {}),
    ...(aheadText !== undefined ? { commitsAhead: Number(aheadText) } : {}),
    ...(landCommand !== undefined ? { landCommand } : {}),
    ...(landBaseDirectory !== undefined ? { landBaseDirectory } : {}),
    ...(landBranch !== undefined ? { landBranch } : {}),
  }
}

/** What a mission's final must say about its branch and checkout. */
export interface WorktreeFinalExpectation {
  branch: string
  directory: string
  /** The base checkout the landing command must target with `git -C`. */
  baseDirectory: string
  commitsAhead: number
}

/**
 * A final must name its own branch and worktree path, report the exact number
 * of commits ahead of base, and carry the plugin's landing command:
 * `git -C <expected base> merge --ff-only <expected branch>`.
 */
export function assertWorktreeFinalReport(
  report: WorktreeFinalReport,
  expected: WorktreeFinalExpectation,
): void {
  if (report.branch !== expected.branch) {
    throw new SmokeError(
      "worktree-mission-final",
      `final named branch ${report.branch ?? "none"}, expected ${expected.branch}`,
    )
  }
  if (report.directory === undefined || resolve(report.directory) !== resolve(expected.directory)) {
    throw new SmokeError(
      "worktree-mission-final",
      `final did not name worktree ${expected.directory}`,
    )
  }
  if (report.commitsAhead === undefined) {
    throw new SmokeError("worktree-mission-final", "final did not report commits ahead of base")
  }
  if (report.commitsAhead !== expected.commitsAhead) {
    throw new SmokeError(
      "worktree-mission-final",
      `final reported ${report.commitsAhead} commits ahead, expected ${expected.commitsAhead}`,
    )
  }
  if (report.landCommand === undefined) {
    throw new SmokeError("worktree-mission-final", "final has no landing command")
  }
  if (report.landBaseDirectory === undefined) {
    throw new SmokeError("worktree-mission-final", "the landing command has no -C base")
  }
  if (resolve(report.landBaseDirectory) !== resolve(expected.baseDirectory)) {
    throw new SmokeError(
      "worktree-mission-final",
      `the landing command targets ${report.landBaseDirectory}, expected ${expected.baseDirectory}`,
    )
  }
  if (report.landBranch !== expected.branch) {
    throw new SmokeError(
      "worktree-mission-final",
      `the landing command lands ${report.landBranch ?? "none"}, expected ${expected.branch}`,
    )
  }
  if (!/\bgit\b/.test(report.landCommand) || !/--ff-only/i.test(report.landCommand)) {
    throw new SmokeError(
      "worktree-mission-final",
      "the landing command is not a fast-forward git merge",
    )
  }
}

/** A final delivery's text, bound to the mission it reports on. */
export interface WorktreeMissionFinalObservation {
  text: string
}

/**
 * Exactly one final per mission, each naming its own branch/worktree/commit
 * count and carrying a land command. Two finals for one branch, a missing
 * final, or a final attributed to the wrong mission fails.
 */
export function assertWorktreeMissionFinals(
  finals: readonly WorktreeMissionFinalObservation[],
  expected: readonly (WorktreeFinalExpectation & { missionID: string })[],
): void {
  if (finals.length !== 2) {
    throw new SmokeError(
      "worktree-mission-final",
      `main received ${finals.length} finals, expected exactly 2`,
    )
  }
  const used = new Set<number>()
  for (const mission of expected) {
    const matches = finals
      .map((final, index) => ({ report: parseWorktreeFinalReport(final.text), index }))
      .filter((candidate) => candidate.report.branch === mission.branch)
    if (matches.length !== 1) {
      throw new SmokeError(
        "worktree-mission-final",
        `mission ${mission.missionID} has ${matches.length} finals naming ${mission.branch}, expected exactly 1`,
      )
    }
    const match = matches[0]!
    if (used.has(match.index)) {
      throw new SmokeError("worktree-mission-final", "two missions resolved to the same final")
    }
    used.add(match.index)
    assertWorktreeFinalReport(match.report, mission)
  }
}

/** The end state needed to prove neither worktree nor branch was deleted. */
export interface WorktreeMissionSurvival {
  missions: readonly {
    missionID: string
    branch: string
    directory: string
    file: string
    content: string
    disk: string | undefined
  }[]
  gitWorktrees: readonly GitWorktreeEntry[]
  branches: readonly string[]
}

/** Both worktrees, both branches, and both committed files still exist. */
export function assertWorktreeMissionSurvived(input: WorktreeMissionSurvival): void {
  if (input.missions.length !== 2) {
    throw new SmokeError(
      "worktree-mission-survival",
      `expected two missions at the end, found ${input.missions.length}`,
    )
  }
  for (const mission of input.missions) {
    const worktree = input.gitWorktrees.find(
      (entry) => resolve(entry.directory) === resolve(mission.directory),
    )
    if (worktree === undefined) {
      throw new SmokeError(
        "worktree-mission-survival",
        `worktree ${mission.directory} was deleted`,
      )
    }
    if (!input.branches.includes(mission.branch)) {
      throw new SmokeError(
        "worktree-mission-survival",
        `branch ${mission.branch} was deleted`,
      )
    }
    if (!sameExactLine(mission.disk, mission.content)) {
      throw new SmokeError(
        "worktree-mission-survival",
        `${mission.file} is missing from worktree ${mission.directory}`,
      )
    }
  }
}

/** The worktree scenario may spend exactly its budget, never fewer or more. */
export function assertProviderBudget(
  invocations: number,
  budget: number = PROVIDER_BUDGET,
): void {
  if (invocations !== budget) {
    throw new SmokeError("budget", `expected ${budget} provider invocations, used ${invocations}`)
  }
}

/**
 * A hard cap on prompts this harness sends. Every provider-backed phase calls
 * `spend` before sending, so an accidental second prompt fails instead of
 * silently overspending the approved budget.
 */
export class ProviderBudget {
  used = 0

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new SmokeError("budget", "provider budget must be a non-negative integer")
    }
  }

  spend(phase: string): void {
    if (this.used >= this.limit) {
      throw new SmokeError(
        "budget",
        `provider budget exhausted before ${phase} (${this.used}/${this.limit})`,
      )
    }
    this.used += 1
  }

  assert(): void {
    assertProviderBudget(this.used, this.limit)
  }
}

/** The four XDG roots OpenCode derives its data, state, cache, and config from. */
export interface XdgPaths {
  config: string
  data: string
  state: string
  cache: string
}

/** OpenCode appends `/opencode` to each XDG root. */
export interface IsolationPaths {
  config: string
  data: string
  state: string
  cache: string
}

/** Provider-backed scenarios need credentials; doctor never does. */
export function needsProviderCredentials(scenario: Scenario): boolean {
  return scenario !== "doctor"
}

/** Scratch-local XDG roots, kept under one disposable 0700 directory. */
export function scratchXdgPaths(scratch: string): XdgPaths {
  const root = resolve(scratch)
  return {
    config: join(root, "xdg-config"),
    data: join(root, "xdg-data"),
    state: join(root, "xdg-state"),
    cache: join(root, "xdg-cache"),
  }
}

/** Resolve OpenCode's per-category directories from an XDG-style environment. */
export function openCodePaths(
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir(),
): IsolationPaths {
  const xdg = (key: string, fallback: string): string =>
    env[key] !== undefined && env[key]!.length > 0 ? env[key]! : join(home, fallback)
  const dataHome = xdg("XDG_DATA_HOME", join(".local", "share"))
  const stateHome = xdg("XDG_STATE_HOME", join(".local", "state"))
  const cacheHome = xdg("XDG_CACHE_HOME", ".cache")
  const configHome = xdg("XDG_CONFIG_HOME", ".config")
  return {
    data: join(dataHome, "opencode"),
    state: join(stateHome, "opencode"),
    cache: join(cacheHome, "opencode"),
    config: join(configHome, "opencode"),
  }
}

/** The user's real OpenCode locations, before any scratch redirection. */
export function realOpenCodePaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
): IsolationPaths {
  return openCodePaths(env)
}

/**
 * realpath the longest existing prefix, then re-append the missing suffix. A
 * scratch directory may not exist yet, but a symlinked parent must still be
 * followed before the isolation comparison.
 */
export function resolveIsolationPath(path: string): string {
  let current = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing)
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * Build the server environment. Every XDG root points inside the scratch
 * directory and inherited `OPENCODE_*` overrides (notably `OPENCODE_DB`) are
 * removed so the child cannot be redirected back to the real database.
 */
export function buildServerEnv(
  scratch: string,
  parentEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue
    if (key.startsWith("OPENCODE_")) continue
    env[key] = value
  }
  const xdg = scratchXdgPaths(scratch)
  env.XDG_CONFIG_HOME = xdg.config
  env.XDG_DATA_HOME = xdg.data
  env.XDG_STATE_HOME = xdg.state
  env.XDG_CACHE_HOME = xdg.cache
  return env
}

/**
 * Hard preflight. Refuse to let the server start if its resolved data, state,
 * cache, or config directory equals or is inside the user's real counterpart,
 * or if any XDG root escaped the scratch directory (for example through a
 * symlink). This is the last line of defence before `opencode serve`.
 */
export function assertServerIsolation(
  scratch: string,
  env: Readonly<Record<string, string | undefined>>,
  real: IsolationPaths = realOpenCodePaths(),
  resolvePath: (path: string) => string = resolveIsolationPath,
): void {
  const root = resolvePath(scratch)
  const actual = openCodePaths(env, root)
  for (const key of ["data", "state", "cache", "config"] as const) {
    const candidate = resolvePath(actual[key])
    if (!isWithin(root, candidate)) {
      throw new SmokeError(
        "isolation",
        `the server ${key} directory resolves outside the scratch directory`,
      )
    }
    const forbidden = resolvePath(real[key])
    if (isWithin(forbidden, candidate)) {
      throw new SmokeError(
        "isolation",
        `the server ${key} directory resolves inside the user's real ${key} directory`,
      )
    }
  }

  const database = env.OPENCODE_DB
  if (database !== undefined && database !== ":memory:") {
    const resolved = resolvePath(database)
    if (!isWithin(root, resolved)) {
      throw new SmokeError("isolation", "OPENCODE_DB resolves outside the scratch directory")
    }
  }
}

/**
 * Reject an ORCA_SMOKE_ROOT (or any prospective scratch root) that sits inside
 * one of the user's real OpenCode directories. Run before creating anything.
 */
export function assertScratchRootIsolation(
  root: string,
  real: IsolationPaths = realOpenCodePaths(),
  resolvePath: (path: string) => string = resolveIsolationPath,
): void {
  const resolved = resolvePath(root)
  for (const key of ["data", "state", "cache", "config"] as const) {
    if (isWithin(resolvePath(real[key]), resolved)) {
      throw new SmokeError(
        "isolation",
        `the scratch root resolves inside the user's real ${key} directory`,
      )
    }
  }
}

/** Credential values from an export, so the retained log can scrub them. */
export function credentialSecrets(json: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  const secrets = new Set<string>()
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.length >= 4) secrets.add(value)
      return
    }
    if (Array.isArray(value)) {
      value.forEach(walk)
      return
    }
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key === "id" || key === "integrationID" || key === "label") continue
        walk(child)
      }
    }
  }
  walk(parsed)
  return [...secrets]
}

/**
 * One inbox enqueue or saved message, reduced to the fields the mission
 * assertions need. `metadata` is where OpenCode's native subagent synthetic
 * delivery records `source` and `childID`; the coordinator refactor is expected
 * to tag its own final delivery with a `kind` and/or `missionID`.
 */
export interface DeliveryObservation {
  sessionID: string
  id?: string
  type: string
  text: string
  /** Which host surface produced this observation. */
  channel?: "inbox" | "message" | "event"
  source?: string
  childID?: string
  state?: string
  kind?: string
  missionID?: string
}

function metadataOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function observation(
  sessionID: string,
  value: unknown,
  text: string | undefined,
  metadata: unknown,
  id: string | undefined,
  channel: "inbox" | "message" | "event",
): DeliveryObservation | undefined {
  if (!isRecord(value)) return undefined
  const type = value.type
  if (typeof type !== "string") return undefined
  const meta = metadataOf(metadata)
  const pick = (key: string): string | undefined =>
    typeof meta[key] === "string" ? (meta[key] as string) : undefined
  return {
    sessionID,
    ...(typeof id === "string" ? { id } : {}),
    type,
    channel,
    text: typeof text === "string" ? text : "",
    ...(pick("source") !== undefined ? { source: pick("source") } : {}),
    ...(pick("childID") !== undefined ? { childID: pick("childID") } : {}),
    ...(pick("state") !== undefined ? { state: pick("state") } : {}),
    ...(pick("kind") !== undefined ? { kind: pick("kind") } : {}),
    ...(pick("missionID") !== undefined ? { missionID: pick("missionID") } : {}),
  }
}

/** Reduce one `session.inbox.list` item to an observation. */
export function deliveryFromInboxItem(
  sessionID: string,
  item: unknown,
  channel: "inbox" | "event" = "inbox",
): DeliveryObservation | undefined {
  if (!isRecord(item)) return undefined
  const payload = isRecord(item.payload) ? item.payload : undefined
  return observation(
    sessionID,
    item,
    typeof payload?.text === "string" ? payload.text : undefined,
    payload?.metadata,
    typeof item.id === "string" ? item.id : undefined,
    channel,
  )
}

/** Reduce one `session.message.list` item to an observation. */
export function deliveryFromMessage(
  sessionID: string,
  message: unknown,
): DeliveryObservation | undefined {
  if (!isRecord(message)) return undefined
  return observation(
    sessionID,
    message,
    typeof message.text === "string" ? message.text : undefined,
    message.metadata,
    typeof message.id === "string" ? message.id : undefined,
    "message",
  )
}

/** An inbox list response is `{ data: [...] }`; reject anything else. */
export function parseInboxItems(value: unknown): unknown[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new SmokeError("mission-delivery", "session inbox returned a malformed list")
  }
  return value.data
}

/** A message list response is `{ data, cursor }`; reject anything else. */
export function parseMessagePage(value: unknown): {
  items: unknown[]
  next: string | undefined
} {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new SmokeError("mission-delivery", "session messages returned a malformed page")
  }
  const cursor = isRecord(value.cursor) ? value.cursor : undefined
  return {
    items: value.data,
    next: typeof cursor?.next === "string" ? cursor.next : undefined,
  }
}

/**
 * Follow `cursor.next` until the host reports no next page. A page size of at
 * most 200 is a host validation constraint, and `maxPages` keeps a broken or
 * looping cursor from running forever.
 */
export async function collectMessagePages(
  fetchPage: (cursor: string | undefined) => Promise<unknown>,
  maxPages: number = MESSAGE_PAGE_MAX,
): Promise<{ items: unknown[]; pages: number }> {
  const items: unknown[] = []
  let cursor: string | undefined
  for (let pages = 1; pages <= maxPages; pages += 1) {
    const page = parseMessagePage(await fetchPage(cursor))
    items.push(...page.items)
    if (page.next === undefined) return { items, pages }
    cursor = page.next
  }
  throw new SmokeError(
    "mission-delivery",
    `session messages exceeded the ${maxPages}-page bound`,
  )
}

/** One event from the host `/api/event` SSE stream. */
export interface RecordedEvent {
  type: string
  data: Record<string, unknown>
}

/**
 * Turn recorded `session.inbox.enqueued` events into observations. Other event
 * types carry no deliverable payload. The stream is a live cross-check on the
 * inbox/message snapshots, deduplicated by message id before counting.
 */
export function deliveriesFromEvents(events: readonly RecordedEvent[]): DeliveryObservation[] {
  const deliveries: DeliveryObservation[] = []
  for (const event of events) {
    if (event.type !== "session.inbox.enqueued") continue
    const sessionID = event.data.sessionID
    if (typeof sessionID !== "string") continue
    const delivery = deliveryFromInboxItem(sessionID, event.data.item, "event")
    if (delivery !== undefined) deliveries.push(delivery)
  }
  return deliveries
}

export interface MissionDeliveryInput {
  mainSessionID: string
  coordinatorSessionID: string
  builderSessionIDs: readonly string[]
  deliveries: readonly DeliveryObservation[]
  /** The single root prompt; it is not an unsolicited delivery. */
  rootPrompt?: string
  missionID?: string
}

export type MissionFinalOutcome = "verified" | "unverified" | "failed"

export interface MissionDeliveryCounts {
  /** Distinct builder sessions whose completion reached the coordinator. */
  coordinatorWorkerCompletions: number
  coordinatorBuilderIDs: string[]
  mainWorkerCompletions: number
  mainCoordinatorIdle: number
  mainFinal: number
  /** Outcome parsed from the one real final delivery, when exactly one arrived. */
  mainFinalOutcome?: MissionFinalOutcome
  mainStalled: number
  mainFailed: number
  mainOther: number
  mainUnsolicited: number
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}

function isWorkerCompletion(
  delivery: DeliveryObservation,
  coordinatorSessionID: string,
  builderSessionIDs: readonly string[],
): boolean {
  if (delivery.sessionID !== coordinatorSessionID) return false
  if (delivery.type !== "synthetic") return false
  if (delivery.source !== "subagent") return false
  if (delivery.childID === undefined) return false
  return builderSessionIDs.length === 0 || builderSessionIDs.includes(delivery.childID)
}

function isCoordinatorIdle(
  delivery: DeliveryObservation,
  mainSessionID: string,
  coordinatorSessionID: string | readonly string[],
): boolean {
  if (delivery.sessionID !== mainSessionID) return false
  if (delivery.kind === "idle") return true
  const coordinators = new Set(
    typeof coordinatorSessionID === "string" ? [coordinatorSessionID] : coordinatorSessionID,
  )
  if (delivery.source === "subagent" && delivery.childID !== undefined) {
    if (coordinators.has(delivery.childID)) return true
  }
  return delivery.source === "subagent" && /\bcoordinator\b[^\n]*\bidle\b/i.test(delivery.text)
}

const FINAL_LINE = /^\[orca\] Mission mis_[a-z0-9]+ finished: (verified|unverified|failed)$/
const STALLED_HEADING = /^\[orca\] Mission (mis_[a-z0-9]+) stalled\.$/
const FAILED_LINE = /^\[orca\] Mission (mis_[a-z0-9]+) failed\.$/
const DECISION_LINE =
  /^\[orca\] Decision needed — mission (mis_[a-z0-9]+) \/ decision (dec_[a-z0-9]+)$/
const ANSWER_LINE = /^\[orca\] Answer for decision (dec_[a-z0-9]+): (.*)$/
const NUDGE_PREFIX = "[orca] Coordinator check:"
const RESUME_LINE = /^\[orca\] Mission (mis_[a-z0-9]+) resumed by the human\.$/

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0] ?? ""
}

/** Mission/decision ids carried by the decision delivery's first line. */
export interface DecisionIdentity {
  missionID: string
  decisionID: string
}

/** The only acceptable decision delivery shape, from mission.ts's heading. */
export function decisionIdentity(
  delivery: DeliveryObservation,
): DecisionIdentity | undefined {
  const match = DECISION_LINE.exec(firstLine(delivery.text))
  if (match === null) return undefined
  return { missionID: match[1]!, decisionID: match[2]! }
}

/** A parsed answer prompt from mission.ts's `answerMessage`. */
export interface DecisionAnswer {
  decisionID: string
  answer: string
}

/** The decision id and exact answer text carried by the coordinator's prompt. */
export function parseDecisionAnswer(
  delivery: DeliveryObservation,
): DecisionAnswer | undefined {
  const match = ANSWER_LINE.exec(firstLine(delivery.text))
  if (match === null) return undefined
  return { decisionID: match[1]!, answer: match[2]!.trim() }
}

/** The decision id carried by the coordinator's answer prompt, if any. */
export function answerDecisionID(delivery: DeliveryObservation): string | undefined {
  return parseDecisionAnswer(delivery)?.decisionID
}

/** The coordinator check is a nudge, distinct from real work or an answer. */
export function isCoordinatorNudge(delivery: DeliveryObservation): boolean {
  return firstLine(delivery.text).startsWith(NUDGE_PREFIX)
}

/**
 * True when main produced an assistant message after the delivered decision, so
 * its turn on that decision has started/ended even if it was handled in the
 * same turn as the delegation and no newer busy watermark exists.
 */
export function decisionHasAssistantAfter(
  messages: readonly unknown[],
  decisionID: string,
): boolean {
  let seen = false
  for (const message of messages) {
    const delivery = deliveryFromMessage("", message)
    if (delivery === undefined) continue
    if (delivery.type === "user" && decisionIdentity(delivery)?.decisionID === decisionID) {
      seen = true
      continue
    }
    if (seen && delivery.type === "assistant") return true
  }
  return false
}

/** The only acceptable final shape: mission.ts's one-line outcome heading. */
function finalOutcome(delivery: DeliveryObservation): MissionFinalOutcome | undefined {
  const match = FINAL_LINE.exec(firstLine(delivery.text))
  return match?.[1] as MissionFinalOutcome | undefined
}

/** Export the final classifier so every counter shares one definition. */
export function finalDeliveryOutcome(
  delivery: DeliveryObservation,
): MissionFinalOutcome | undefined {
  return finalOutcome(delivery)
}

function isStalledNotice(delivery: DeliveryObservation): boolean {
  return STALLED_HEADING.test(firstLine(delivery.text))
}

function isFailedNotice(delivery: DeliveryObservation): boolean {
  return FAILED_LINE.test(firstLine(delivery.text))
}

/** Export the notice classifiers so every counter shares one definition. */
export const classifyStalledNotice = isStalledNotice
export const classifyFailedNotice = isFailedNotice

/** The mission id carried by a stalled or failed notice to main. */
export function noticeMissionID(delivery: DeliveryObservation): string | undefined {
  const line = firstLine(delivery.text)
  return STALLED_HEADING.exec(line)?.[1] ?? FAILED_LINE.exec(line)?.[1]
}

/** The mission id carried by a human resume prompt to the coordinator. */
export function resumeMissionID(delivery: DeliveryObservation): string | undefined {
  return RESUME_LINE.exec(firstLine(delivery.text))?.[1]
}

/** True when a coordinator prompt is the human's resume wake-up. */
export function isCoordinatorResume(delivery: DeliveryObservation): boolean {
  return resumeMissionID(delivery) !== undefined
}

/**
 * Count worker-completion, coordinator-idle and final deliveries from a
 * de-duplicated set of inbox/message observations. Root prompt and main's own
 * messages are excluded by session and exact text, never by event shape alone.
 */
/** Stable identity of a delivery's payload, independent of the observing id. */
export function deliveryContentKey(delivery: DeliveryObservation): string {
  return [
    delivery.sessionID,
    delivery.type,
    normalized(delivery.text),
    delivery.source ?? "",
    delivery.childID ?? "",
    delivery.kind ?? "",
    delivery.missionID ?? "",
  ].join("\u0000")
}

/**
 * Collapse the same delivery seen through more than one host surface.
 *
 * `/message` is authoritative for delivered items. An inbox or SSE observation
 * is kept only when no message carries the same id or the same payload, which
 * handles hosts that assign a different id per channel or omit it on the event.
 * Two genuine messages are never merged: they are both authoritative and stay
 * distinct even when their text is identical.
 */
export function mergeDeliveryChannels(
  deliveries: readonly DeliveryObservation[],
): DeliveryObservation[] {
  const messages: DeliveryObservation[] = []
  const pending: DeliveryObservation[] = []
  for (const delivery of deliveries) {
    if (delivery.channel === "message") messages.push(delivery)
    else pending.push(delivery)
  }

  const messageIDs = new Set<string>()
  const messageKeys = new Set<string>()
  const seenIDs = new Set<string>()
  const merged: DeliveryObservation[] = []

  for (const delivery of messages) {
    if (delivery.id !== undefined) {
      if (seenIDs.has(delivery.id)) continue
      seenIDs.add(delivery.id)
      messageIDs.add(delivery.id)
    }
    messageKeys.add(deliveryContentKey(delivery))
    merged.push(delivery)
  }

  // Content de-duplication among pending observations is safe: a delivery is
  // counted from messages once it is delivered, and worker counts are by
  // child id, not by repeat volume.
  const pendingKeys = new Set<string>()
  for (const delivery of pending) {
    if (delivery.id !== undefined && (messageIDs.has(delivery.id) || seenIDs.has(delivery.id))) {
      continue
    }
    const key = deliveryContentKey(delivery)
    if (messageKeys.has(key) || pendingKeys.has(key)) continue
    if (delivery.id !== undefined) seenIDs.add(delivery.id)
    pendingKeys.add(key)
    merged.push(delivery)
  }

  return merged
}

export function countMissionDeliveries(input: MissionDeliveryInput): MissionDeliveryCounts {
  const unique = mergeDeliveryChannels(input.deliveries)

  const expectedBuilders = [...new Set(input.builderSessionIDs)]
  const coordinatorBuilderIDs = [
    ...new Set(
      unique
        .filter((delivery) => isWorkerCompletion(delivery, input.coordinatorSessionID, expectedBuilders))
        .map((delivery) => delivery.childID)
        .filter((id): id is string => typeof id === "string"),
    ),
  ]

  const root = input.rootPrompt === undefined ? undefined : normalized(input.rootPrompt)
  // Assistant, idle, and switch messages are main's own activity, not inbound
  // deliveries. Only user/synthetic items can deliver work or a report to it.
  const inbound = new Set(["user", "synthetic"])
  const mainDeliveries = unique.filter(
    (delivery) =>
      delivery.sessionID === input.mainSessionID &&
      inbound.has(delivery.type) &&
      (root === undefined || normalized(delivery.text) !== root),
  )

  const mainWorkerCompletions = mainDeliveries.filter(
    (delivery) => isWorkerCompletion(delivery, input.mainSessionID, expectedBuilders),
  ).length
  const mainCoordinatorIdle = mainDeliveries.filter((delivery) =>
    isCoordinatorIdle(delivery, input.mainSessionID, input.coordinatorSessionID),
  ).length
  const other = mainDeliveries.filter(
    (delivery) =>
      !isWorkerCompletion(delivery, input.mainSessionID, expectedBuilders) &&
      !isCoordinatorIdle(delivery, input.mainSessionID, input.coordinatorSessionID),
  )
  const finals = other.filter((delivery) => finalOutcome(delivery) !== undefined)
  const stalled = other.filter(isStalledNotice)
  const failed = other.filter(isFailedNotice)
  const classified = new Set([...finals, ...stalled, ...failed])
  const unclassified = other.filter((delivery) => !classified.has(delivery))
  const mainFinal = finals.length
  const mainFinalOutcome = mainFinal === 1 ? finalOutcome(finals[0]!) : undefined

  return {
    coordinatorWorkerCompletions: coordinatorBuilderIDs.length,
    coordinatorBuilderIDs,
    mainWorkerCompletions,
    mainCoordinatorIdle,
    mainFinal,
    ...(mainFinalOutcome !== undefined ? { mainFinalOutcome } : {}),
    mainStalled: stalled.length,
    mainFailed: failed.length,
    mainOther: unclassified.length,
    // At-least-once delivery means a retry after a crash could legitimately
    // duplicate the final. This no-crash scenario asserts exactly one; that is
    // a scenario property, not a promise that delivery is at-most-once.
    mainUnsolicited: mainDeliveries.length,
  }
}

/**
 * Fail the wait loop as soon as a count is impossible for a passing run, rather
 * than waiting out the mission timeout. Missing work is not wrong yet; excess
 * or misrouted deliveries are.
 */
export function assertMissionProgress(
  counts: MissionDeliveryCounts,
  expectedBuilderIDs: readonly string[],
): void {
  if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
    throw new SmokeError(
      "mission-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion and ` +
        `${counts.mainCoordinatorIdle} coordinator-idle deliveries while the mission ran`,
    )
  }
  if (counts.mainStalled > 0 || counts.mainFailed > 0) {
    throw new SmokeError(
      "mission-notice",
      `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed mission notices`,
    )
  }
  if (counts.mainFinal > 1) {
    throw new SmokeError(
      "mission-final",
      `main received ${counts.mainFinal} final deliveries, expected exactly 1`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "mission-final",
      `main received ${counts.mainOther} deliveries that are not the real final shape`,
    )
  }
  if (counts.mainFinal === 1 && counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "mission-final",
      `final outcome was ${counts.mainFinalOutcome ?? "unrecognized"}, expected verified`,
    )
  }
  const expected = new Set(expectedBuilderIDs)
  if (expected.size > 0 && counts.coordinatorWorkerCompletions > expected.size) {
    throw new SmokeError(
      "mission-delivery",
      `coordinator received ${counts.coordinatorWorkerCompletions} worker completions, ` +
        `expected ${expected.size}`,
    )
  }
}

/**
 * Assert the mission's delivery contract. Phase names identify the exact
 * violation: worker delivery, main isolation, or final reporting.
 */
export function assertMissionDeliveries(
  counts: MissionDeliveryCounts,
  expectedBuilderIDs: readonly string[],
): void {
  const expected = [...new Set(expectedBuilderIDs)]
  const missing = expected.filter((id) => !counts.coordinatorBuilderIDs.includes(id))
  if (counts.coordinatorWorkerCompletions !== expected.length || missing.length > 0) {
    throw new SmokeError(
      "mission-delivery",
      `coordinator received ${counts.coordinatorWorkerCompletions}/${expected.length} worker completions` +
        (missing.length > 0 ? ` (missing ${missing.length})` : ""),
    )
  }
  if (counts.mainWorkerCompletions !== 0) {
    throw new SmokeError(
      "mission-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion deliveries`,
    )
  }
  if (counts.mainCoordinatorIdle !== 0) {
    throw new SmokeError(
      "mission-main-isolation",
      `main received ${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (counts.mainStalled > 0 || counts.mainFailed > 0) {
    throw new SmokeError(
      "mission-notice",
      `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed mission notices`,
    )
  }
  if (counts.mainFinal !== 1 || counts.mainOther !== 0) {
    throw new SmokeError(
      "mission-final",
      `main received ${counts.mainFinal} final deliveries (real [orca] Mission ... finished shape) ` +
        `and ${counts.mainOther} unexpected deliveries`,
    )
  }
  if (counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "mission-final",
      `final outcome was ${counts.mainFinalOutcome ?? "unrecognized"}, expected verified`,
    )
  }
  if (counts.mainUnsolicited !== 1) {
    throw new SmokeError(
      "mission-main-isolation",
      `main received ${counts.mainUnsolicited} unsolicited deliveries (expected 1 final)`,
    )
  }
}

export interface DecisionDeliveryInput {
  mainSessionID: string
  coordinatorSessionID: string
  builderSessionIDs: readonly string[]
  deliveries: readonly DeliveryObservation[]
  /** Both root prompts sent by the harness; they are not unsolicited deliveries. */
  rootPrompts?: readonly string[]
}

export interface DecisionDeliveryCounts {
  /** Decision-shaped deliveries to main. The no-crash scenario asserts exactly one. */
  mainDecisions: number
  /** Identity of the one decision delivery, when exactly one arrived. */
  decision?: DecisionIdentity
  mainWorkerCompletions: number
  mainCoordinatorIdle: number
  coordinatorWorkerCompletions: number
  coordinatorBuilderIDs: string[]
  coordinatorAnswers: number
  coordinatorAnswerIDs: string[]
  coordinatorAnswerValues: string[]
  coordinatorNudges: number
  mainFinal: number
  mainFinalOutcome?: MissionFinalOutcome
  mainStalled: number
  mainFailed: number
  mainOther: number
  /** Main's inbound messages after excluding the harness root prompts. */
  mainUnsolicited: number
}

/**
 * Count the decision round-trip's deliveries. `/message` stays authoritative
 * through `mergeDeliveryChannels`, so an inbox/SSE echo of one message is one
 * delivery while two genuine messages with identical text count twice.
 */
export function countDecisionDeliveries(input: DecisionDeliveryInput): DecisionDeliveryCounts {
  const {
    coordinatorResumes: _coordinatorResumes,
    coordinatorResumeMissionIDs: _coordinatorResumeMissionIDs,
    ...counts
  } = countMissionControlDeliveries(input)
  return counts
}

/** The shared control-channel shape for every coordinator mission scenario. */
export interface MissionControlInput {
  mainSessionID: string
  coordinatorSessionID: string
  builderSessionIDs: readonly string[]
  deliveries: readonly DeliveryObservation[]
  /** Every harness prompt sent to main; they are not unsolicited deliveries. */
  rootPrompts?: readonly string[]
}

export interface MissionControlCounts extends DecisionDeliveryCounts {
  /** Human resume wake-ups delivered to the coordinator. */
  coordinatorResumes: number
  coordinatorResumeMissionIDs: string[]
}

/**
 * Classify one mission's control deliveries from a de-duplicated set of
 * inbox/message observations. This is the single counter behind the decision,
 * stalled-resume and failed scenarios so their invariants cannot drift apart.
 */
export function countMissionControlDeliveries(
  input: MissionControlInput,
): MissionControlCounts {
  const unique = mergeDeliveryChannels(input.deliveries)
  const expectedBuilders = [...new Set(input.builderSessionIDs)]
  const inbound = new Set(["user", "synthetic"])

  const coordinatorBuilderIDs = [
    ...new Set(
      unique
        // Count every builder completion the coordinator received, so an extra
        // dispatch cannot hide behind the expected-id filter.
        .filter((delivery) => isWorkerCompletion(delivery, input.coordinatorSessionID, []))
        .map((delivery) => delivery.childID)
        .filter((id): id is string => typeof id === "string"),
    ),
  ]
  const coordinatorInbound = unique.filter(
    (delivery) =>
      delivery.sessionID === input.coordinatorSessionID && inbound.has(delivery.type),
  )
  const coordinatorAnswers = coordinatorInbound
    .map(parseDecisionAnswer)
    .filter((answer): answer is DecisionAnswer => answer !== undefined)
  const coordinatorAnswerIDs = coordinatorAnswers.map((answer) => answer.decisionID)
  const coordinatorNudges = coordinatorInbound.filter(isCoordinatorNudge).length
  const coordinatorResumeMissionIDs = coordinatorInbound
    .map(resumeMissionID)
    .filter((id): id is string => id !== undefined)

  const roots = new Set((input.rootPrompts ?? []).map(normalized))
  const mainDeliveries = unique.filter(
    (delivery) =>
      delivery.sessionID === input.mainSessionID &&
      inbound.has(delivery.type) &&
      !roots.has(normalized(delivery.text)),
  )

  const decisions = mainDeliveries
    .map((delivery) => decisionIdentity(delivery))
    .filter((identity): identity is DecisionIdentity => identity !== undefined)
  const mainWorkerCompletions = mainDeliveries.filter((delivery) =>
    isWorkerCompletion(delivery, input.mainSessionID, expectedBuilders),
  ).length
  const mainCoordinatorIdle = mainDeliveries.filter((delivery) =>
    isCoordinatorIdle(delivery, input.mainSessionID, input.coordinatorSessionID),
  ).length
  const finals = mainDeliveries.filter((delivery) => finalOutcome(delivery) !== undefined)
  const stalled = mainDeliveries.filter(isStalledNotice)
  const failed = mainDeliveries.filter(isFailedNotice)
  const other = mainDeliveries.filter(
    (delivery) =>
      decisionIdentity(delivery) === undefined &&
      finalOutcome(delivery) === undefined &&
      !isStalledNotice(delivery) &&
      !isFailedNotice(delivery) &&
      !isWorkerCompletion(delivery, input.mainSessionID, expectedBuilders) &&
      !isCoordinatorIdle(delivery, input.mainSessionID, input.coordinatorSessionID),
  )
  const mainFinal = finals.length
  const mainFinalOutcome = mainFinal === 1 ? finalOutcome(finals[0]!) : undefined

  return {
    mainDecisions: decisions.length,
    ...(decisions.length === 1 ? { decision: decisions[0] } : {}),
    mainWorkerCompletions,
    mainCoordinatorIdle,
    coordinatorWorkerCompletions: coordinatorBuilderIDs.length,
    coordinatorBuilderIDs,
    coordinatorAnswers: coordinatorAnswerIDs.length,
    coordinatorAnswerIDs,
    coordinatorAnswerValues: coordinatorAnswers.map((answer) => answer.answer),
    coordinatorNudges,
    coordinatorResumes: coordinatorResumeMissionIDs.length,
    coordinatorResumeMissionIDs,
    mainFinal,
    ...(mainFinalOutcome !== undefined ? { mainFinalOutcome } : {}),
    mainStalled: stalled.length,
    mainFailed: failed.length,
    mainOther: other.length,
    mainUnsolicited: mainDeliveries.length,
  }
}

/** One isolated mission's coordinator and its expected builder session. */
export interface WorktreeMissionCoordinator {
  missionID: string
  coordinatorSessionID: string
  builderSessionIDs: readonly string[]
}

export interface WorktreeMissionDeliveryInput {
  mainSessionID: string
  coordinators: readonly WorktreeMissionCoordinator[]
  deliveries: readonly DeliveryObservation[]
  /** The one harness prompt sent to main; it is not an unsolicited delivery. */
  rootPrompts?: readonly string[]
}

export interface WorktreeMissionDeliveryCounts {
  mainWorkerCompletions: number
  mainCoordinatorIdle: number
  mainFinal: number
  mainFinalOutcomes: MissionFinalOutcome[]
  mainStalled: number
  mainFailed: number
  mainOther: number
  mainUnsolicited: number
  /** Distinct worker completions received by each coordinator session. */
  coordinatorWorkerCompletions: Record<string, number>
  /** Child ids behind those completions, per coordinator session. */
  coordinatorBuilderIDs: Record<string, string[]>
}

/**
 * Count deliveries for two isolated missions handled by two coordinators in the
 * same main session. It reuses the mission scenario's classifiers so leakage,
 * extra finals, notices and unverified outcomes mean the same thing here.
 */
export function countWorktreeMissionDeliveries(
  input: WorktreeMissionDeliveryInput,
): WorktreeMissionDeliveryCounts {
  const unique = mergeDeliveryChannels(input.deliveries)
  const coordinatorIDs = [...new Set(input.coordinators.map((entry) => entry.coordinatorSessionID))]
  const expectedBuilders = [
    ...new Set(input.coordinators.flatMap((entry) => [...entry.builderSessionIDs])),
  ]
  const roots = new Set((input.rootPrompts ?? []).map(normalized))
  const inbound = new Set(["user", "synthetic"])

  const mainDeliveries = unique.filter(
    (delivery) =>
      delivery.sessionID === input.mainSessionID &&
      inbound.has(delivery.type) &&
      !roots.has(normalized(delivery.text)),
  )

  const finals = mainDeliveries.filter((delivery) => finalOutcome(delivery) !== undefined)
  const stalled = mainDeliveries.filter(isStalledNotice)
  const failed = mainDeliveries.filter(isFailedNotice)
  const workerToMain = mainDeliveries.filter((delivery) =>
    isWorkerCompletion(delivery, input.mainSessionID, expectedBuilders),
  )
  const idleToMain = mainDeliveries.filter((delivery) =>
    isCoordinatorIdle(delivery, input.mainSessionID, coordinatorIDs),
  )
  const classified = new Set([...finals, ...stalled, ...failed, ...workerToMain, ...idleToMain])
  const other = mainDeliveries.filter((delivery) => !classified.has(delivery))

  const coordinatorWorkerCompletions: Record<string, number> = {}
  const coordinatorBuilderIDs: Record<string, string[]> = {}
  for (const coordinator of input.coordinators) {
    const ids = [
      ...new Set(
        unique
          .filter((delivery) => isWorkerCompletion(delivery, coordinator.coordinatorSessionID, []))
          .map((delivery) => delivery.childID)
          .filter((id): id is string => typeof id === "string"),
      ),
    ]
    coordinatorBuilderIDs[coordinator.coordinatorSessionID] = ids
    coordinatorWorkerCompletions[coordinator.coordinatorSessionID] = ids.length
  }

  return {
    mainWorkerCompletions: workerToMain.length,
    mainCoordinatorIdle: idleToMain.length,
    mainFinal: finals.length,
    mainFinalOutcomes: finals.map((delivery) => finalOutcome(delivery)!),
    mainStalled: stalled.length,
    mainFailed: failed.length,
    mainOther: other.length,
    mainUnsolicited: mainDeliveries.length,
    coordinatorWorkerCompletions,
    coordinatorBuilderIDs,
  }
}

/**
 * Two verified finals reach main, no worker/coordinator-idle/stalled/failed
 * delivery leaks to it, and each coordinator receives exactly its own one
 * builder completion. A third final is an extra delivery, not a retry.
 */
export function assertWorktreeMissionDeliveries(
  counts: WorktreeMissionDeliveryCounts,
  coordinators: readonly WorktreeMissionCoordinator[],
): void {
  if (counts.mainWorkerCompletions !== 0) {
    throw new SmokeError(
      "worktree-mission-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion deliveries`,
    )
  }
  if (counts.mainCoordinatorIdle !== 0) {
    throw new SmokeError(
      "worktree-mission-main-isolation",
      `main received ${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (counts.mainStalled > 0 || counts.mainFailed > 0) {
    throw new SmokeError(
      "worktree-mission-notice",
      `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed mission notices`,
    )
  }
  if (counts.mainFinal !== 2) {
    throw new SmokeError(
      "worktree-mission-final",
      `main received ${counts.mainFinal} final deliveries, expected exactly 2`,
    )
  }
  if (
    counts.mainFinalOutcomes.length !== 2 ||
    counts.mainFinalOutcomes.some((outcome) => outcome !== "verified")
  ) {
    throw new SmokeError(
      "worktree-mission-final",
      `final outcomes were ${counts.mainFinalOutcomes.join(", ") || "none"}, expected two verified`,
    )
  }
  if (counts.mainOther !== 0) {
    throw new SmokeError(
      "worktree-mission-other",
      `main received ${counts.mainOther} deliveries that are not a verified final`,
    )
  }
  if (counts.mainUnsolicited !== 2) {
    throw new SmokeError(
      "worktree-mission-other",
      `main received ${counts.mainUnsolicited} unsolicited deliveries, expected exactly two finals`,
    )
  }
  const seen = new Set<string>()
  for (const coordinator of coordinators) {
    if (seen.has(coordinator.coordinatorSessionID)) {
      throw new SmokeError(
        "worktree-mission-layout",
        "two missions share the same coordinator session",
      )
    }
    seen.add(coordinator.coordinatorSessionID)
    const expected = [...new Set(coordinator.builderSessionIDs)]
    const received = counts.coordinatorBuilderIDs[coordinator.coordinatorSessionID] ?? []
    if (expected.length !== 1 || received.length !== 1 || received[0] !== expected[0]) {
      throw new SmokeError(
        "worktree-mission-workers",
        `coordinator ${coordinator.coordinatorSessionID} received ${received.length} worker completions, expected its one builder`,
      )
    }
  }
}

/** The first stalled window: one nudge, then exactly one stalled notice. */
export function assertStalledWindow(counts: MissionControlCounts): void {
  if (counts.coordinatorNudges !== 1) {
    throw new SmokeError(
      "stalled-nudge",
      `the coordinator received ${counts.coordinatorNudges} nudges, expected exactly 1`,
    )
  }
  if (counts.coordinatorResumes !== 0) {
    throw new SmokeError(
      "stalled-resume",
      `the coordinator received ${counts.coordinatorResumes} resume prompts before the human resumed`,
    )
  }
  if (counts.coordinatorAnswers !== 0) {
    throw new SmokeError("stalled-answer", "the coordinator received an answer before the resume")
  }
  if (counts.mainStalled !== 1) {
    throw new SmokeError(
      "stalled-notice",
      `main received ${counts.mainStalled} stalled notices, expected exactly 1`,
    )
  }
  if (counts.mainFailed > 0) {
    throw new SmokeError("stalled-notice", `main received ${counts.mainFailed} failed notices`)
  }
  if (counts.mainFinal > 0) {
    throw new SmokeError("stalled-final", "main received a final before the resume")
  }
  if (counts.mainDecisions > 0) {
    throw new SmokeError("stalled-decision", "main received a decision from a no-op mission")
  }
  if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
    throw new SmokeError(
      "stalled-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion and ` +
        `${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "stalled-other",
      `main received ${counts.mainOther} unsolicited deliveries other than the stalled notice`,
    )
  }
  if (counts.mainUnsolicited !== 1) {
    throw new SmokeError(
      "stalled-other",
      `main received ${counts.mainUnsolicited} unsolicited deliveries, expected only the stalled notice`,
    )
  }
}

/** After the human resume: one resume, one verified final, no second nudge. */
export function assertStalledResumeComplete(
  counts: MissionControlCounts,
  builderSessionIDs: readonly string[] = [],
): void {
  if (counts.coordinatorNudges !== 1) {
    throw new SmokeError(
      "stalled-nudge",
      `the coordinator received ${counts.coordinatorNudges} nudges, expected exactly 1`,
    )
  }
  if (counts.coordinatorResumes !== 1) {
    throw new SmokeError(
      "stalled-resume",
      `the coordinator received ${counts.coordinatorResumes} resume prompts, expected exactly 1`,
    )
  }
  if (counts.coordinatorAnswers !== 0) {
    throw new SmokeError("stalled-answer", "the coordinator received an answer in a stalled-resume mission")
  }
  if (counts.mainStalled !== 1) {
    throw new SmokeError(
      "stalled-notice",
      `main received ${counts.mainStalled} stalled notices, expected exactly 1`,
    )
  }
  if (counts.mainFailed > 0) {
    throw new SmokeError("stalled-notice", `main received ${counts.mainFailed} failed notices`)
  }
  if (counts.mainDecisions > 0) {
    throw new SmokeError("stalled-decision", "main received a decision from a no-op mission")
  }
  if (counts.mainFinal !== 1) {
    throw new SmokeError(
      "stalled-final",
      `main received ${counts.mainFinal} final deliveries, expected exactly 1`,
    )
  }
  if (counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "stalled-final",
      `final outcome was ${counts.mainFinalOutcome ?? "unrecognized"}, expected verified`,
    )
  }
  if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
    throw new SmokeError(
      "stalled-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion and ` +
        `${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "stalled-other",
      `main received ${counts.mainOther} deliveries that are not the stalled notice or final`,
    )
  }
  if (counts.mainUnsolicited !== 2) {
    throw new SmokeError(
      "stalled-other",
      `main received ${counts.mainUnsolicited} unsolicited deliveries, expected stalled notice + final`,
    )
  }
  const expected = [...new Set(builderSessionIDs)]
  const missing = expected.filter((id) => !counts.coordinatorBuilderIDs.includes(id))
  if (
    (expected.length > 0 && counts.coordinatorWorkerCompletions !== expected.length) ||
    missing.length > 0
  ) {
    throw new SmokeError(
      "stalled-workers",
      `coordinator received ${counts.coordinatorWorkerCompletions}/${expected.length} worker completions`,
    )
  }
}

/**
 * The terminal shape of a coordinated single-run mission: exactly one run,
 * exactly one order, exactly one worker session, and exactly one worker
 * completion observed at the coordinator. Callers use this before reading
 * `runs[0]` so a second run or order cannot hide behind the first.
 */
export function assertSingleRunMission(
  runs: readonly RunLike[],
  builderSessionIDs: readonly string[],
  coordinatorWorkerCompletions: number,
): RunLike {
  if (runs.length !== 1) {
    throw new SmokeError(
      "mission-single-run",
      `expected exactly one run, found ${runs.length}`,
    )
  }
  const run = runs[0]!
  if (run.orders.length !== 1) {
    throw new SmokeError(
      "mission-single-order",
      `expected exactly one order in the run, found ${run.orders.length}`,
    )
  }
  const uniqueBuilders = [...new Set(builderSessionIDs)]
  if (uniqueBuilders.length !== 1) {
    throw new SmokeError(
      "mission-single-worker",
      `expected exactly one worker session, found ${uniqueBuilders.length}`,
    )
  }
  const childSessionID = run.orders[0]!.childSessionID
  if (childSessionID === undefined || !uniqueBuilders.includes(childSessionID)) {
    throw new SmokeError(
      "mission-single-worker",
      "the run's order is not bound to the one worker session",
    )
  }
  if (coordinatorWorkerCompletions !== 1) {
    throw new SmokeError(
      "mission-single-worker",
      `coordinator received ${coordinatorWorkerCompletions} worker completions, expected exactly 1`,
    )
  }
  return run
}

/** A failed mission wakes main once, and never with a decision or final. */
export function assertFailedWindow(counts: MissionControlCounts): void {
  if (counts.mainFailed !== 1) {
    throw new SmokeError(
      "failed-notice",
      `main received ${counts.mainFailed} failed notices, expected exactly 1`,
    )
  }
  if (counts.mainStalled > 0) {
    throw new SmokeError("failed-notice", `main received ${counts.mainStalled} stalled notices`)
  }
  if (counts.mainFinal > 0) {
    throw new SmokeError("failed-final", "main received a final after the failure notice")
  }
  if (counts.mainDecisions > 0) {
    throw new SmokeError("failed-decision", "main received a decision after the failure notice")
  }
  if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
    throw new SmokeError(
      "failed-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion and ` +
        `${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "failed-other",
      `main received ${counts.mainOther} unsolicited deliveries other than the failed notice`,
    )
  }
  if (counts.mainUnsolicited !== 1) {
    throw new SmokeError(
      "failed-other",
      `main received ${counts.mainUnsolicited} unsolicited deliveries, expected only the failed notice`,
    )
  }
}

/**
 * A restart must not replay a delivered item. Comparing the multiset of
 * content keys is stricter than comparing counts: a duplicate decision plus a
 * lost final keeps the count stable but changes the keys. Runtime callers pass
 * `inboundOnly` and the two session ids so assistant turns produced at
 * different times are not mistaken for redelivered control items.
 */
export function assertNoReplayedDeliveries(
  before: readonly DeliveryObservation[],
  after: readonly DeliveryObservation[],
  options: {
    sessionIDs?: readonly string[]
    rootPrompts?: readonly string[]
    inboundOnly?: boolean
  } = {},
): void {
  const sessions = options.sessionIDs === undefined ? undefined : new Set(options.sessionIDs)
  const roots = new Set((options.rootPrompts ?? []).map(normalized))
  const inbound = new Set(["user", "synthetic"])
  const relevant = (list: readonly DeliveryObservation[]): DeliveryObservation[] =>
    list.filter(
      (delivery) =>
        (sessions === undefined || sessions.has(delivery.sessionID)) &&
        (!options.inboundOnly || inbound.has(delivery.type)) &&
        !roots.has(normalized(delivery.text)),
    )
  const keyOf = (delivery: DeliveryObservation): string => deliveryContentKey(delivery)
  const sorted = (list: readonly DeliveryObservation[]): string[] =>
    list.map(keyOf).sort()
  const left = sorted(mergeDeliveryChannels(relevant(before)))
  const right = sorted(mergeDeliveryChannels(relevant(after)))
  if (left.length !== right.length) {
    throw new SmokeError(
      "restart-redelivery",
      `the restart changed deliveries from ${left.length} to ${right.length}`,
    )
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      throw new SmokeError("restart-redelivery", "the restart replayed or changed a delivery")
    }
  }
}

/**
 * The decision round-trip after a server restart: the same mission ids, the
 * same one decision, no nudge/stall while the decision waits, then one answer
 * and one verified final.
 */
export function assertRestartDecisionComplete(
  counts: MissionControlCounts,
  expected: { missionID: string; decisionID: string; answer: string; builderSessionIDs: readonly string[] },
): void {
  if (counts.mainDecisions !== 1) {
    throw new SmokeError(
      "restart-decision",
      `main received ${counts.mainDecisions} decision deliveries after restart, expected exactly 1`,
    )
  }
  if (counts.decision?.missionID !== expected.missionID) {
    throw new SmokeError("restart-mission", "the decision named a different mission after restart")
  }
  if (counts.decision?.decisionID !== expected.decisionID) {
    throw new SmokeError("restart-decision", "the decision id changed after restart")
  }
  if (counts.mainStalled > 0 || counts.mainFailed > 0) {
    throw new SmokeError(
      "restart-notice",
      `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed notices while a decision waited`,
    )
  }
  if (counts.coordinatorNudges > 0) {
    throw new SmokeError(
      "restart-nudge",
      `the coordinator received ${counts.coordinatorNudges} nudges while the decision waited`,
    )
  }
  if (counts.coordinatorAnswers !== 1) {
    throw new SmokeError(
      "restart-answer",
      `the coordinator received ${counts.coordinatorAnswers} answers, expected exactly 1`,
    )
  }
  if (counts.coordinatorAnswerIDs[0] !== expected.decisionID) {
    throw new SmokeError("restart-answer", "the answer named a different decision")
  }
  if (counts.coordinatorAnswerValues[0] !== expected.answer) {
    throw new SmokeError("restart-answer", "the answer text changed")
  }
  if (counts.mainFinal !== 1 || counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "restart-final",
      `main received ${counts.mainFinal} finals (${counts.mainFinalOutcome ?? "none"}), expected one verified`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "restart-other",
      `main received ${counts.mainOther} deliveries that are not the decision or final`,
    )
  }
  if (counts.mainUnsolicited !== 2) {
    throw new SmokeError(
      "restart-other",
      `main received ${counts.mainUnsolicited} unsolicited deliveries, expected decision + final`,
    )
  }
  const expectedBuilders = [...new Set(expected.builderSessionIDs)]
  const missing = expectedBuilders.filter((id) => !counts.coordinatorBuilderIDs.includes(id))
  if (
    expectedBuilders.length === 0 ||
    counts.coordinatorWorkerCompletions !== expectedBuilders.length ||
    missing.length > 0
  ) {
    throw new SmokeError(
      "restart-workers",
      `coordinator received ${counts.coordinatorWorkerCompletions}/${expectedBuilders.length} worker completions`,
    )
  }
}

/**
 * After the restart and the answer, every pre-restart run id must still exist,
 * the mission/decision ids must be unchanged, and the settled mission must have
 * exactly the expected number of runs (two for the decision round-trip).
 */
export function assertRestartRunsSurvived(
  expected: {
    runIDs: readonly string[]
    missionID: string
    decisionID: string
    expectedRunCount: number
  },
  actual: {
    runIDs: readonly string[]
    missionID?: string
    decisionID?: string
  },
): void {
  if (actual.missionID !== expected.missionID) {
    throw new SmokeError(
      "restart-mission",
      "the mission id changed after the restart and answer",
    )
  }
  if (actual.decisionID !== expected.decisionID) {
    throw new SmokeError(
      "restart-decision",
      "the decision id changed after the restart and answer",
    )
  }
  if (actual.runIDs.length !== expected.expectedRunCount) {
    throw new SmokeError(
      "restart-run-count",
      `the settled mission has ${actual.runIDs.length} runs, expected ${expected.expectedRunCount}`,
    )
  }
  const missing = [...new Set(expected.runIDs)].filter((id) => !actual.runIDs.includes(id))
  if (missing.length > 0) {
    throw new SmokeError(
      "restart-runs",
      `${missing.length} pre-restart run ids are missing after the answer`,
    )
  }
}

/**
 * A saved decision observation. Written to `decision-observation.json` on both
 * success and failure so the classification/counting can be re-run offline with
 * `--replay <file>` without spending another provider call. A retained scrubbed
 * scratch DB keeps the same evidence beside this file after a failed run.
 */
export interface DecisionReplayDump {
  scenario?: string
  /**
   * Which window the dump captured. `open`/`complete` belong to decision and
   * restart, `stalled` to the stalled-resume window, and `failure` is evidence
   * only (classification is still replayable).
   */
  stage?: "open" | "complete" | "failure" | "stalled"
  mainSessionID: string
  coordinatorSessionID: string
  builderSessionIDs: string[]
  rootPrompts: string[]
  missionID?: string
  decisionID?: string
  answer?: string
  runIDs?: string[]
  runs?: RunLike[]
  deliveries: DeliveryObservation[]
}

function isDeliveryObservation(value: unknown): value is DeliveryObservation {
  if (!isRecord(value)) return false
  if (typeof value.sessionID !== "string") return false
  if (typeof value.type !== "string") return false
  if (typeof value.text !== "string") return false
  if (
    value.channel !== undefined &&
    value.channel !== "inbox" &&
    value.channel !== "message" &&
    value.channel !== "event"
  ) {
    return false
  }
  for (const key of ["id", "source", "childID", "state", "kind", "missionID"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false
  }
  return true
}

/** Validate a saved dump before feeding it to the pure classifiers. */
export function parseDecisionReplayDump(value: unknown): DecisionReplayDump {
  if (!isRecord(value)) {
    throw new SmokeError("replay", "the replay dump is not a JSON object")
  }
  const requiredStrings = ["mainSessionID", "coordinatorSessionID"] as const
  for (const key of requiredStrings) {
    if (typeof value[key] !== "string" || value[key].length === 0) {
      throw new SmokeError("replay", `the replay dump has no ${key}`)
    }
  }
  if (!Array.isArray(value.builderSessionIDs) || value.builderSessionIDs.some((id) => typeof id !== "string")) {
    throw new SmokeError("replay", "the replay dump has no builderSessionIDs string array")
  }
  if (!Array.isArray(value.rootPrompts) || value.rootPrompts.some((text) => typeof text !== "string")) {
    throw new SmokeError("replay", "the replay dump has no rootPrompts string array")
  }
  if (!Array.isArray(value.deliveries) || !value.deliveries.every(isDeliveryObservation)) {
    throw new SmokeError("replay", "the replay dump has an invalid deliveries array")
  }
  if (
    value.stage !== undefined &&
    !["open", "complete", "failure", "stalled"].includes(String(value.stage))
  ) {
    throw new SmokeError("replay", `the replay dump has an unknown stage ${String(value.stage)}`)
  }
  if (value.runs !== undefined && !Array.isArray(value.runs)) {
    throw new SmokeError("replay", "the replay dump has an invalid runs array")
  }
  for (const key of ["missionID", "decisionID", "answer", "scenario"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new SmokeError("replay", `the replay dump has an invalid ${key}`)
    }
  }
  const dump = value as unknown as DecisionReplayDump
  return dump
}

export interface DecisionReplayResult {
  counts: MissionControlCounts
  stage: DecisionReplayDump["stage"]
}

/**
 * Re-run the decision scenario's classification and assertions over a saved
 * dump. This is pure: no server, credentials, or provider call.
 */
export function replayDecisionDump(value: unknown): DecisionReplayResult {
  const dump = parseDecisionReplayDump(value)

  if (dump.scenario === "stalled-resume") {
    const counts = countMissionControlDeliveries(dump)
    if (dump.stage === "stalled") {
      assertStalledWindow(counts)
    } else if (dump.stage === "complete") {
      assertStalledResumeComplete(counts, dump.builderSessionIDs)
    }
    return { counts, stage: dump.stage }
  }
  if (dump.scenario === "failed") {
    const counts = countMissionControlDeliveries(dump)
    assertFailedWindow(counts)
    return { counts, stage: dump.stage }
  }
  if (dump.scenario === "restart") {
    const counts = countMissionControlDeliveries(dump)
    if (dump.stage === "complete") {
      if (dump.missionID === undefined || dump.decisionID === undefined || dump.answer === undefined) {
        throw new SmokeError("replay", "a restart dump needs missionID, decisionID and answer")
      }
      assertRestartDecisionComplete(counts, {
        missionID: dump.missionID,
        decisionID: dump.decisionID,
        answer: dump.answer,
        builderSessionIDs: dump.builderSessionIDs,
      })
      if (dump.runs !== undefined) assertDecisionRuns(dump.runs)
    }
    return { counts, stage: dump.stage }
  }

  const counts = countMissionControlDeliveries(dump)
  if (dump.stage === "complete") {
    if (dump.decisionID === undefined || dump.answer === undefined) {
      throw new SmokeError("replay", "a complete dump needs decisionID and answer")
    }
    assertDecisionComplete(counts, dump.decisionID, dump.answer, dump.builderSessionIDs)
    if (dump.runs !== undefined) assertDecisionRuns(dump.runs)
  } else if (dump.stage === "open") {
    assertDecisionOpen(counts)
    if (dump.runs !== undefined) assertDecisionOpenScope(dump.runs, dump.builderSessionIDs)
  }
  return { counts, stage: dump.stage }
}

/**
 * Fail-fast check for impossible delivery states while waiting. `open` is the
 * window between the decision delivery and prompt 2: any answer there is
 * premature, and any nudge/stalled notice means the coordinator mishandled the
 * open decision.
 */
export function assertDecisionProgress(
  counts: DecisionDeliveryCounts,
  stage: "open" | "complete" = "open",
): void {
  if (counts.mainDecisions > 1) {
    throw new SmokeError(
      "decision-delivery",
      `main received ${counts.mainDecisions} decision deliveries, expected exactly 1`,
    )
  }
  if (counts.mainStalled > 0 || counts.mainFailed > 0) {
    throw new SmokeError(
      "decision-notice",
      `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed notices`,
    )
  }
  if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
    throw new SmokeError(
      "decision-main-isolation",
      `main received ${counts.mainWorkerCompletions} worker-completion and ` +
        `${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
    )
  }
  if (stage === "open") {
    if (counts.coordinatorNudges > 0) {
      throw new SmokeError(
        "decision-nudge",
        `the coordinator received ${counts.coordinatorNudges} coordinator-check nudges while the decision was open`,
      )
    }
    if (counts.coordinatorAnswers > 0) {
      throw new SmokeError(
        "decision-premature-answer",
        `the coordinator received an answer before prompt 2 was sent`,
      )
    }
    if (counts.mainFinal > 0) {
      throw new SmokeError(
        "decision-final",
        `main received a final delivery while the decision was still open`,
      )
    }
    return
  }
  if (counts.coordinatorAnswers > 1) {
    throw new SmokeError(
      "decision-answer",
      `the coordinator received ${counts.coordinatorAnswers} answers, expected exactly 1`,
    )
  }
  if (counts.mainFinal > 1) {
    throw new SmokeError(
      "decision-final",
      `main received ${counts.mainFinal} final deliveries, expected exactly 1`,
    )
  }
  if (counts.mainFinal === 1 && counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "decision-final",
      `final outcome was ${counts.mainFinalOutcome ?? "unrecognized"}, expected verified`,
    )
  }
  if (counts.mainOther > 0) {
    throw new SmokeError(
      "decision-final",
      `main received ${counts.mainOther} deliveries that are not the decision or final shape`,
    )
  }
}

/** Terminal assertion for the window before prompt 2. */
export function assertDecisionOpen(counts: DecisionDeliveryCounts): void {
  assertDecisionProgress(counts, "open")
  if (counts.mainDecisions !== 1) {
    throw new SmokeError(
      "decision-delivery",
      `main received ${counts.mainDecisions} decision deliveries, expected exactly 1`,
    )
  }
}

/**
 * The open window must hold at most the first dispatch. A second run or builder
 * before the answer is premature work, not a transient state to wait out.
 */
export function assertDecisionOpenScope(
  runs: readonly RunLike[],
  builderSessionIDs: readonly string[],
  options: { requireOne?: boolean } = {},
): void {
  if (runs.length > 1) {
    throw new SmokeError(
      "decision-premature-dispatch",
      `the coordinator created ${runs.length} runs before the answer arrived`,
    )
  }
  for (const run of runs) {
    if (run.orders.length !== 1) {
      throw new SmokeError(
        "decision-premature-dispatch",
        `the run before the answer holds ${run.orders.length} orders, expected exactly 1`,
      )
    }
  }
  if (builderSessionIDs.length > 1) {
    throw new SmokeError(
      "decision-premature-dispatch",
      `the coordinator created ${builderSessionIDs.length} builder sessions before the answer arrived`,
    )
  }
  if (options.requireOne) {
    if (runs.length !== 1) {
      throw new SmokeError(
        "decision-premature-dispatch",
        `expected exactly one run before the answer, found ${runs.length}`,
      )
    }
    if (builderSessionIDs.length !== 1) {
      throw new SmokeError(
        "decision-premature-dispatch",
        `expected exactly one builder session before the answer, found ${builderSessionIDs.length}`,
      )
    }
  }
}

/** Terminal assertion after prompt 2: one answer, one verified final, two total. */
export function assertDecisionComplete(
  counts: DecisionDeliveryCounts,
  expectedDecisionID: string,
  expectedAnswer: string,
  builderSessionIDs: readonly string[],
): void {
  assertDecisionProgress(counts, "complete")
  if (counts.mainDecisions !== 1) {
    throw new SmokeError(
      "decision-delivery",
      `main received ${counts.mainDecisions} decision deliveries, expected exactly 1`,
    )
  }
  if (counts.coordinatorAnswers !== 1) {
    throw new SmokeError(
      "decision-answer",
      `the coordinator received ${counts.coordinatorAnswers} answers, expected exactly 1`,
    )
  }
  if (counts.coordinatorAnswerIDs[0] !== expectedDecisionID) {
    throw new SmokeError("decision-answer", "the answer named a different decision")
  }
  if (counts.coordinatorAnswerValues[0] !== expectedAnswer) {
    throw new SmokeError(
      "decision-answer",
      `the answer text was ${JSON.stringify(counts.coordinatorAnswerValues[0] ?? "")}, expected ${JSON.stringify(expectedAnswer)}`,
    )
  }
  if (counts.mainFinal !== 1) {
    throw new SmokeError(
      "decision-final",
      `main received ${counts.mainFinal} final deliveries, expected exactly 1`,
    )
  }
  if (counts.mainFinalOutcome !== "verified") {
    throw new SmokeError(
      "decision-final",
      `final outcome was ${counts.mainFinalOutcome ?? "unrecognized"}, expected verified`,
    )
  }
  if (counts.mainUnsolicited !== 2) {
    throw new SmokeError(
      "decision-main-isolation",
      `main received ${counts.mainUnsolicited} unsolicited deliveries (expected decision + final)`,
    )
  }
  const expectedBuilders = [...new Set(builderSessionIDs)]
  const missing = expectedBuilders.filter(
    (id) => !counts.coordinatorBuilderIDs.includes(id),
  )
  if (
    expectedBuilders.length === 0 ||
    counts.coordinatorWorkerCompletions !== expectedBuilders.length ||
    missing.length > 0
  ) {
    throw new SmokeError(
      "decision-workers",
      `coordinator received ${counts.coordinatorWorkerCompletions}/${expectedBuilders.length} worker completions`,
    )
  }
}

/** A post-edit view must be stale, must omit the verdict, and must not be rewritten. */
export function assertStaleWorktreeView(
  run: RunLike,
  expected: { revision: number; file: string },
): void {
  if (run.revision !== expected.revision) {
    throw new SmokeError(
      "stale",
      `run revision changed after the edit (${run.revision} != ${expected.revision})`,
    )
  }
  const order = run.orders[0]
  if (run.orders.length !== 1 || order === undefined) {
    throw new SmokeError("stale", "the persisted run does not have exactly one order")
  }
  if (order.stale !== true) throw new SmokeError("stale", "the edited worktree was not marked stale")
  if (Object.hasOwn(order, "verdict")) {
    throw new SmokeError("stale", "a stale order still exposed a verdict")
  }
  if (order.stage !== "verified") {
    throw new SmokeError("stale", `the stale order lost its verified stage (${order.stage})`)
  }
  if (!Array.isArray(order.changedFiles) || !order.changedFiles.includes(expected.file)) {
    throw new SmokeError("stale", `the stale order lost attribution for ${expected.file}`)
  }
}

/** A bounded projection of the `missions` RPC used by the lifecycle scenarios. */
export interface MissionTimelineObservation {
  id: string
  state: string
  notices: string[]
  finalOutcome?: string
  coordinatorSessionID?: string
  isolation?: MissionIsolation
  worktree?: MissionWorktreeRef
  runs: Array<{
    id: string
    verdict?: string
    orders: Array<{ id: string; stage: string; verdict?: string; stale?: boolean }>
  }>
}

/** Parse the `missions` RPC output without inventing state it does not carry. */
export function parseMissionTimelines(value: unknown): MissionTimelineObservation[] {
  const output = rpcOutput(value)
  if (!isRecord(output) || !Array.isArray(output.missions)) {
    throw new SmokeError("mission-timeline", "missions RPC returned a malformed list")
  }
  return output.missions.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.state !== "string") {
      throw new SmokeError("mission-timeline", "missions RPC returned a malformed mission")
    }
    const notices = Array.isArray(entry.notices)
      ? entry.notices.flatMap((notice) =>
          isRecord(notice) && typeof notice.kind === "string" ? [notice.kind] : [],
        )
      : []
    const runs = Array.isArray(entry.runs)
      ? entry.runs.flatMap((run) => {
          if (!isRecord(run) || typeof run.id !== "string") return []
          const orders = Array.isArray(run.orders)
            ? run.orders.flatMap((order) => {
                if (!isRecord(order) || typeof order.id !== "string") return []
                return [
                  {
                    id: order.id,
                    stage: typeof order.stage === "string" ? order.stage : "unknown",
                    ...(typeof order.verdict === "string" ? { verdict: order.verdict } : {}),
                    ...(typeof order.stale === "boolean" ? { stale: order.stale } : {}),
                  },
                ]
              })
            : []
          return [
            {
              id: run.id,
              ...(typeof run.verdict === "string" ? { verdict: run.verdict } : {}),
              orders,
            },
          ]
        })
      : []
    const final =
      isRecord(entry.final) && typeof entry.final.outcome === "string"
        ? entry.final.outcome
        : undefined
    if (
      entry.isolation !== undefined &&
      entry.isolation !== "shared" &&
      entry.isolation !== "worktree"
    ) {
      throw new SmokeError("mission-timeline", "missions RPC returned an unknown isolation mode")
    }
    return {
      id: entry.id,
      state: entry.state,
      notices,
      ...(final !== undefined ? { finalOutcome: final } : {}),
      ...(typeof entry.coordinatorSessionID === "string"
        ? { coordinatorSessionID: entry.coordinatorSessionID }
        : {}),
      ...(entry.isolation !== undefined
        ? { isolation: entry.isolation as MissionIsolation }
        : {}),
      ...(entry.worktree !== undefined
        ? { worktree: parseMissionWorktreeRef(entry.worktree) }
        : {}),
      runs,
    }
  })
}

/** Find one mission timeline and require its lifecycle state. */
export function assertMissionState(
  timelines: readonly MissionTimelineObservation[],
  missionID: string,
  expected: string,
): MissionTimelineObservation {
  const mission = timelines.find((entry) => entry.id === missionID)
  if (mission === undefined) {
    throw new SmokeError("mission-state", `mission ${missionID} is missing from the timeline`)
  }
  if (mission.state !== expected) {
    throw new SmokeError(
      "mission-state",
      `mission ${missionID} is ${mission.state}, expected ${expected}`,
    )
  }
  return mission
}

/** Diagnostics are per server context; a restart must not replay the old run. */
export function assertNoReplayedRunEvents(
  events: readonly DiagnosticEvent[],
  runID: string,
): void {
  const replayed = events.filter((event) => event.runID === runID)
  if (replayed.length > 0) {
    throw new SmokeError("restart", `a restart replayed ${replayed.length} run diagnostics`)
  }
}

/** The scratch config points at this source worktree and keeps diagnostics opt-in. */
export function buildSmokeConfig(
  sourceRoot: string,
  pluginDir: string = sourceRoot,
): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    default_agent: CANONICAL_AGENT,
    agents: Object.fromEntries(
      [
        "orca",
        COORDINATOR_AGENT,
        "orca-builder",
        "orca-general",
        "orca-reviewer",
        "orca-researcher",
      ].map((id) => [id, { model: `${CANONICAL_MODEL.providerID}/${CANONICAL_MODEL.id}` }]),
    ),
    plugins: [
      {
        package: pluginDir,
        options: {
          diagnostics: {
            enabled: true,
            level: "info",
            console: false,
            maxEvents: 2000,
          },
          // An empty acceptance list is still a read-only order. A non-mutating
          // VCS check supplies the evidence orca_verify requires without turning
          // the smoke into a writing run.
          defaultChecks: [DEFAULT_CHECK],
        },
      },
    ],
  }
}

/** The doctor report has a closed set of names and must be fully healthy. */
export function assertDoctorReport(value: unknown): DoctorReport {
  if (!isRecord(value) || typeof value.ok !== "boolean" || !Array.isArray(value.checks)) {
    throw new SmokeError("doctor", "doctor returned a malformed report")
  }

  const expected = new Set<string>(DOCTOR_CHECK_NAMES)
  const seen = new Set<string>()
  const failures: string[] = []

  for (const raw of value.checks) {
    if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.ok !== "boolean") {
      throw new SmokeError("doctor", "doctor returned a malformed check")
    }
    if (!expected.has(raw.name)) {
      throw new SmokeError("doctor", "doctor returned an unexpected check name")
    }
    if (seen.has(raw.name)) {
      throw new SmokeError("doctor", "doctor returned a duplicate check name")
    }
    seen.add(raw.name)
    if (!raw.ok) {
      const code =
        typeof raw.code === "string" && DOCTOR_CODES.has(raw.code) ? raw.code : "failed"
      failures.push(`${raw.name}:${code}`)
    }
  }

  const missing = [...expected].filter((name) => !seen.has(name))
  if (missing.length > 0) {
    throw new SmokeError("doctor", `doctor omitted checks: ${missing.join(",")}`)
  }
  if (value.ok !== true || failures.length > 0) {
    throw new SmokeError(
      "doctor",
      `doctor reported unhealthy: ${failures.length > 0 ? failures.join(",") : "report.ok=false"}`,
    )
  }

  return { ok: true, checks: value.checks as DoctorCheck[] }
}

function assertNoForbidden(
  value: unknown,
  location: string,
  forbiddenValues: readonly string[],
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertNoForbidden(entry, `${location}[${index}]`, forbiddenValues),
    )
    return
  }
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
        throw new SmokeError("diagnostics", `diagnostics redaction failed at ${location}`)
      }
      assertNoForbidden(child, `${location}.${key}`, forbiddenValues)
    }
    return
  }
  if (typeof value !== "string") return

  for (const forbidden of forbiddenValues) {
    if (forbidden.length >= 4 && value.includes(forbidden)) {
      throw new SmokeError("diagnostics", `diagnostics redaction failed at ${location}`)
    }
  }
  if (/[\\/]/.test(value) || /^https?:\/\//i.test(value)) {
    throw new SmokeError("diagnostics", `diagnostics redaction failed at ${location}`)
  }
}

/**
 * Validate the exported envelope against the closed event/data allowlist and
 * scan every key and string value for prompts, commands, paths, contents, raw
 * session ids, the admin password, and the source/scratch locations.
 */
export function assertDiagnosticsEnvelope(
  value: unknown,
  forbiddenValues: readonly string[],
): DiagnosticsExport {
  if (!isRecord(value)) throw new SmokeError("diagnostics", "diagnostics export is not an object")
  assertAllowedKeys(value, EXPORT_KEYS, "diagnostics export")
  if (value.v !== 1) throw new SmokeError("diagnostics", "diagnostics export has an unknown version")
  if (value.enabled !== true) throw new SmokeError("diagnostics", "diagnostics are not enabled")
  if (value.order !== "newest" && value.order !== "oldest") {
    throw new SmokeError("diagnostics", "diagnostics export has an unknown order")
  }
  if (!Array.isArray(value.events)) {
    throw new SmokeError("diagnostics", "diagnostics export has no event array")
  }
  if (
    typeof value.total !== "number" ||
    typeof value.dropped !== "number" ||
    typeof value.truncated !== "boolean"
  ) {
    throw new SmokeError("diagnostics", "diagnostics export has malformed counters")
  }

  const events: DiagnosticEvent[] = []
  value.events.forEach((raw, index) => {
    if (!isRecord(raw)) throw new SmokeError("diagnostics", `diagnostics event ${index} is malformed`)
    assertAllowedKeys(raw, EVENT_KEYS, `diagnostics event ${index}`)
    if (raw.v !== 1) throw new SmokeError("diagnostics", `diagnostics event ${index} has no version`)
    if (typeof raw.ts !== "number") throw new SmokeError("diagnostics", `diagnostics event ${index} has no timestamp`)
    if (typeof raw.level !== "string" || !LEVELS.has(raw.level)) {
      throw new SmokeError("diagnostics", `diagnostics event ${index} has an unknown level`)
    }
    if (typeof raw.event !== "string" || !(DIAGNOSTIC_EVENT_NAMES as readonly string[]).includes(raw.event)) {
      throw new SmokeError("diagnostics", `diagnostics event ${index} has an unknown name`)
    }
    if (
      typeof raw.subsystem !== "string" ||
      !(DIAGNOSTIC_SUBSYSTEMS as readonly string[]).includes(raw.subsystem)
    ) {
      throw new SmokeError("diagnostics", `diagnostics event ${index} has an unknown subsystem`)
    }
    if (raw.data !== undefined) {
      if (!isRecord(raw.data)) {
        throw new SmokeError("diagnostics", `diagnostics event ${index} has malformed data`)
      }
      assertAllowedKeys(raw.data, DATA_KEYS, `diagnostics event ${index} data`)
    }
    events.push(raw as unknown as DiagnosticEvent)
  })

  assertNoForbidden(value, "diagnostics", forbiddenValues)

  return {
    v: 1,
    enabled: true,
    order: value.order,
    events,
    total: value.total,
    truncated: value.truncated,
    dropped: value.dropped,
  }
}

function eventNames(events: readonly DiagnosticEvent[]): Set<string> {
  return new Set(events.map((event) => event.event))
}

export function assertSetupEvents(events: readonly DiagnosticEvent[]): void {
  const names = eventNames(events)
  if (!names.has("setup.start") || !names.has("setup.ok")) {
    throw new SmokeError("diagnostics", "diagnostics did not retain setup.start and setup.ok")
  }
  if (names.has("setup.error")) {
    throw new SmokeError("diagnostics", "diagnostics retained setup.error")
  }
}

export function countEvents(
  events: readonly DiagnosticEvent[],
  name: string,
  filter?: (event: DiagnosticEvent) => boolean,
): number {
  return events.filter((event) => event.event === name && (filter?.(event) ?? true)).length
}

export function assertCanonicalDiagnostics(
  events: readonly DiagnosticEvent[],
  runID: string,
  orderID: string,
): { dispatch: number; track: number; verify: number; orderStageEvents: number } {
  const relevant = events.filter((event) => event.runID === runID)
  const errors = relevant.filter((event) => event.event.endsWith(".error"))
  if (errors.length > 0) {
    throw new SmokeError("diagnostics", "the run retained an error diagnostic")
  }

  const dispatch = countEvents(relevant, "dispatch.ok")
  const track = countEvents(relevant, "track.report", (event) => event.orderID === orderID)
  const verify = countEvents(relevant, "verify.ok")
  const orderStageEvents = countEvents(
    relevant,
    "order.stage",
    (event) => event.orderID === orderID,
  )
  if (dispatch !== 1) {
    throw new SmokeError("diagnostics", `expected one dispatch.ok event, found ${dispatch}`)
  }
  if (track < 1) {
    throw new SmokeError("diagnostics", "expected a track.report event for the order")
  }
  if (verify < 1) {
    throw new SmokeError("diagnostics", "expected a verify.ok event for the run")
  }

  const dispatchEvent = relevant.find((event) => event.event === "dispatch.ok")
  if (dispatchEvent?.data?.orders !== 1 || dispatchEvent.data.spawned !== 1) {
    throw new SmokeError("diagnostics", "dispatch.ok did not report one spawned order")
  }

  const trackEvent = relevant.find(
    (event) => event.event === "track.report" && event.orderID === orderID,
  )
  if (trackEvent?.data?.status !== "done") {
    throw new SmokeError("diagnostics", "track.report did not record a done report")
  }

  const verifyEvents = relevant.filter((event) => event.event === "verify.ok")
  const lastVerify = verifyEvents.at(-1)
  // A reviewed verdict is non-proof, so the diagnostics schema omits it and
  // records the successful outcome instead.
  if (lastVerify?.outcome !== "ok" || lastVerify.data?.verdict !== undefined) {
    throw new SmokeError("diagnostics", "verify.ok did not record the reviewed outcome")
  }

  // The documented canonical evidence is dispatch.ok + track.report + verify.ok.
  // `order.stage` is informational: verification persists the terminal stage
  // through the ledger without emitting a separate order.stage diagnostic, so
  // requiring that value here would assert something production never emits.
  return { dispatch, track, verify, orderStageEvents }
}

/** Preflight a scratch path before anything is created under it. */
function assertProspectiveScratch(scratch: string): void {
  assertServerIsolation(scratch, buildServerEnv(scratch))
}

/** Refuse a plugin path that cannot be loaded before any scratch or provider work. */
export async function assertPluginDir(pluginDir: string): Promise<string> {
  if (typeof pluginDir !== "string" || pluginDir.trim().length === 0) {
    throw new SmokeError("plugin-dir", "--plugin-dir needs a non-empty directory path")
  }
  const resolved = resolve(pluginDir)
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new SmokeError("plugin-dir", `the plugin directory does not exist: ${resolved}`)
  }
  if (!info.isDirectory()) {
    throw new SmokeError("plugin-dir", `the plugin path is not a directory: ${resolved}`)
  }
  return resolved
}

/**
 * The project checkout a scenario runs in. Most scenarios use the scratch root
 * itself. `worktree-mission` keeps the project and the XDG roots as siblings so
 * the host's worktree destination (under the data root) cannot be nested inside
 * the base checkout.
 */
export function scratchProjectDirectory(scenario: Scenario, scratch: string): string {
  const root = resolve(scratch)
  return scenario === "worktree-mission" ? join(root, "project") : root
}

async function createScratch(
  pluginDir: string = DEFAULT_PLUGIN_DIR,
  scenario?: Scenario,
): Promise<string> {
  // Refuse before mkdir/mkdtemp/write: the prospective child of the smoke root
  // must not resolve into or below any real OpenCode directory.
  assertScratchRootIsolation(SMOKE_ROOT)
  assertProspectiveScratch(join(SMOKE_ROOT, "orca-host-smoke-prospective"))

  await mkdir(SMOKE_ROOT, { recursive: true })
  const scratch = await mkdtemp(join(SMOKE_ROOT, "orca-host-smoke-"))
  assertProspectiveScratch(scratch)
  await chmod(scratch, 0o700)
  const xdg = scratchXdgPaths(scratch)
  for (const directory of Object.values(xdg)) {
    await mkdir(join(directory, "opencode"), { recursive: true, mode: 0o700 })
  }
  const project =
    scenario === undefined ? scratch : scratchProjectDirectory(scenario, scratch)
  // worktree-mission keeps the project in a child directory so the host's
  // worktree destination (under the scratch XDG data root) is a sibling of the
  // base checkout, never inside it.
  if (project !== scratch) await mkdir(project, { recursive: true, mode: 0o700 })
  await writeFile(
    join(project, "opencode.json"),
    `${JSON.stringify(buildSmokeConfig(SOURCE_ROOT, pluginDir), null, 2)}\n`,
  )
  await writeFile(
    join(project, "README.md"),
    "# Orca host smoke\n\nDisposable scratch repository created by `scripts/host-smoke.ts`.\n",
  )
  // Keep the moving server log, isolated data dirs, and result files out of
  // the VCS baseline. Otherwise every log append would look like an
  // unattributed tree change during verification.
  await writeFile(
    join(project, ".gitignore"),
    [
      "server.log",
      "server-restart.log",
      "xdg-config/",
      "xdg-data/",
      "xdg-state/",
      "xdg-cache/",
      CREDENTIAL_FILE,
      "result.json",
      "failure.json",
      "decision-observation.json",
      "mission-observation.json",
      "diagnostics-before-restart.json",
    ].join("\n") + "\n",
  )

  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: project, stdio: "ignore", encoding: "utf8" })
    if (result.status !== 0) throw new SmokeError("scratch", `git ${args[0]} failed`)
  }
  git(["init", "-q"])
  // The worktree-mission coordinators commit on their mission branches. Give
  // the scratch repository a local identity so those commits never depend on
  // the host's global git config.
  git(["config", "user.name", "Orca Smoke"])
  git(["config", "user.email", "orca-smoke@example.invalid"])
  git(["add", "-A"])
  git(["commit", "-qm", "baseline"])
  return scratch
}

/**
 * The real database path, honouring an inherited OPENCODE_DB exactly like
 * OpenCode: absolute overrides are used as-is and relative overrides resolve
 * under the data directory. `:memory:` cannot expose the saved credential.
 */
function realDatabasePath(): string {
  const env = process.env
  const data = realOpenCodePaths(env).data
  const override = env.OPENCODE_DB
  if (override === undefined || override.length === 0) return join(data, "opencode.db")
  if (override === ":memory:") {
    throw new SmokeError(
      "isolation",
      "OPENCODE_DB is :memory:, so the saved provider credential cannot be read",
    )
  }
  return isAbsolute(override) ? resolve(override) : resolve(data, override)
}

/**
 * Sole credential source: read only the active rows for the integration behind
 * opencode-go from the real database, strictly read-only. No opencode process
 * is spawned here, so service discovery can never autostart a real-data server.
 */
function credentialJsonFromRealDatabase(): string {
  const path = realDatabasePath()
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    const rows = database
      .query(
        "SELECT id, integration_id, label, value, active FROM credential " +
          "WHERE integration_id = ? AND active = 1",
      )
      .all(PROVIDER_CREDENTIAL_INTEGRATION) as Array<Record<string, unknown>>
    return JSON.stringify(
      rows.map((row) => ({
        id: row.id,
        integrationID: row.integration_id,
        label: row.label,
        value: JSON.parse(String(row.value)),
        active: Boolean(row.active),
      })),
    )
  } catch {
    throw new SmokeError("isolation", "could not read the provider credential row")
  } finally {
    database?.close()
  }
}

/** Environment for every opencode child: fully redirected and preflighted. */
function isolatedOpenCodeEnv(scratch: string): Record<string, string> {
  const env = buildServerEnv(scratch)
  assertServerIsolation(scratch, env)
  return env
}

/** Spawn opencode only with the isolated environment. */
function spawnOpenCodeIsolated(
  scratch: string,
  args: string[],
  options: { cwd?: string; timeout?: number } = {},
) {
  return spawnSync("opencode", args, {
    ...options,
    env: isolatedOpenCodeEnv(scratch),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  })
}

/**
 * Put only the provider credential into the scratch database, using the
 * supported `opencode auth import` command with `--standalone` and the fully
 * redirected XDG environment. The temporary export file is 0600 and removed in
 * the finally block; its values are returned solely for log redaction.
 */
async function prepareProviderCredentials(
  scenario: Scenario,
  scratch: string,
): Promise<readonly string[]> {
  if (!needsProviderCredentials(scenario)) return []

  const path = join(scratch, CREDENTIAL_FILE)
  try {
    const json = credentialJsonFromRealDatabase()
    let credentials: unknown
    try {
      credentials = JSON.parse(json)
    } catch {
      throw new SmokeError("isolation", "provider credential export was not valid JSON")
    }
    if (!Array.isArray(credentials) || credentials.length === 0) {
      throw new SmokeError(
        "isolation",
        `no active ${PROVIDER_CREDENTIAL_INTEGRATION} credentials are available for opencode-go`,
      )
    }
    const minimumJson = JSON.stringify(credentials)

    await writeFile(path, `${minimumJson}\n`, { mode: 0o600 })
    await chmod(path, 0o600)
    const result = spawnOpenCodeIsolated(scratch, ["auth", "import", path, "--standalone"], {
      cwd: join(scratch, "xdg-data"),
      timeout: 120_000,
    })
    if (result.status !== 0) {
      throw new SmokeError(
        "isolation",
        "could not import provider credentials into the scratch data directory",
      )
    }
    return credentialSecrets(minimumJson)
  } finally {
    await rm(path, { force: true })
  }
}

const DATABASE_SIDECARS = ["-wal", "-shm", "-journal"] as const

function scratchDatabasePath(scratch: string): string {
  return join(scratchXdgPaths(scratch).data, "opencode", "opencode.db")
}

async function removeDatabaseAndSidecars(path: string): Promise<void> {
  await rm(path, { force: true })
  for (const suffix of DATABASE_SIDECARS) await rm(`${path}${suffix}`, { force: true })
}

export interface CredentialScrubResult {
  /** True when the credential rows were removed and no secret bytes remain. */
  verified: boolean
  /** True when the database was kept (only when verification succeeded). */
  retained: boolean
  databasePath: string
}

/**
 * Open the scratch database read-write, delete every credential row with
 * secure_delete, checkpoint and vacuum, then prove that zero rows and none of
 * the former secret bytes remain. If verification fails, delete the database.
 */
export async function scrubCredentialDatabase(
  databasePath: string,
): Promise<CredentialScrubResult> {
  try {
    await stat(databasePath)
  } catch {
    // The main file may already be gone while SQLite sidecars still carry
    // credential bytes. Remove them before declaring the database clean.
    for (const suffix of DATABASE_SIDECARS) await rm(`${databasePath}${suffix}`, { force: true })
    return { verified: true, retained: false, databasePath }
  }

  const secrets = new Set<string>()
  try {
    const database = new Database(databasePath)
    try {
      const rows = database.query("SELECT value FROM credential").all() as Array<{
        value: unknown
      }>
      for (const row of rows) {
        const raw = String(row.value)
        const found = credentialSecrets(raw)
        if (found.length === 0 && raw.length >= 4) secrets.add(raw)
        for (const secret of found) secrets.add(secret)
      }
      database.run("PRAGMA secure_delete=ON")
      database.run("DELETE FROM credential")
      database.query("PRAGMA wal_checkpoint(TRUNCATE)").all()
      database.run("VACUUM")
    } finally {
      database.close()
    }

    for (const suffix of DATABASE_SIDECARS) await rm(`${databasePath}${suffix}`, { force: true })

    const check = new Database(databasePath, { readonly: true })
    try {
      const row = check.query("SELECT COUNT(*) AS count FROM credential").get() as {
        count: number
      } | null
      if ((row?.count ?? 0) !== 0) throw new Error("credential rows remain")
    } finally {
      check.close()
    }

    const bytes = await readFile(databasePath)
    for (const secret of secrets) {
      if (secret.length >= 4 && bytes.includes(Buffer.from(secret))) {
        throw new Error("secret bytes remain")
      }
    }
    return { verified: true, retained: true, databasePath }
  } catch {
    await removeDatabaseAndSidecars(databasePath)
    return { verified: false, retained: false, databasePath }
  }
}

export interface ScratchCleanup {
  retainedDatabase?: string
}

/**
 * Remove the temporary credential file. On success delete the scratch database;
 * on failure or signal scrub the credentials but keep it for offline debugging.
 */
async function cleanupScratchCredentials(
  scenario: Scenario,
  scratch: string,
  keepDatabase: boolean,
): Promise<ScratchCleanup> {
  await rm(join(scratch, CREDENTIAL_FILE), { force: true })
  if (!needsProviderCredentials(scenario)) return {}

  const path = scratchDatabasePath(scratch)
  if (!keepDatabase) {
    await removeDatabaseAndSidecars(path)
    return {}
  }
  const result = await scrubCredentialDatabase(path)
  return result.retained ? { retainedDatabase: path } : {}
}

async function recordRetainedDatabase(scratch: string, path: string): Promise<void> {
  console.error(`isolation: retained scratch database at ${path} (credentials scrubbed)`)
  try {
    const evidencePath = join(scratch, "failure.json")
    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as unknown
    if (isRecord(evidence)) {
      await writeFile(
        evidencePath,
        `${JSON.stringify({ ...evidence, retainedDatabase: path }, null, 2)}\n`,
      )
    }
  } catch {
    // A signal can arrive before failure.json exists; the stderr line still records it.
  }
}

async function startServer(
  scratch: string,
  logName = "server.log",
  secrets: readonly string[] = [],
  cwd: string = scratch,
): Promise<ServerHandle> {
  const logPath = join(scratch, logName)
  const env = isolatedOpenCodeEnv(scratch)
  const logFd = openSync(logPath, "a")
  let child: ChildProcess
  try {
    child = spawn(
      "opencode",
      ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
      {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    )
  } finally {
    closeSync(logFd)
  }

  const handle: ServerHandle = { child, logPath, stopped: false, spawnError: false, secrets }
  child.on("error", () => {
    handle.spawnError = true
  })
  return handle
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true)
  return new Promise((resolvePromise) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer)
      child.off("exit", onExit)
      resolvePromise(exited)
    }
    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once("exit", onExit)
  })
}

/** Stop the process group (the child is detached) and reap it. Idempotent. */
export async function stopServer(handle: ServerHandle | undefined): Promise<void> {
  if (!handle || handle.stopped) return
  handle.stopped = true
  const pid = handle.child.pid
  if (pid === undefined || handle.child.exitCode !== null) return

  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name)
    } catch {
      try {
        handle.child.kill(name)
      } catch {
        // The process may already be gone.
      }
    }
  }

  signal("SIGTERM")
  if (await waitForExit(handle.child, 5000)) return
  signal("SIGKILL")
  await waitForExit(handle.child, 2000)
}

async function redactServerLog(handle: ServerHandle): Promise<void> {
  try {
    const text = await readFile(handle.logPath, "utf8")
    const secrets = [
      ...(handle.password === undefined ? [] : [handle.password]),
      ...(handle.secrets ?? []),
    ]
    const redacted = redactLog(text, secrets)
    if (redacted !== text) await writeFile(handle.logPath, redacted)
  } catch {
    // Diagnostics are best-effort; never fail the report on log cleanup.
  }
}

async function httpRequest(
  client: HttpClient,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`opencode:${client.password}`).toString("base64")}`,
    accept: "application/json",
  }
  if (body !== undefined) headers["content-type"] = "application/json"

  let response: Response
  try {
    response = await fetch(`${client.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new SmokeError("http", `${method} request failed`)
  }

  const text = await response.text()
  let parsed: unknown
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
  }
  return { status: response.status, body: parsed }
}

/** Split an SSE buffer into decoded V2 events, keeping the incomplete tail. */
export function parseEventStreamChunk(buffer: string): {
  events: RecordedEvent[]
  rest: string
} {
  const parts = buffer.split(/\r?\n\r?\n/)
  const rest = parts.pop() ?? ""
  const events: RecordedEvent[] = []
  for (const part of parts) {
    const payload = part
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n")
    if (payload.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      continue
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string" || !isRecord(parsed.data)) continue
    events.push({ type: parsed.type, data: parsed.data })
  }
  return { events, rest }
}

interface EventRecorder {
  events: RecordedEvent[]
  stop: () => void
  connected: boolean
}

/**
 * Subscribe to the host event stream before the root prompt so no enqueue can
 * race the first snapshot. Snapshot polling stays authoritative for final
 * assertions; this stream is a live cross-check of delivery channels.
 */
async function startEventRecorder(client: HttpClient): Promise<EventRecorder> {
  const controller = new AbortController()
  const recorder: EventRecorder = {
    events: [],
    stop: () => controller.abort(),
    connected: false,
  }
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`opencode:${client.password}`).toString("base64")}`,
    accept: "text/event-stream",
  }
  let response: Response
  try {
    response = await fetch(`${client.baseUrl}/api/event`, {
      headers,
      signal: controller.signal,
    })
  } catch {
    throw new SmokeError("mission-events", "could not subscribe to the host event stream")
  }
  if (response.status !== 200 || response.body === null) {
    controller.abort()
    throw new SmokeError("mission-events", `event stream returned ${response.status}`)
  }
  recorder.connected = true

  void (async () => {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseEventStreamChunk(buffer)
        buffer = parsed.rest
        if (parsed.events.length > 0) recorder.events.push(...parsed.events)
      }
    } catch {
      // An aborted stream is expected at mission end; snapshots still decide.
    }
  })()
  return recorder
}

function rpc(
  client: HttpClient,
  method: string,
  directory: string,
  input: unknown,
  timeoutMs = 15_000,
): Promise<HttpResult> {
  const query = new URLSearchParams({ "location[directory]": directory }).toString()
  return httpRequest(client, "POST", `/api/rpc/orca/${method}?${query}`, { input }, timeoutMs)
}

function expectOk(result: HttpResult, phase: string, action: string): HttpResult {
  if (result.status !== 200) {
    throw new SmokeError(phase, `${action} returned ${result.status} (${rpcErrorLabel(result.body)})`)
  }
  return result
}

async function waitForAnnouncement(handle: ServerHandle): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const log = await readFile(handle.logPath, "utf8").catch(() => "")
    const parsed = parseServerAnnouncement(log)
    if (parsed.url !== undefined && parsed.password !== undefined) {
      handle.url = parsed.url
      handle.password = parsed.password
      return
    }
    if (handle.spawnError) {
      throw new SmokeError("server", "opencode serve could not be started")
    }
    if (handle.child.exitCode !== null) {
      throw new SmokeError("server", `opencode serve exited early (code ${handle.child.exitCode})`)
    }
    await sleep(100)
  }
  throw new SmokeError("server", "opencode serve did not announce a URL and password in time")
}

function makeClient(handle: ServerHandle): HttpClient {
  if (handle.url === undefined || handle.password === undefined) {
    throw new SmokeError("server", "server announcement is incomplete")
  }
  return { baseUrl: handle.url, password: handle.password }
}

async function waitForHttp(client: HttpClient): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const result = await httpRequest(client, "GET", "/api/location", undefined, 5_000)
    if (result.status === 200) return
    if (result.status === 401) throw new SmokeError("server", "server rejected loopback authentication")
    await sleep(100)
  }
  throw new SmokeError("server", "server HTTP surface did not become ready")
}

async function waitForDoctor(client: HttpClient, scratch: string): Promise<DoctorReport> {
  const deadline = Date.now() + 45_000
  let last = "not-ready"
  while (Date.now() < deadline) {
    const result = await rpc(client, "doctor", scratch, {}, 10_000)
    if (result.status === 200) {
      const output = rpcOutput(result.body)
      if (output !== undefined) {
        try {
          return assertDoctorReport(output)
        } catch (error) {
          // Registration is lazy per location; a report can be emitted while
          // the host surfaces are still settling. Keep polling inside the
          // readiness budget, but never retry a malformed report contract.
          if (
            error instanceof SmokeError &&
            error.message.startsWith("doctor reported unhealthy: ")
          ) {
            last = error.message.slice("doctor reported unhealthy: ".length)
            await sleep(250)
            continue
          }
          throw error
        }
      }
      last = rpcErrorLabel(result.body)
    } else if (result.status === 503) {
      last = "503"
    } else {
      const label = rpcErrorLabel(result.body)
      // The plugin loads lazily per location. Until setup registers the RPC,
      // the server answers 400 rpc.unavailable (and occasionally 404); neither
      // is a doctor verdict, so keep polling inside the readiness budget.
      const retryable =
        (result.status === 400 && label === "RpcError:rpc.unavailable") ||
        (result.status === 404 && label.startsWith("LocationNotFoundError"))
      if (!retryable) {
        throw new SmokeError(
          "doctor",
          `doctor RPC returned ${result.status} (${label})`,
        )
      }
      last = label
    }
    await sleep(250)
  }
  throw new SmokeError("doctor", `doctor did not settle healthy in time (${last})`)
}

async function exportDiagnostics(
  client: HttpClient,
  scratch: string,
): Promise<unknown> {
  const result = expectOk(
    await rpc(client, "diagnosticsExport", scratch, { order: "oldest", limit: 1000 }),
    "diagnostics",
    "diagnosticsExport",
  )
  const output = rpcOutput(result.body)
  if (output === undefined) {
    throw new SmokeError("diagnostics", `diagnosticsExport failed (${rpcErrorLabel(result.body)})`)
  }
  return output
}

async function sendShape(
  client: HttpClient,
  shape: RequestShape,
  timeoutMs = 15_000,
): Promise<HttpResult> {
  return httpRequest(client, shape.method, shape.path, shape.body, timeoutMs)
}

async function fetchLocation(client: HttpClient, directory: string): Promise<SmokeLocation> {
  const result = expectOk(
    await sendShape(client, locationRequest(directory)),
    "worktree",
    "location",
  )
  return parseLocation(result.body)
}

/**
 * OpenCode registers its VCS provider lazily. A read-only status call makes the
 * doctor `vcs` check deterministic at a freshly resolved location; it spends no
 * provider invocation.
 */
async function primeVcs(client: HttpClient, directory: string): Promise<void> {
  const deadline = Date.now() + 10_000
  let last = "not-ready"
  while (Date.now() < deadline) {
    const result = await sendShape(client, vcsStatusRequest(directory))
    if (result.status === 200) return
    // The location or provider can still be settling right after a restart.
    if (result.status !== 404 && result.status !== 503) {
      throw new SmokeError(
        "worktree",
        `VCS status returned ${result.status} (${rpcErrorLabel(result.body)})`,
      )
    }
    last = `${result.status}:${rpcErrorLabel(result.body)}`
    await sleep(100)
  }
  throw new SmokeError("worktree", `VCS status did not become ready (${last})`)
}

async function fetchWorktreeInventory(client: HttpClient, projectID: string): Promise<string[]> {
  const result = expectOk(
    await sendShape(client, worktreeListRequest(projectID)),
    "worktree",
    "worktree list",
  )
  return parseWorktreeList(result.body)
}

async function waitForWorktreeInventory(
  client: HttpClient,
  projectID: string,
  directory: string,
): Promise<string[]> {
  const deadline = Date.now() + 30_000
  let last: string[] = []
  while (Date.now() < deadline) {
    last = await fetchWorktreeInventory(client, projectID)
    if (last.some((entry) => resolve(entry) === resolve(directory))) return last
    await sleep(100)
  }
  throw new SmokeError("worktree", `the project inventory did not list the linked checkout (${last.length} entries)`)
}

function forbiddenValues(
  scratch: string,
  handle: ServerHandle,
  extras: readonly string[] = [],
): string[] {
  return [scratch, SOURCE_ROOT, handle.password ?? "", ...extras].filter(
    (value) => typeof value === "string" && value.length >= 4,
  )
}

async function createRootSession(
  client: HttpClient,
  scratch: string,
): Promise<{ id: string }> {
  const result = expectOk(
    await httpRequest(
      client,
      "POST",
      "/api/session",
      { agent: CANONICAL_AGENT, model: CANONICAL_MODEL, location: { directory: scratch } },
      20_000,
    ),
    "session",
    "create session",
  )
  const data = isRecord(result.body) && isRecord(result.body.data) ? result.body.data : undefined
  if (data === undefined || typeof data.id !== "string" || !data.id.startsWith("ses")) {
    throw new SmokeError("session", "session creation returned no session id")
  }
  if (data.agent !== CANONICAL_AGENT) {
    throw new SmokeError("session", "session did not select the orca agent")
  }
  if (
    !isRecord(data.model) ||
    data.model.providerID !== CANONICAL_MODEL.providerID ||
    data.model.id !== CANONICAL_MODEL.id
  ) {
    throw new SmokeError("session", "session did not select the canonical model")
  }
  return { id: data.id }
}

async function sendPrompt(
  client: HttpClient,
  sessionID: string,
  text: string,
  phase: string,
): Promise<void> {
  const result = expectOk(
    await httpRequest(
      client,
      "POST",
      `/api/session/${sessionID}/prompt`,
      { text },
      20_000,
    ),
    phase,
    "prompt",
  )
  if (!isRecord(result.body) || !isRecord(result.body.data)) {
    throw new SmokeError(phase, "prompt returned no inbox item")
  }
}

function pickRun(output: unknown): RunLike | undefined {
  if (!isRecord(output) || !Array.isArray(output.runs)) return undefined
  const runs = output.runs as RunLike[]
  if (runs.length > 1) {
    throw new SmokeError("state", `expected one run, found ${runs.length}`)
  }
  const run = runs[0]
  if (run === undefined) return undefined
  if (!Array.isArray(run.orders) || run.orders.length !== 1) {
    throw new SmokeError("state", "expected exactly one order in the run")
  }
  return run
}

function runReady(run: RunLike, mode: "child" | "verify"): boolean {
  const order = run.orders[0]
  if (order === undefined) return false
  if (mode === "child") {
    return ["returned", "needs-input", "failed", "verified"].includes(order.stage)
  }
  return order.stage === "verified" || order.stage === "failed" || order.verdict !== undefined
}

async function readRun(
  client: HttpClient,
  directory: string,
  rootSessionID: string,
): Promise<RunLike | undefined> {
  const result = await rpc(client, "state", directory, { rootSessionID }, 10_000)
  if (result.status !== 200) {
    throw new SmokeError("state", `state RPC returned ${result.status} (${rpcErrorLabel(result.body)})`)
  }
  return pickRun(rpcOutput(result.body))
}

async function waitForRun(
  client: HttpClient,
  directory: string,
  rootSessionID: string,
  mode: "child" | "verify",
  timeoutMs: number,
): Promise<RunLike> {
  const deadline = Date.now() + timeoutMs
  let last = "no run"
  while (Date.now() < deadline) {
    const run = await readRun(client, directory, rootSessionID)
    if (run !== undefined) {
      const order = run.orders[0]!
      last = `stage=${order.stage} verdict=${order.verdict ?? "none"}`
      if (runReady(run, mode)) return run
    }
    await sleep(500)
  }
  throw new SmokeError("state", `timed out waiting for the ${mode} state (${last})`)
}

/** State is read live; the edit must show up without any provider work. */
async function waitForStale(
  client: HttpClient,
  directory: string,
  rootSessionID: string,
  timeoutMs = 15_000,
): Promise<RunLike> {
  const deadline = Date.now() + timeoutMs
  let last = "no run"
  while (Date.now() < deadline) {
    const run = await readRun(client, directory, rootSessionID)
    if (run !== undefined) {
      const order = run.orders[0]
      last = `stale=${order?.stale === true} verdict=${order?.verdict ?? "none"}`
      if (order?.stale === true) return run
    }
    await sleep(250)
  }
  throw new SmokeError("stale", `the run did not become stale in time (${last})`)
}

/**
 * Canonical's read-only order: the researcher agent, no declared files, no
 * acceptance checks, and the `reviewed` outcome report-only verification
 * records. A reviewed order keeps its truthful done stage (`returned`); it is
 * never labelled `verified`.
 */
export function assertCanonicalOrder(order: RunOrderLike): void {
  if (order.agent !== READ_ONLY_AGENT) {
    throw new SmokeError("canonical-dispatch", `order used agent ${order.agent}, not ${READ_ONLY_AGENT}`)
  }
  if (!Array.isArray(order.files) || order.files.length !== 0) {
    throw new SmokeError("canonical-dispatch", "the read-only order declared files")
  }
  if (order.verdict !== "reviewed") {
    throw new SmokeError(
      "canonical-verify",
      `the read-only order was ${order.verdict ?? "unverdict"}, expected reviewed`,
    )
  }
  if (order.stage !== "returned") {
    throw new SmokeError(
      "canonical-verify",
      `the reviewed order stage was ${order.stage}, expected returned`,
    )
  }
  if (order.stale === true) {
    throw new SmokeError("canonical-verify", "the reviewed order is stale")
  }
  if (!Array.isArray(order.checks) || order.checks.length !== 0) {
    throw new SmokeError(
      "canonical-verify",
      `a reviewed report-only order runs no checks, found ${order.checks?.length ?? 0}`,
    )
  }
  if (!Array.isArray(order.reasons) || order.reasons.length > 0) {
    throw new SmokeError("canonical-verify", "the reviewed order retained reasons")
  }
}

function assertVerified(run: RunLike): void {
  const order = run.orders[0]
  if (order === undefined) throw new SmokeError("verify", "the verified run has no order")
  if (order.stage !== "verified" || order.verdict !== "verified" || order.stale === true) {
    throw new SmokeError(
      "verify",
      `run was not verified (stage=${order.stage}, verdict=${order.verdict ?? "none"}${order.stale ? ", stale" : ""})`,
    )
  }
  if (!Array.isArray(order.reasons) || order.reasons.length > 0) {
    throw new SmokeError("verify", "a verified order retained reasons")
  }
  if (!Array.isArray(order.checks) || order.checks.length === 0) {
    throw new SmokeError("verify", "the verified order has no acceptance evidence")
  }
  if (order.checks.some((check) => check.passed !== true || check.incomplete === true)) {
    throw new SmokeError("verify", "the verified order has a failed or incomplete check")
  }
  if (!Array.isArray(run.unattributed) || run.unattributed.length > 0) {
    throw new SmokeError("verify", "the run has unattributed changes")
  }
}

export function assertWorktreeVerified(run: RunLike): void {
  assertVerified(run)
  const order = run.orders[0]!
  if (order.agent !== WORKTREE_AGENT) {
    throw new SmokeError("verify", `order used agent ${order.agent}, not ${WORKTREE_AGENT}`)
  }
  if (order.files.length !== 1 || order.files[0] !== WORKTREE_FILE) {
    throw new SmokeError("verify", `the order did not declare only ${WORKTREE_FILE}`)
  }
  if (!Array.isArray(order.changedFiles) || !order.changedFiles.includes(WORKTREE_FILE)) {
    throw new SmokeError("verify", `${WORKTREE_FILE} was not attributed to the order`)
  }
}

/**
 * The single root prompt. `brief` is the coordinator's mission: exactly two
 * independent builder orders, one file each, then verification and one final
 * escalation. Main must not do the work or dispatch workers itself.
 */
export function missionPrompt(): string {
  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything.",
    "Call orca_dispatch exactly once with exactly two independent orca-builder",
    "orders in one parallel wave; do not merge, duplicate, or add orders and do",
    "not use any other agent.",
    "",
    `Order A: agent orca-builder, files [${JSON.stringify(MISSION_ALPHA_FILE)}],`,
    `acceptance [${JSON.stringify(MISSION_ALPHA_CHECK)}].`,
    `Its prompt must say: create ${MISSION_ALPHA_FILE} in the current directory containing exactly this single line and nothing else: ${MISSION_ALPHA_LINE}`,
    `Then run ${MISSION_ALPHA_CHECK} and confirm it passes.`,
    "",
    `Order B: agent orca-builder, files [${JSON.stringify(MISSION_BETA_FILE)}],`,
    `acceptance [${JSON.stringify(MISSION_BETA_CHECK)}].`,
    `Its prompt must say: create ${MISSION_BETA_FILE} in the current directory containing exactly this single line and nothing else: ${MISSION_BETA_LINE}`,
    `Then run ${MISSION_BETA_CHECK} and confirm it passes.`,
    "",
    "Each builder prompt must also require the worker to end with the formal",
    "status/summary/files/checks/followups report block and `status: done`.",
    "orca_dispatch returns the run id. After both worker completions are",
    "delivered to your inbox, call `orca_verify({ runID })` with that exact run",
    "id. Only if verify returns `verified`, call",
    '`orca_escalate({ kind: "final", outcome: "verified", summary, evidence })`',
    "with a concise summary and evidence listing both files and the verified",
    "verdict. Never escalate a final with outcome unverified or failed here.",
  ].join("\n")

  return [
    `${MISSION_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: "Two independent builder orders, then one final report",
        brief,
        acceptance: [MISSION_ALPHA_CHECK, MISSION_BETA_CHECK],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. After the tool returns, reply briefly",
    "with the mission id and coordinator session id, then stop.",
  ].join("\n")
}

/**
 * The first of the decision scenario's two root prompts. Main delegates once;
 * the coordinator dispatches one builder and then escalates one decision in the
 * same turn, before any final. Main must not answer on its own: prompt 2 carries
 * the human's choice.
 */
export function decisionPrompt(): string {
  const builderAPrompt = [
    `Create ${DECISION_A_FILE} in the current directory with exactly this single line and nothing else:`,
    DECISION_A_LINE,
    `Do not create ${DECISION_B_FILE} and do not modify any other file. Run this command and confirm it passes: ${DECISION_A_CHECK}`,
    "Return the formal report and end with these lines:",
    "status: done",
    "summary: created the first decision file",
    `files: ${DECISION_A_FILE} (added)`,
    `checks: ${DECISION_A_CHECK} — passed`,
    "followups: none",
  ].join("\n")

  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything in chat.",
    "First call orca_dispatch exactly once with exactly one orca-builder order:",
    "",
    `Order A: agent orca-builder, files [${JSON.stringify(DECISION_A_FILE)}, ${JSON.stringify(DECISION_B_FILE)}],`,
    `acceptance [${JSON.stringify(DECISION_A_CHECK)}].`,
    `Its prompt must say: create ${DECISION_A_FILE} in the current directory containing exactly this single line and nothing else: ${DECISION_A_LINE}`,
    `It must NOT create ${DECISION_B_FILE} and must not modify any other file.`,
    `Then run ${DECISION_A_CHECK} and confirm it passes.`,
    "The worker must end with the formal status/summary/files/checks/followups report block and `status: done`.",
    `Order A's files scope deliberately includes ${DECISION_B_FILE} so later verification still attributes that file to run A; the worker still must not write it.`,
    "",
    "In the same turn, BEFORE any final report and without waiting for the worker,",
    "call orca_escalate exactly once with exactly this input:",
    "```json",
    JSON.stringify(
      {
        kind: "decision",
        question: `Which exact line should ${DECISION_B_FILE} contain?`,
        options: ["alpha", "beta"],
        recommendation: "alpha",
      },
      null,
      2,
    ),
    "```",
    "After that escalation, stop and wait. Do not call orca_escalate with kind",
    "final before the answer arrives.",
    "",
    "After the answer arrives, call orca_dispatch exactly once with exactly one",
    "orca-builder order:",
    "",
    `Order B: agent orca-builder, files [${JSON.stringify(DECISION_B_FILE)}].`,
    "Its acceptance command is the template below with `<ANSWER>` replaced by the exact answer text you received:",
    DECISION_B_CHECK_TEMPLATE,
    `Its prompt must say: create ${DECISION_B_FILE} in the current directory containing exactly this single line and nothing else: choice=<the exact answer text you received>`,
    "Do not hardcode alpha or beta: use the answer text itself. Then run that",
    "acceptance command and confirm it passes.",
    "The worker must end with the same formal report block and `status: done`.",
    "",
    "Wait until BOTH worker completions have been delivered to you and both",
    "files exist. Only then call `orca_verify({ runID })` once for each of the two",
    "run ids, using the exact run id from each dispatch. Do not verify earlier.",
    "Only if every run verifies, call",
    '`orca_escalate({ kind: "final", outcome: "verified", summary, evidence })`',
    `with a concise summary and evidence listing ${DECISION_A_FILE}, ${DECISION_B_FILE}`,
    "and the verified verdicts. Never escalate a final with outcome unverified",
    "or failed here.",
  ].join("\n")

  return [
    `${DECISION_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: "One decision round-trip, then two verified files",
        brief,
        acceptance: [DECISION_A_CHECK],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. When the decision delivery arrives,",
    "IGNORE its Action line: do not call orca_answer, call no tool at all.",
    "Restate the question in one sentence with its options and then stop. Call",
    "orca_answer only when a later user message explicitly tells you to do so.",
    "After the tool returns, reply briefly with the mission id and coordinator",
    "session id, then stop.",
  ].join("\n")
}

/** The second and final root prompt: answer the parsed decision with `beta`. */
export function decisionAnswerPrompt(missionID: string, decisionID: string): string {
  return [
    "Call the orca_answer tool exactly once, now, with exactly this input:",
    "```json",
    JSON.stringify(
      { missionID, decisionID, answer: DECISION_ANSWER },
      null,
      2,
    ),
    "```",
    "Do not answer again and do not call any other tool. After it returns, reply",
    "with the decision id and then stop.",
  ].join("\n")
}

/**
 * Canonical, ported to the coordinator: main delegates one read-only
 * researcher order. Report-only verification reviews the report without
 * running checks, so the coordinator escalates one `unverified` final: the
 * verified-final gate needs at least one verified write order and this
 * mission has none.
 */
export function canonicalPrompt(): string {
  const researcherPrompt = [
    "Inspect the current directory using only native read-only tools (read, glob, grep).",
    "Read README.md and opencode.json. Do not use shell, edit, write, execute, or subagent tools.",
    "Return the formal report and end with these lines:",
    "status: done",
    "summary: <one line>",
    "files: <files read>",
    "checks: <what you checked>",
    "followups: none",
  ].join("\n")

  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything.",
    "Call orca_dispatch exactly once with exactly one read-only orca-researcher order:",
    "",
    `Order id ${SMOKE_ORDER_ID}, agent orca-researcher, goal "Inspect the scratch directory read-only",`,
    "files [], acceptance [].",
    "Its prompt must be exactly the following text:",
    researcherPrompt,
    "",
    "orca_dispatch returns the run id. Wait for the worker completion, then call",
    "`orca_verify({ runID })` exactly once with that run id. The order has no files or",
    "acceptance list, so it is report-only: verify returns `reviewed`, not `verified`,",
    "and runs no checks. The verified-final gate needs at least one verified write order,",
    "so call",
    '`orca_escalate({ kind: "final", outcome: "unverified", summary, evidence })`',
    "with a concise summary and the reviewed verdict as evidence.",
  ].join("\n")

  return [
    `${STALLED_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: "One read-only researcher order, then one final report",
        brief,
        acceptance: [],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. After the tool returns, reply briefly",
    "with the mission id and coordinator session id, then stop.",
  ].join("\n")
}

/**
 * Worktree, ported to the coordinator: main delegates one builder order whose
 * content is written in the linked checkout, then the coordinator verifies it.
 */
export function worktreeDelegatePrompt(): string {
  const builderPrompt = [
    `Create ${WORKTREE_FILE} in the current directory with exactly this single line and nothing else:`,
    WORKTREE_CONTENT,
    `Do not modify any other file. Run this command and confirm it passes: ${WORKTREE_CHECK}`,
    "Return the formal report and end with these lines:",
    "status: done",
    "summary: created the worktree smoke file",
    `files: ${WORKTREE_FILE} (added)`,
    `checks: ${WORKTREE_CHECK} — passed`,
    "followups: none",
  ].join("\n")

  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything.",
    "Call orca_dispatch exactly once with exactly one orca-builder order:",
    "",
    `Order id ${WORKTREE_ORDER_ID}, agent orca-builder, files [${JSON.stringify(WORKTREE_FILE)}],`,
    `acceptance [${JSON.stringify(WORKTREE_CHECK)}].`,
    "Its prompt must be exactly the following text:",
    builderPrompt,
    "",
    "orca_dispatch returns the run id. Wait for the worker completion, then call",
    "`orca_verify({ runID })` exactly once with that run id. Only if verify returns",
    "`verified`, call",
    '`orca_escalate({ kind: "final", outcome: "verified", summary, evidence })`',
    `with a concise summary and evidence naming ${WORKTREE_FILE} and the verified verdict.`,
  ].join("\n")

  return [
    `${STALLED_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: `Write and verify ${WORKTREE_FILE} in the linked worktree`,
        brief,
        acceptance: [WORKTREE_CHECK],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. After the tool returns, reply briefly",
    "with the mission id and coordinator session id, then stop.",
  ].join("\n")
}

/**
 * Worktree-mission: main delegates two independent missions with
 * `isolation: "worktree"`. Each coordinator writes one exact file, verifies it,
 * commits that file on its own mission branch (the brief grants no other
 * commit), verifies the clean committed tree again, and reports one verified
 * final. A commit after verify invalidates the first verdict.
 */
export function worktreeMissionPrompt(): string {
  const briefFor = (file: string, line: string, check: string): string =>
    [
      "You are the coordinator for this mission. Do not ask the user anything.",
      "This mission runs in a dedicated git worktree on its own mission branch.",
      "Call orca_dispatch exactly once with exactly one orca-builder order:",
      "",
      `Order: agent orca-builder, files [${JSON.stringify(file)}], acceptance [${JSON.stringify(check)}].`,
      `Its prompt must say: create ${file} in the current directory containing exactly this single line and nothing else: ${line}`,
      `Then run ${check} and confirm it passes.`,
      "The worker must end with the formal status/summary/files/checks/followups report block and `status: done`.",
      "",
      "After the worker completion arrives, call `orca_verify({ runID })` exactly",
      "once with that run id. Only if verify returns `verified`, commit the file on",
      "the CURRENT mission branch with `git add " + file + "` and",
      `\`git commit -m ${JSON.stringify(`worktree mission: ${file}`)}\`. This brief grants a commit`,
      "only on your own mission branch. Never merge, rebase, push, checkout",
      "another branch, or delete the worktree or branch.",
      "",
      "A commit after verify invalidates that verdict because verify fingerprints",
      "the working tree. After committing, call `orca_verify({ runID })` a SECOND",
      "time on the clean committed tree with the same run id. Only if the second",
      "verify also returns `verified`, escalate the final. The second verify may",
      "attribute no changed files; that is expected.",
      "",
      "Then call",
      '`orca_escalate({ kind: "final", outcome: "verified", summary, evidence })`',
      `with evidence naming ${file}, the ${WORKTREE_BRANCH_PREFIX}<name> mission branch, the`,
      "worktree path, the commits ahead of base, and the exact land command.",
      "Never escalate a final with outcome unverified or failed here.",
    ].join("\n")

  const mission = (
    goal: string,
    file: string,
    line: string,
    check: string,
  ): Record<string, unknown> => ({
    goal,
    brief: briefFor(file, line, check),
    acceptance: [check],
    isolation: "worktree",
  })

  return [
    `${WORKTREE_MISSION_MARKER}, one after the other, with exactly these two inputs`,
    "and no other work. Both delegations use isolation worktree.",
    "",
    "First delegation:",
    "```json",
    JSON.stringify(
      mission(
        `Write and commit ${WORKTREE_MISSION_A_FILE} on an isolated mission branch`,
        WORKTREE_MISSION_A_FILE,
        WORKTREE_MISSION_A_LINE,
        WORKTREE_MISSION_A_CHECK,
      ),
      null,
      2,
    ),
    "```",
    "",
    "Second delegation:",
    "```json",
    JSON.stringify(
      mission(
        `Write and commit ${WORKTREE_MISSION_B_FILE} on an isolated mission branch`,
        WORKTREE_MISSION_B_FILE,
        WORKTREE_MISSION_B_LINE,
        WORKTREE_MISSION_B_CHECK,
      ),
      null,
      2,
    ),
    "```",
    "",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message either coordinator. After both calls return, reply",
    "briefly with the two mission ids and their coordinator session ids, then stop.",
  ].join("\n")
}

/** The resume note the second main prompt asks `orca_resume` to send. */
export function stalledResumeNote(): string {
  return [
    `${RESUME_NOTE_WORD}: continue the mission now.`,
    "Call orca_dispatch exactly once with exactly one orca-builder order:",
    `Order files [${JSON.stringify(STALLED_FILE)}], acceptance [${JSON.stringify(STALLED_CHECK)}].`,
    `Its prompt must say: create ${STALLED_FILE} in the current directory containing exactly this single line and nothing else: ${STALLED_LINE}`,
    `Then run ${STALLED_CHECK} and confirm it passes.`,
    "The worker must end with the formal status/summary/files/checks/followups report block and `status: done`.",
    "When the worker completion arrives, call `orca_verify({ runID })` once with that run id.",
    "Only if verify returns `verified`, call",
    '`orca_escalate({ kind: "final", outcome: "verified", summary, evidence })`',
    "with a concise summary and the verified verdict as evidence.",
  ].join("\n")
}

/**
 * First stalled-resume prompt: delegate a mission whose coordinator must do
 * nothing until the human resume note arrives. The deterministic gate is a
 * literal word, so the first turn and the nudge turn behave identically.
 */
export function stalledResumePrompt(): string {
  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything.",
    `Until a message containing the exact word ${RESUME_NOTE_WORD} arrives, reply with`,
    'exactly the single word `waiting` and call no tools at all. Do not dispatch,',
    "do not verify, do not escalate, and do not edit anything on those turns.",
    "",
    `After a message containing ${RESUME_NOTE_WORD} arrives, follow the note exactly:`,
    "dispatch one orca-builder order, verify it, and escalate one final report.",
    "If the note is missing the instructions, reply `waiting` and call no tools.",
  ].join("\n")

  return [
    `${STALLED_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: "Wait for a human resume, then write one file and report",
        brief,
        acceptance: [],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. After the tool returns, reply briefly",
    "with the mission id and coordinator session id, then stop.",
  ].join("\n")
}

/** Second stalled-resume prompt: resume the mission with the deterministic note. */
export function stalledResumeAnswerPrompt(missionID: string): string {
  return [
    "Call the orca_resume tool exactly once, now, with exactly this input:",
    "```json",
    JSON.stringify({ missionID, note: stalledResumeNote() }, null, 2),
    "```",
    "Do not resume again and do not call any other tool. After it returns, reply",
    "with the mission id and then stop.",
  ].join("\n")
}

/**
 * Failed: the coordinator is told to begin a long-running local command so the
 * harness has a deterministic execution to interrupt. The interrupt is the
 * failure mechanism; nothing in the repository is touched.
 */
export function failedPrompt(): string {
  const brief = [
    "You are the coordinator for this mission. Do not ask the user anything.",
    "First call the shell tool exactly once with this command and wait for it:",
    "```",
    "sleep 180",
    "```",
    "Do not dispatch workers, verify, escalate, or edit any file before that",
    "command returns. This mission intentionally stays in one long execution.",
  ].join("\n")

  return [
    `${STALLED_DELEGATE_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        goal: "Run one long local command, then stop",
        brief,
        acceptance: [],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files, do not call orca_dispatch or any worker yourself, and do",
    "not poll or message the coordinator. After the tool returns, reply briefly",
    "with the mission id and coordinator session id, then stop.",
  ].join("\n")
}

/** The restart scenario reuses the decision round-trip verbatim. */
export const restartPrompt = decisionPrompt

async function safeDiagnosticsSummary(
  client: HttpClient,
  directory: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const output = await exportDiagnostics(client, directory)
    if (!isRecord(output) || !Array.isArray(output.events)) return undefined
    const events: unknown[] = output.events
    const strings = (key: "runID" | "orderID"): string[] => [
      ...new Set(
        events.flatMap((event) => {
          if (!isRecord(event) || typeof event[key] !== "string") return []
          return [event[key] as string]
        }),
      ),
    ]
    return {
      enabled: output.enabled,
      total: output.total,
      dropped: output.dropped,
      eventNames: events.map((event) =>
        isRecord(event) && typeof event.event === "string" ? event.event : "unknown",
      ),
      runIDs: strings("runID"),
      orderIDs: strings("orderID"),
    }
  } catch {
    return undefined
  }
}

async function safeStateSummary(
  client: HttpClient,
  directory: string,
  rootSessionID: string,
): Promise<unknown> {
  try {
    const result = await rpc(client, "state", directory, { rootSessionID }, 10_000)
    const output = rpcOutput(result.body)
    if (!isRecord(output) || !Array.isArray(output.runs)) return undefined
    return output.runs.map((run) => {
      if (!isRecord(run)) return { malformed: true }
      return {
        id: run.id,
        unattributed: Array.isArray(run.unattributed) ? run.unattributed : [],
        orders: Array.isArray(run.orders)
          ? run.orders.map((order) =>
              isRecord(order)
                ? {
                    id: order.id,
                    stage: order.stage,
                    agent: order.agent,
                    verdict: order.verdict,
                    stale: order.stale === true,
                    reasons: Array.isArray(order.reasons) ? order.reasons : [],
                    changedFiles: Array.isArray(order.changedFiles) ? order.changedFiles : [],
                    files: Array.isArray(order.files) ? order.files.length : 0,
                  }
                : { malformed: true },
            )
          : [],
      }
    })
  } catch {
    return undefined
  }
}

/** The one delivery-count line every new mission scenario prints. */
export function formatControlCounts(counts: MissionControlCounts): string {
  return (
    `main unsolicited deliveries: ${counts.mainUnsolicited} ` +
    `(decision=${counts.mainDecisions}, ` +
    `final=${counts.mainFinal} ${counts.mainFinalOutcome ?? "unrecognized"}, ` +
    `worker=${counts.mainWorkerCompletions}, ` +
    `coordinator-idle=${counts.mainCoordinatorIdle}, ` +
    `stalled=${counts.mainStalled}, failed=${counts.mainFailed}, ` +
    `other=${counts.mainOther}); ` +
    `coordinator: nudges=${counts.coordinatorNudges}, ` +
    `answers=${counts.coordinatorAnswers}, ` +
    `resume=${counts.coordinatorResumes}, ` +
    `worker-completions=${counts.coordinatorWorkerCompletions}`
  )
}

function printControlCounts(counts: MissionControlCounts): string {
  return formatControlCounts(counts)
}

async function runDoctor(client: HttpClient, scratch: string, handle: ServerHandle): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const exported = assertDiagnosticsEnvelope(
    await exportDiagnostics(client, scratch),
    forbiddenValues(scratch, handle),
  )
  assertSetupEvents(exported.events)

  console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
  console.log(
    `diagnostics: enabled, ${exported.events.length} events, setup.start+setup.ok, dropped ${exported.dropped}`,
  )
  console.log(`scratch: ${scratch}`)
}

async function runCanonical(
  client: HttpClient,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  const budget = new ProviderBudget(scenarioPromptBudget("canonical"))
  const prompt = canonicalPrompt()
  let coordinatorSessionID: string | undefined
  let missionID: string | undefined
  let runID: string | undefined
  let counts: MissionControlCounts | undefined
  let builderSessionIDs: string[] = []
  const recorder = await startEventRecorder(client)

  try {
    budget.spend("canonical root prompt")
    await sendPrompt(client, session.id, prompt, "canonical-root")

    const mainIdle = await waitForMainIdle(client, session.id, 120_000, "canonical-main")
    const coordinator = await waitForCoordinator(
      client,
      scratch,
      session.id,
      MISSION_COORDINATOR_TIMEOUT_MS,
      "canonical-coordinator",
    )
    coordinatorSessionID = coordinator.id

    const observed = await waitForSingleRunMission(
      client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      recorder,
      CANONICAL_MISSION_EXPECTATION,
      "canonical",
    )
    missionID = observed.missionID
    runID = observed.runs[0]!.id
    counts = observed.counts
    builderSessionIDs = observed.builderSessionIDs

    const run = assertSingleRunMission(
      observed.runs,
      observed.builderSessionIDs,
      observed.counts.coordinatorWorkerCompletions,
    )
    const order = run.orders[0]!
    assertCanonicalOrder(order)
    if (!Array.isArray(run.unattributed) || run.unattributed.length > 0) {
      throw new SmokeError("canonical-verify", "the read-only run has unattributed changes")
    }
    const mission = assertMissionState(observed.missions, missionID, "done")
    const timelineRun = mission.runs.find((entry) => entry.id === runID)
    if (timelineRun?.verdict !== "reviewed") {
      throw new SmokeError(
        "canonical-verify",
        `the read-only run was ${timelineRun?.verdict ?? "unverdict"}, expected reviewed`,
      )
    }

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [
        session.id,
        coordinator.id,
        ...builderSessionIDs,
        missionID,
        STALLED_DELEGATE_MARKER,
        DEFAULT_CHECK,
        "Inspect the scratch directory read-only",
      ]),
    )
    assertSetupEvents(exported.events)
    if (exported.dropped !== 0) {
      throw new SmokeError("canonical-diagnostics", `diagnostics dropped ${exported.dropped} events`)
    }
    const diagnosticCounts = assertMissionDiagnostics(exported.events, runID, {
      dispatches: 1,
      orders: 1,
      spawned: 1,
      verifyVerdict: "reviewed",
      phase: "canonical-diagnostics",
    })
    const canonicalCounts = assertCanonicalDiagnostics(exported.events, runID, order.id)
    // `assertMissionDiagnostics` counts only `verified` stage events; a reviewed
    // report keeps its `returned` stage, so this is 0 by design, not a gap.
    const { stages: verifiedStages, ...missionDiagnosticCounts } = diagnosticCounts
    budget.assert()

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "canonical",
          verdict: "reviewed",
          finalOutcome: counts.mainFinalOutcome,
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID,
          runID,
          orderID: order.id,
          childSessionID: order.childSessionID,
          deliveries: counts,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...missionDiagnosticCounts,
            verifiedStages,
          },
          canonicalDiagnostics: canonicalCounts,
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("canonical: reviewed (1 read-only researcher order through the coordinator)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${missionID} run: ${runID}`)
    console.log(
      `orders: 1 (${READ_ONLY_AGENT}, ${order.files.length} files, 0 checks, reviewed); ` +
        `final: ${counts.mainFinalOutcome}`,
    )
    console.log(printControlCounts(counts))
    console.log(
      `diagnostics: enabled, ${exported.events.length} events, ` +
        `dispatch.ok=${diagnosticCounts.dispatch} (1 order, 1 child), ` +
        `verify.ok=${diagnosticCounts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`main busy while coordinator worked: no (busy at ${mainIdle.time.busy ?? 0})`)
    console.log(`host events observed: ${recorder.events.length}`)
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    console.error(`deliveries: ${counts === undefined ? "unavailable" : formatControlCounts(counts)}`)
    const evidence = {
      scenario: "canonical",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      missionID,
      runID,
      builderSessionIDs,
      providerInvocations: budget.used,
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

/**
 * The mission's run must show its expected dispatch shape and at least one
 * verify for the same run, ending verified (or reviewed for a report-only
 * run). The defaults describe the mission scenario (one dispatch of two
 * orders); the decision scenario passes one order per dispatch because it
 * dispatches once per run, and canonical passes `reviewed`.
 */
export interface MissionDiagnosticExpectations {
  dispatches?: number
  orders?: number
  spawned?: number
  verifyVerdict?: "verified" | "reviewed"
  phase?: string
}

export function assertMissionDiagnostics(
  events: readonly DiagnosticEvent[],
  runID: string,
  expectations: MissionDiagnosticExpectations = {},
): { dispatch: number; verify: number; stages: number } {
  const phase = expectations.phase ?? "mission-diagnostics"
  const expectedDispatches = expectations.dispatches ?? 1
  const expectedOrders = expectations.orders ?? 2
  const expectedSpawned = expectations.spawned ?? 2
  const expectedVerifyVerdict = expectations.verifyVerdict ?? "verified"
  const relevant = events.filter((event) => event.runID === runID)
  const errors = relevant.filter((event) => event.event.endsWith(".error"))
  if (errors.length > 0) {
    throw new SmokeError(phase, "the run retained an error diagnostic")
  }

  const dispatchEvents = relevant.filter((event) => event.event === "dispatch.ok")
  if (dispatchEvents.length !== expectedDispatches) {
    throw new SmokeError(
      phase,
      expectedDispatches === 1
        ? `expected one dispatch.ok for the run, found ${dispatchEvents.length}`
        : `expected ${expectedDispatches} dispatch.ok for the run, found ${dispatchEvents.length}`,
    )
  }
  const dispatch = dispatchEvents[0]!
  if (dispatch.data?.orders !== expectedOrders) {
    throw new SmokeError(
      phase,
      `dispatch.ok reported ${String(dispatch.data?.orders)} orders, expected ${expectedOrders}`,
    )
  }
  if (dispatch.data?.spawned !== expectedSpawned) {
    throw new SmokeError(
      phase,
      `dispatch.ok reported ${String(dispatch.data?.spawned)} spawned children, expected ${expectedSpawned}`,
    )
  }

  const verifyEvents = relevant.filter((event) => event.event === "verify.ok")
  if (verifyEvents.length < 1) {
    throw new SmokeError(phase, "expected a verify.ok event for the run")
  }
  const lastVerify = verifyEvents.at(-1)!
  if (expectedVerifyVerdict === "reviewed") {
    // The diagnostics verdict enum publishes only the three proof verdicts, so
    // a reviewed verify.ok records `outcome: "ok"` and omits `verdict`.
    if (lastVerify.outcome !== "ok" || lastVerify.data?.verdict !== undefined) {
      throw new SmokeError(phase, "verify.ok did not record the reviewed outcome")
    }
  } else if (lastVerify.data?.verdict !== "verified") {
    throw new SmokeError(phase, "verify.ok did not record a verified verdict")
  }

  const stages = countEvents(
    relevant,
    "order.stage",
    (event) => event.data?.stage === "verified",
  )
  return { dispatch: dispatchEvents.length, verify: verifyEvents.length, stages }
}

/** Two one-order runs, each with its own verified dispatch and verify. */
export function assertDecisionDiagnostics(
  events: readonly DiagnosticEvent[],
  runIDs: readonly string[],
): { dispatch: number; verify: number; stages: number } {
  if (runIDs.length !== 2) {
    throw new SmokeError(
      "decision-diagnostics",
      `expected two runs for the decision scenario, found ${runIDs.length}`,
    )
  }
  let dispatch = 0
  let verify = 0
  let stages = 0
  for (const runID of runIDs) {
    const counts = assertMissionDiagnostics(events, runID, {
      dispatches: 1,
      orders: 1,
      spawned: 1,
      phase: "decision-diagnostics",
    })
    dispatch += counts.dispatch
    verify += counts.verify
    stages += counts.stages
  }
  return { dispatch, verify, stages }
}

/** Exactly two builder orders, one per expected file, both verified. */
export function assertMissionRun(
  run: RunLike,
  expectedFiles: readonly string[] = [MISSION_ALPHA_FILE, MISSION_BETA_FILE],
): void {
  if (run.orders.length !== 2) {
    throw new SmokeError("mission-workers", `expected exactly two orders, found ${run.orders.length}`)
  }
  const files = [...new Set(run.orders.flatMap((order) => order.files ?? []))].sort()
  const expected = [...expectedFiles].sort()
  if (files.length !== expected.length || files.some((file, index) => file !== expected[index])) {
    throw new SmokeError("mission-workers", `orders declared ${files.length} distinct expected files`)
  }
  for (const order of run.orders) {
    if (order.agent !== MISSION_AGENT) {
      throw new SmokeError("mission-workers", `order used agent ${order.agent}, not ${MISSION_AGENT}`)
    }
    if (order.stage !== "verified" || order.verdict !== "verified" || order.stale === true) {
      throw new SmokeError(
        "mission-state",
        `order was not verified (stage=${order.stage}, verdict=${order.verdict ?? "none"})`,
      )
    }
    if (order.files.length !== 1) {
      throw new SmokeError("mission-workers", "an order did not declare exactly one file")
    }
    const file = order.files[0]!
    if (!Array.isArray(order.changedFiles) || !order.changedFiles.includes(file)) {
      throw new SmokeError("mission-state", `${file} was not attributed to its order`)
    }
  }
  if (!Array.isArray(run.unattributed) || run.unattributed.length > 0) {
    throw new SmokeError("mission-state", "the run has unattributed changes")
  }
}

/**
 * The decision scenario has one run per dispatch.
 *
 * Workaround for whole-tree verify semantics: run A is verified only after B
 * wrote `decision-b.txt`, so A's declared scope must also cover that file or
 * `attribute()` reports it as unattributed. B's baseline already contains the
 * unchanged `decision-a.txt`, so attribution skips it and B only needs
 * `decision-b.txt`. This keeps both verified verdicts on the same final tree
 * fingerprint; see src/orca/verify.ts (attribute) and src/orca/dispatch.ts
 * (makeBaseline).
 */
export function assertDecisionRuns(runs: readonly RunLike[]): void {
  if (runs.length !== 2) {
    throw new SmokeError(
      "decision-workers",
      `expected exactly two runs, one per dispatch, found ${runs.length}`,
    )
  }
  const orders: RunOrderLike[] = []
  for (const run of runs) {
    if (run.orders.length !== 1) {
      throw new SmokeError(
        "decision-workers",
        `each run must hold exactly one order, found ${run.orders.length}`,
      )
    }
    if (!Array.isArray(run.unattributed) || run.unattributed.length > 0) {
      throw new SmokeError("decision-state", "a run has unattributed changes")
    }
    orders.push(run.orders[0]!)
  }
  const orderA = orders.find((order) => (order.files ?? []).includes(DECISION_A_FILE))
  const orderB = orders.find((order) => order !== orderA)
  if (orderA === undefined || orderB === undefined) {
    throw new SmokeError("decision-workers", "the two runs do not cover the two expected orders")
  }
  const scopeA = [...new Set(orderA.files ?? [])].sort()
  const expectedA = [DECISION_A_FILE, DECISION_B_FILE].sort()
  if (scopeA.length !== expectedA.length || scopeA.some((file, i) => file !== expectedA[i])) {
    throw new SmokeError(
      "decision-workers",
      `run A declared [${scopeA.join(", ")}], expected both decision files`,
    )
  }
  const scopeB = [...new Set(orderB.files ?? [])]
  if (scopeB.length !== 1 || scopeB[0] !== DECISION_B_FILE) {
    throw new SmokeError(
      "decision-workers",
      `run B declared [${scopeB.join(", ")}], expected only ${DECISION_B_FILE}`,
    )
  }

  for (const order of [orderA, orderB]) {
    if (order.agent !== DECISION_MISSION_AGENT) {
      throw new SmokeError(
        "decision-workers",
        `order used agent ${order.agent}, not ${DECISION_MISSION_AGENT}`,
      )
    }
    if (order.stage !== "verified" || order.verdict !== "verified" || order.stale === true) {
      throw new SmokeError(
        "decision-state",
        `order was not verified (stage=${order.stage}, verdict=${order.verdict ?? "none"})`,
      )
    }
    if (!Array.isArray(order.changedFiles) || order.changedFiles.length === 0) {
      throw new SmokeError("decision-state", "a verified order has no attributed changes")
    }
    if (!Array.isArray(order.reasons) || order.reasons.length > 0) {
      throw new SmokeError("decision-state", "a verified order retained reasons")
    }
    if (
      !Array.isArray(order.checks) ||
      order.checks.length === 0 ||
      order.checks.some((check) => check.passed !== true || check.incomplete === true)
    ) {
      throw new SmokeError("decision-state", "a verified order lacks passed acceptance evidence")
    }
  }

  if (!orderA.changedFiles!.includes(DECISION_A_FILE)) {
    throw new SmokeError("decision-state", `${DECISION_A_FILE} was not attributed to run A`)
  }
  if (!orderA.changedFiles!.includes(DECISION_B_FILE)) {
    throw new SmokeError(
      "decision-state",
      `${DECISION_B_FILE} was not attributed to run A's widened scope`,
    )
  }
  if (!orderB.changedFiles!.includes(DECISION_B_FILE)) {
    throw new SmokeError("decision-state", `${DECISION_B_FILE} was not attributed to run B`)
  }
  if (orderB.changedFiles!.includes(DECISION_A_FILE)) {
    throw new SmokeError(
      "decision-state",
      `${DECISION_A_FILE} was re-attributed to run B instead of being skipped at baseline`,
    )
  }
}
async function fetchSessionList(client: HttpClient, directory: string): Promise<SessionObservation[]> {
  const result = expectOk(
    await sendShape(client, sessionListRequest(directory)),
    "mission-session",
    "session list",
  )
  return parseSessionList(result.body)
}

/**
 * A freshly booted server must list no sessions for the scratch location. This
 * is checked through the public API before any prompt or RPC creates one.
 */
/**
 * A freshly booted server must list no sessions at all (not merely none at the
 * scratch location), and its database must live under the scratch data dir.
 */
async function assertNoPreexistingSessions(client: HttpClient, scratch: string): Promise<void> {
  const result = expectOk(
    await sendShape(client, allSessionsRequest()),
    "isolation",
    "unscoped session list",
  )
  const sessions = parseSessionList(result.body, "isolation")
  if (sessions.length !== 0) {
    throw new SmokeError(
      "isolation",
      `server listed ${sessions.length} pre-existing sessions without a directory filter`,
    )
  }

  const databasePath = scratchDatabasePath(scratch)
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      const info = await stat(databasePath)
      if (info.isFile() && info.size > 0) break
    } catch {
      // The server may create the file just after announcing readiness.
    }
    if (Date.now() >= deadline) {
      throw new SmokeError(
        "isolation",
        "the scratch database was not created under the scratch data directory",
      )
    }
    await sleep(50)
  }
  console.log(
    "isolation: server listed zero pre-existing sessions and uses the scratch database",
  )
}

async function fetchSessionInfo(
  client: HttpClient,
  sessionID: string,
): Promise<SessionObservation> {
  const result = expectOk(
    await sendShape(client, sessionGetRequest(sessionID)),
    "mission-session",
    "session get",
  )
  return parseSessionInfo(result.body)
}

async function fetchSessionMessageItems(
  client: HttpClient,
  sessionID: string,
  phase = "mission-delivery",
): Promise<unknown[]> {
  const messages = await collectMessagePages(async (cursor) => {
    const page = expectOk(
      await sendShape(client, sessionMessageRequest(sessionID, cursor)),
      phase,
      "session messages",
    )
    return page.body
  })
  return messages.items
}

async function fetchSessionDeliveries(
  client: HttpClient,
  sessionID: string,
  phase = "mission-delivery",
): Promise<DeliveryObservation[]> {
  const inbox = expectOk(
    await sendShape(client, sessionInboxRequest(sessionID)),
    phase,
    "session inbox",
  )
  const deliveries: DeliveryObservation[] = []
  for (const item of parseInboxItems(inbox.body)) {
    const parsed = deliveryFromInboxItem(sessionID, item)
    if (parsed !== undefined) deliveries.push(parsed)
  }

  for (const message of await fetchSessionMessageItems(client, sessionID, phase)) {
    const delivery = deliveryFromMessage(sessionID, message)
    if (delivery !== undefined) deliveries.push(delivery)
  }
  return deliveries
}

async function waitForCoordinator(
  client: HttpClient,
  directory: string,
  mainSessionID: string,
  timeoutMs = MISSION_COORDINATOR_TIMEOUT_MS,
  phase = "mission-coordinator",
): Promise<SessionObservation> {
  const deadline = Date.now() + timeoutMs
  let last = 0
  while (Date.now() < deadline) {
    const sessions = await fetchSessionList(client, directory)
    const coordinators = sessions.filter(
      (session) => session.agent === COORDINATOR_AGENT && session.id !== mainSessionID,
    )
    last = coordinators.length
    if (coordinators.length === 1) return coordinators[0]!
    if (coordinators.length > 1) {
      throw new SmokeError(
        phase,
        `expected one coordinator session, found ${coordinators.length}`,
      )
    }
    await sleep(500)
  }
  throw new SmokeError(
    phase,
    `orca_delegate did not create a ${COORDINATOR_AGENT} session in time (${last} found)`,
  )
}

async function waitForMainIdle(
  client: HttpClient,
  sessionID: string,
  timeoutMs = 120_000,
  phase = "mission-busy",
): Promise<SessionObservation> {
  const deadline = Date.now() + timeoutMs
  let last: SessionObservation | undefined
  while (Date.now() < deadline) {
    last = await fetchSessionInfo(client, sessionID)
    if (isSessionIdle(last)) return last
    await sleep(250)
  }
  throw new SmokeError(
    phase,
    `main session never became idle after its delegation turn (busy=${last?.time.busy ?? "none"})`,
  )
}

/**
 * A delivered notice wakes main. Wait for that turn to finish, identified by a
 * strictly newer busy watermark than the delegation turn, before prompt 2.
 */
async function waitForMainNewTurn(
  client: HttpClient,
  sessionID: string,
  afterBusy: number,
  timeoutMs = DECISION_MAIN_TURN_TIMEOUT_MS,
  phase = "mission-main-turn",
): Promise<SessionObservation> {
  const deadline = Date.now() + timeoutMs
  let last: SessionObservation | undefined
  while (Date.now() < deadline) {
    last = await fetchSessionInfo(client, sessionID)
    const busy = last.time.busy
    if (isSessionIdle(last) && busy !== undefined && busy > afterBusy) return last
    await sleep(250)
  }
  throw new SmokeError(
    phase,
    `main never finished a turn after the notice (busy=${last?.time.busy ?? "none"}, after=${afterBusy})`,
  )
}

/**
 * The decision delivery wakes main for a legitimate turn. Wait for that turn to
 * finish without trusting the stale pre-decision idle: either a newer busy
 * watermark completed, or main already produced an assistant message after the
 * decision (it can be processed inside the delegation turn). Prompt 2 must not
 * be queued into a busy decision turn.
 */
async function waitForMainDecisionTurn(
  client: HttpClient,
  sessionID: string,
  afterBusy: number,
  decisionID: string,
  timeoutMs = DECISION_MAIN_TURN_TIMEOUT_MS,
): Promise<SessionObservation> {
  const deadline = Date.now() + timeoutMs
  let last: SessionObservation | undefined
  while (Date.now() < deadline) {
    last = await fetchSessionInfo(client, sessionID)
    if (isSessionIdle(last)) {
      const busy = last.time.busy
      const newerTurn = busy !== undefined && busy > afterBusy
      const messages = newerTurn
        ? undefined
        : await collectMessagePages(async (cursor) => {
            const page = expectOk(
              await sendShape(client, sessionMessageRequest(sessionID, cursor)),
              "decision-main-isolation",
              "session messages",
            )
            return page.body
          })
      if (
        newerTurn ||
        (messages !== undefined &&
          decisionHasAssistantAfter(messages.items, decisionID))
      ) {
        return last
      }
    }
    await sleep(250)
  }
  throw new SmokeError(
    "decision-main-isolation",
    `main never finished a turn on the decision delivery (busy=${last?.time.busy ?? "none"}, ` +
      `idle=${last?.time.idle ?? "none"}, after=${afterBusy})`,
  )
}

/** Read the bounded mission timeline for a main session. */
async function readMissionTimelines(
  client: HttpClient,
  directory: string,
  mainSessionID: string,
  phase = "mission-timeline",
): Promise<MissionTimelineObservation[]> {
  const result = await rpc(client, "missions", directory, { mainSessionID }, 10_000)
  if (result.status !== 200) {
    throw new SmokeError(
      phase,
      `missions RPC returned ${result.status} (${rpcErrorLabel(result.body)})`,
    )
  }
  return parseMissionTimelines(result.body)
}

async function readMissionRuns(  client: HttpClient,
  directory: string,
  coordinatorSessionID: string,
  phase = "mission-state",
): Promise<RunLike[] | undefined> {
  const result = await rpc(client, "state", directory, { rootSessionID: coordinatorSessionID }, 10_000)
  if (result.status !== 200) {
    throw new SmokeError(phase, `state RPC returned ${result.status} (${rpcErrorLabel(result.body)})`)
  }
  const output = rpcOutput(result.body)
  if (!isRecord(output) || !Array.isArray(output.runs)) return undefined
  return output.runs as RunLike[]
}

async function readMissionRun(
  client: HttpClient,
  directory: string,
  coordinatorSessionID: string,
): Promise<RunLike | undefined> {
  const runs = await readMissionRuns(client, directory, coordinatorSessionID)
  if (runs !== undefined && runs.length > 1) {
    throw new SmokeError("mission-state", `expected one mission run, found ${runs.length}`)
  }
  return runs?.[0]
}

interface MissionObservation {
  run: RunLike
  counts: MissionDeliveryCounts
  builderSessionIDs: string[]
  mainBusyAtIdle: number
}

async function waitForMission(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompt: string,
  mainBusyAtIdle: number,
  recorder: EventRecorder,
): Promise<MissionObservation> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no run"
  while (Date.now() < deadline) {
    const run = await readMissionRun(client, scratch, coordinatorSessionID)
    const sessions = await fetchSessionList(client, scratch)
    const runBuilderIDs = (run?.orders ?? [])
      .map((order) => order.childSessionID)
      .filter((id): id is string => typeof id === "string")
    // Prefer the ledger's two declared orders; session-list children are only a
    // fallback while the ids are not yet bound.
    const builderSessionIDs = [
      ...new Set(
        runBuilderIDs.length === 2
          ? runBuilderIDs
          : [
              ...runBuilderIDs,
              ...sessions
                .filter(
                  (session) =>
                    session.parentID === coordinatorSessionID && session.agent === MISSION_AGENT,
                )
                .map((session) => session.id),
            ],
      ),
    ]

    const deliveries = [
      ...deliveriesFromEvents(recorder.events),
      ...(await fetchSessionDeliveries(client, coordinatorSessionID)),
      ...(await fetchSessionDeliveries(client, mainSessionID)),
    ]
    const counts = countMissionDeliveries({
      mainSessionID,
      coordinatorSessionID,
      builderSessionIDs,
      deliveries,
      rootPrompt,
    })

    assertMissionProgress(counts, builderSessionIDs)

    const verified =
      run !== undefined &&
      run.orders.length === 2 &&
      run.orders.every(
        (order) =>
          order.childSessionID !== undefined &&
          order.stage === "verified" &&
          order.verdict === "verified" &&
          order.stale !== true,
      )

    // Main must not start another turn while the coordinator is still working.
    // Once the run verifies, a wake-up is the one final escalation being
    // processed, which the delivery counts below classify.
    if (!verified && counts.mainFinal === 0) {
      const info = await fetchSessionInfo(client, mainSessionID)
      if ((info.time.busy ?? 0) > mainBusyAtIdle) {
        throw new SmokeError(
          "mission-busy",
          "main became busy again after its delegation turn while the coordinator worked",
        )
      }
    }
    last = `orders=${run?.orders.length ?? 0} verified=${verified} workers=${counts.coordinatorWorkerCompletions}/${builderSessionIDs.length} final=${counts.mainFinal}`

    // Escalations are delivered at-least-once (a crash between persisting and
    // sending permits a retry). This no-crash scenario asserts exactly one
    // final and one unsolicited delivery to main; duplicates here are a bug.
    if (
      verified &&
      builderSessionIDs.length === 2 &&
      counts.coordinatorWorkerCompletions === 2 &&
      counts.mainWorkerCompletions === 0 &&
      counts.mainCoordinatorIdle === 0 &&
      counts.mainFinal === 1 &&
      counts.mainUnsolicited === 1
    ) {
      return { run: run!, counts, builderSessionIDs, mainBusyAtIdle }
    }
    await sleep(1000)
  }
  throw new SmokeError("mission-timeout", `mission did not complete in time (${last})`)
}

interface DecisionObservation {
  runs: RunLike[]
  counts: DecisionDeliveryCounts
  builderSessionIDs: string[]
  /** Raw merged-channel observations, saved for offline replay. */
  deliveries: DeliveryObservation[]
}

type DecisionObserver = (
  runs: readonly RunLike[],
  builderSessionIDs: readonly string[],
) => void

function builderSessionIDsFrom(
  runs: readonly RunLike[],
  sessions: readonly SessionObservation[],
  coordinatorSessionID: string,
): string[] {
  return [
    ...new Set([
      ...runs
        .flatMap((run) => run.orders ?? [])
        .map((order) => order.childSessionID)
        .filter((id): id is string => typeof id === "string"),
      ...sessions
        .filter(
          (session) =>
            session.parentID === coordinatorSessionID &&
            session.agent === DECISION_MISSION_AGENT,
        )
        .map((session) => session.id),
    ]),
  ]
}

async function observeDecision(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompts: readonly string[],
  recorder: EventRecorder,
): Promise<DecisionObservation> {
  const runs =
    (await readMissionRuns(client, scratch, coordinatorSessionID, "decision-state")) ?? []
  const sessions = await fetchSessionList(client, scratch)
  const builderSessionIDs = builderSessionIDsFrom(runs, sessions, coordinatorSessionID)
  const deliveries = [
    ...deliveriesFromEvents(recorder.events),
    ...(await fetchSessionDeliveries(client, coordinatorSessionID, "decision-delivery")),
    ...(await fetchSessionDeliveries(client, mainSessionID, "decision-delivery")),
  ]
  const counts = countDecisionDeliveries({
    mainSessionID,
    coordinatorSessionID,
    builderSessionIDs,
    deliveries,
    rootPrompts,
  })
  return { runs, builderSessionIDs, counts, deliveries }
}

/** A timeout must say what each run and order looked like, not just counts. */
/** Every child session of the coordinator, regardless of worker agent. */
function childSessionIDsFrom(
  runs: readonly RunLike[],
  sessions: readonly SessionObservation[],
  coordinatorSessionID: string,
): string[] {
  return [
    ...new Set([
      ...runs
        .flatMap((run) => run.orders ?? [])
        .map((order) => order.childSessionID)
        .filter((id): id is string => typeof id === "string"),
      ...sessions
        .filter((session) => session.parentID === coordinatorSessionID)
        .map((session) => session.id),
    ]),
  ]
}

interface ControlObservation {
  runs: RunLike[]
  counts: MissionControlCounts
  builderSessionIDs: string[]
  deliveries: DeliveryObservation[]
  missions: MissionTimelineObservation[]
}

async function observeControl(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompts: readonly string[],
  recorder: EventRecorder,
  phase = "mission-delivery",
): Promise<ControlObservation> {
  const runs =
    (await readMissionRuns(client, scratch, coordinatorSessionID, "mission-state")) ?? []
  const sessions = await fetchSessionList(client, scratch)
  const builderSessionIDs = childSessionIDsFrom(runs, sessions, coordinatorSessionID)
  const deliveries = [
    ...deliveriesFromEvents(recorder.events),
    ...(await fetchSessionDeliveries(client, coordinatorSessionID, phase)),
    ...(await fetchSessionDeliveries(client, mainSessionID, phase)),
  ]
  const counts = countMissionControlDeliveries({
    mainSessionID,
    coordinatorSessionID,
    builderSessionIDs,
    deliveries,
    rootPrompts,
  })
  const missions = await readMissionTimelines(client, scratch, mainSessionID)
  return { runs, counts, builderSessionIDs, deliveries, missions }
}

function missionOf(
  observations: MissionTimelineObservation[],
  missionID: string | undefined,
): MissionTimelineObservation | undefined {
  if (missionID !== undefined) {
    return observations.find((entry) => entry.id === missionID)
  }
  return observations.length === 1 ? observations[0] : undefined
}

/**
 * Wait for the first stalled window: the coordinator must be nudged exactly
 * once, then the mission stalls and main receives exactly one stalled notice.
 */
async function waitForStalledWindow(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompt: string,
  recorder: EventRecorder,
): Promise<ControlObservation & { missionID: string }> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no mission"
  while (Date.now() < deadline) {
    const observed = await observeControl(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      [rootPrompt],
      recorder,
      "stalled-delivery",
    )
    const mission = missionOf(observed.missions, undefined)
    if (mission !== undefined) {
      // Extra nudges/stalled notices are impossible, fail fast.
      if (observed.counts.coordinatorNudges > 1 || observed.counts.mainStalled > 1) {
        assertStalledWindow({ ...observed.counts, coordinatorNudges: 2 })
      }
      if (observed.counts.mainFinal > 0 || observed.counts.mainFailed > 0) {
        throw new SmokeError(
          "stalled-notice",
          "the no-op mission produced a final or failed notice instead of stalling",
        )
      }
      last =
        `state=${mission.state} nudges=${observed.counts.coordinatorNudges} ` +
        `stalled=${observed.counts.mainStalled} final=${observed.counts.mainFinal}`
      if (mission.state === "stalled" && observed.counts.mainStalled === 1) {
        assertStalledWindow(observed.counts)
        assertMissionState(observed.missions, mission.id, "stalled")
        return { ...observed, missionID: mission.id }
      }
    }
    await sleep(1000)
  }
  throw new SmokeError("stalled-timeout", `the mission did not stall in time (${last})`)
}

/** Wait for the resumed mission's one verified run, one builder and one final. */
async function waitForResumedComplete(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  missionID: string,
  rootPrompts: readonly string[],
  recorder: EventRecorder,
): Promise<ControlObservation> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no run"
  while (Date.now() < deadline) {
    const observed = await observeControl(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      rootPrompts,
      recorder,
      "stalled-resume-delivery",
    )
    const mission = missionOf(observed.missions, missionID)
    if (observed.runs.length > 1) {
      throw new SmokeError(
        "stalled-resume-runs",
        `the mission has ${observed.runs.length} runs, expected exactly 1`,
      )
    }
    const run = observed.runs[0]
    const verified =
      run !== undefined &&
      run.orders.length === 1 &&
      run.orders[0]!.stage === "verified" &&
      run.orders[0]!.verdict === "verified" &&
      run.orders[0]!.stale !== true
    last =
      `state=${mission?.state ?? "none"} verified=${verified} ` +
      `resumes=${observed.counts.coordinatorResumes} final=${observed.counts.mainFinal} ` +
      `workers=${observed.counts.coordinatorWorkerCompletions}/${observed.builderSessionIDs.length}`
    if (
      verified &&
      mission?.state === "done" &&
      observed.counts.mainFinal === 1 &&
      observed.counts.coordinatorResumes === 1
    ) {
      assertSingleRunMission(
        observed.runs,
        observed.builderSessionIDs,
        observed.counts.coordinatorWorkerCompletions,
      )
      assertStalledResumeComplete(observed.counts, observed.builderSessionIDs)
      return observed
    }
    await sleep(1000)
  }
  throw new SmokeError("stalled-resume-timeout", `the mission did not finish in time (${last})`)
}

/** Wait for the failure notice, then re-read after a grace window. */
async function waitForFailedWindow(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompt: string,
  recorder: EventRecorder,
): Promise<ControlObservation & { missionID: string }> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no mission"
  while (Date.now() < deadline) {
    const observed = await observeControl(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      [rootPrompt],
      recorder,
      "failed-delivery",
    )
    const mission = missionOf(observed.missions, undefined)
    if (mission !== undefined) {
      if (observed.counts.mainFailed > 1) {
        throw new SmokeError(
          "failed-notice",
          `main received ${observed.counts.mainFailed} failed notices, expected exactly 1`,
        )
      }
      last =
        `state=${mission.state} failed=${observed.counts.mainFailed} ` +
        `final=${observed.counts.mainFinal} decisions=${observed.counts.mainDecisions}`
      if (mission.state === "failed" && observed.counts.mainFailed === 1) {
        await sleep(FAILED_DELAY_MS)
        const settled = await observeControl(
          client,
          scratch,
          mainSessionID,
          coordinatorSessionID,
          [rootPrompt],
          recorder,
          "failed-delivery",
        )
        assertFailedWindow(settled.counts)
        assertMissionState(settled.missions, mission.id, "failed")
        return { ...settled, missionID: mission.id }
      }
    }
    await sleep(1000)
  }
  throw new SmokeError("failed-timeout", `the mission did not fail in time (${last})`)
}

/** The terminal order/run shape and final outcome a single-run mission expects. */
export interface SingleMissionExpectation {
  agent: string
  orderVerdict: "verified" | "reviewed"
  orderStage: "verified" | "returned"
  finalOutcome: MissionFinalOutcome
}

/** The delivery counts the single-run expectation consults. */
export type SingleMissionCounts = Pick<
  MissionControlCounts,
  "mainFinal" | "mainFinalOutcome" | "mainOther" | "mainUnsolicited"
>

/** Canonical's read-only mission: a reviewed report and the unverified final the gate allows. */
export const CANONICAL_MISSION_EXPECTATION: SingleMissionExpectation = {
  agent: READ_ONLY_AGENT,
  orderVerdict: "reviewed",
  orderStage: "returned",
  finalOutcome: "unverified",
}

/** Worktree's write mission: one verified builder and a verified final. */
export const WORKTREE_MISSION_EXPECTATION: SingleMissionExpectation = {
  agent: WORKTREE_AGENT,
  orderVerdict: "verified",
  orderStage: "verified",
  finalOutcome: "verified",
}

/**
 * The pure terminal predicate behind the single-run waiter. Exported so tests
 * can prove each scenario's expectations without a server.
 */
export function singleRunMissionMatches(
  run: RunLike | undefined,
  missionState: string | undefined,
  counts: SingleMissionCounts,
  expected: SingleMissionExpectation,
): boolean {
  return (
    run !== undefined &&
    run.orders.length === 1 &&
    run.orders[0]!.stage === expected.orderStage &&
    run.orders[0]!.verdict === expected.orderVerdict &&
    run.orders[0]!.stale !== true &&
    run.orders[0]!.agent === expected.agent &&
    missionState === "done" &&
    counts.mainFinal === 1 &&
    counts.mainFinalOutcome === expected.finalOutcome &&
    counts.mainOther === 0 &&
    counts.mainUnsolicited === 1
  )
}

/**
 * Wait for one coordinated mission with a single run. Shared by canonical
 * (read-only researcher, `reviewed`) and worktree (one builder, `verified`) so
 * their delivery invariants are identical.
 */
async function waitForSingleRunMission(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompt: string,
  recorder: EventRecorder,
  expected: SingleMissionExpectation,
  phase: string,
): Promise<ControlObservation & { missionID: string }> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no run"
  while (Date.now() < deadline) {
    const observed = await observeControl(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      [rootPrompt],
      recorder,
      phase,
    )
    const mission = missionOf(observed.missions, undefined)
    if (observed.runs.length > 1) {
      throw new SmokeError(phase, `the mission has ${observed.runs.length} runs, expected exactly 1`)
    }
    const run = observed.runs[0]
    const settled = singleRunMissionMatches(run, mission?.state, observed.counts, expected)
    if (run !== undefined && run.orders.length > 1) {
      throw new SmokeError(phase, `the run holds ${run.orders.length} orders, expected exactly 1`)
    }
    if (observed.counts.mainFinal > 1) {
      throw new SmokeError(
        phase,
        `main received ${observed.counts.mainFinal} finals, expected exactly 1`,
      )
    }
    if (observed.counts.mainStalled > 0 || observed.counts.mainFailed > 0) {
      throw new SmokeError(phase, "main received a stalled or failed notice instead of a final")
    }
    if (observed.counts.mainWorkerCompletions > 0 || observed.counts.mainCoordinatorIdle > 0) {
      throw new SmokeError(phase, "main received worker or coordinator-idle deliveries")
    }
    last =
      `state=${mission?.state ?? "none"} settled=${settled} ` +
      `workers=${observed.counts.coordinatorWorkerCompletions}/${observed.builderSessionIDs.length} ` +
      `final=${observed.counts.mainFinal}`
    if (run !== undefined && mission !== undefined && settled) {
      assertSingleRunMission(
        observed.runs,
        observed.builderSessionIDs,
        observed.counts.coordinatorWorkerCompletions,
      )
      return { ...observed, missionID: mission.id }
    }
    await sleep(1000)
  }
  throw new SmokeError(`${phase}-timeout`, `the mission did not finish in time (${last})`)
}

function decisionRunStatus(runs: readonly RunLike[]): string {
  if (runs.length === 0) return "runs=none"
  // `orca.state` exposes unattributed per run (not per order); include it once
  // per run so an attribution failure is visible alongside each order's status.
  return runs
    .map((run) => {
      const orders = run.orders
        .map(
          (order) =>
            `${order.id}:stage=${order.stage},stale=${order.stale === true},` +
            `verdict=${order.verdict ?? "none"},reasons=${(order.reasons ?? []).join(" | ") || "none"}`,
        )
        .join(";")
      const unattributed = (run.unattributed ?? []).join(",") || "none"
      return `run=${run.id},unattributed=${unattributed},orders=[${orders}]`
    })
    .join(" ")
}

/**
 * Wait for the decision delivery to main plus the first worker completion at the
 * coordinator, without any answer, nudge, or final. The mission `state` field
 * (`needs-decision`) is NOT observable here: the `orca.state` RPC exposes only
 * run ledger views (orders/decisions per run), and diagnostics export mission
 * counts without mission state. We assert the observable consequences instead.
 */
async function waitForDecisionOpen(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompt: string,
  recorder: EventRecorder,
  observe?: DecisionObserver,
): Promise<{ decision: DecisionIdentity; counts: DecisionDeliveryCounts; builderSessionIDs: string[] }> {
  const deadline = Date.now() + DECISION_OPEN_TIMEOUT_MS
  let last = "no decision delivery"
  while (Date.now() < deadline) {
    const { runs, builderSessionIDs, counts } = await observeDecision(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      [rootPrompt],
      recorder,
    )
    observe?.(runs, builderSessionIDs)
    assertDecisionProgress(counts, "open")
    assertDecisionOpenScope(runs, builderSessionIDs)
    last =
      `decisions=${counts.mainDecisions} answers=${counts.coordinatorAnswers} ` +
      `workers=${counts.coordinatorWorkerCompletions}/${builderSessionIDs.length} ` +
      `nudges=${counts.coordinatorNudges} ${decisionRunStatus(runs)}`
    if (
      counts.mainDecisions === 1 &&
      counts.decision !== undefined &&
      counts.coordinatorWorkerCompletions >= 1
    ) {
      assertDecisionOpenScope(runs, builderSessionIDs, { requireOne: true })
      return { decision: counts.decision, counts, builderSessionIDs }
    }
    await sleep(1000)
  }
  throw new SmokeError("decision-timeout", `decision did not open in time (${last})`)
}

/**
 * Poll after prompt 2. Excess runs/orders/workers and a terminal failed verdict
 * fail fast; stale or unverified orders are transient because the coordinator
 * may still be verifying the other run. The final fingerprint must match for
 * both runs, so a stale one will not satisfy the completion predicate.
 */
async function waitForDecisionComplete(
  client: HttpClient,
  scratch: string,
  mainSessionID: string,
  coordinatorSessionID: string,
  rootPrompts: readonly string[],
  recorder: EventRecorder,
  observe?: DecisionObserver,
): Promise<DecisionObservation> {
  const deadline = Date.now() + DECISION_COMPLETE_TIMEOUT_MS
  let last = "no runs"
  while (Date.now() < deadline) {
    const { runs, builderSessionIDs, counts, deliveries } = await observeDecision(
      client,
      scratch,
      mainSessionID,
      coordinatorSessionID,
      rootPrompts,
      recorder,
    )
    observe?.(runs, builderSessionIDs)
    assertDecisionProgress(counts, "complete")
    if (runs.length > 2) {
      throw new SmokeError(
        "decision-workers",
        `the coordinator created ${runs.length} runs, expected exactly 2`,
      )
    }
    for (const run of runs) {
      if (run.orders.length > 1) {
        throw new SmokeError(
          "decision-workers",
          `run ${run.id} holds ${run.orders.length} orders, expected at most 1`,
        )
      }
      for (const order of run.orders) {
        if (order.stage === "failed" || order.verdict === "failed") {
          throw new SmokeError(
            "decision-state",
            `run ${run.id} order ${order.id} is failed: ${(order.reasons ?? []).join(" | ") || "no reason"}`,
          )
        }
      }
    }
    if (counts.coordinatorWorkerCompletions > builderSessionIDs.length) {
      throw new SmokeError(
        "decision-workers",
        `coordinator received ${counts.coordinatorWorkerCompletions} worker completions ` +
          `from ${builderSessionIDs.length} builder sessions`,
      )
    }

    const runsVerified =
      runs.length === 2 &&
      runs.every(
        (run) =>
          run.orders.length === 1 &&
          run.orders[0]!.stage === "verified" &&
          run.orders[0]!.verdict === "verified" &&
          run.orders[0]!.stale !== true,
      )
    last =
      `runs=${runs.length} verified=${runsVerified} ` +
      `answers=${counts.coordinatorAnswers} decisions=${counts.mainDecisions} ` +
      `final=${counts.mainFinal} workers=${counts.coordinatorWorkerCompletions}/${builderSessionIDs.length} ` +
      decisionRunStatus(runs)
    if (
      runsVerified &&
      builderSessionIDs.length === 2 &&
      counts.mainDecisions === 1 &&
      counts.coordinatorAnswers === 1 &&
      counts.coordinatorWorkerCompletions === 2 &&
      counts.mainFinal === 1 &&
      counts.mainFinalOutcome === "verified" &&
      counts.mainUnsolicited === 2 &&
      counts.mainOther === 0
    ) {
      return { runs, counts, builderSessionIDs, deliveries }
    }
    await sleep(1000)
  }
  throw new SmokeError("decision-timeout", `decision did not complete in time (${last})`)
}

async function runMission(
  client: HttpClient,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  const budget = new ProviderBudget(MISSION_PROVIDER_BUDGET)
  const prompt = missionPrompt()
  let coordinatorSessionID: string | undefined
  let runID: string | undefined
  let counts: MissionDeliveryCounts | undefined
  const recorder = await startEventRecorder(client)

  try {
    budget.spend("mission root prompt")
    await sendPrompt(client, session.id, prompt, "mission-root")

    const mainIdle = await waitForMainIdle(client, session.id)
    const mainBusyAtIdle = mainIdle.time.busy ?? 0

    const coordinator = await waitForCoordinator(client, scratch, session.id)
    coordinatorSessionID = coordinator.id

    const observed = await waitForMission(
      client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      mainBusyAtIdle,
      recorder,
    )
    runID = observed.run.id
    counts = observed.counts

    assertMissionDeliveries(counts, observed.builderSessionIDs)
    assertMissionRun(observed.run)

    for (const [file, line] of [
      [MISSION_ALPHA_FILE, MISSION_ALPHA_LINE],
      [MISSION_BETA_FILE, MISSION_BETA_LINE],
    ] as const) {
      const content = await readFile(join(scratch, file), "utf8").catch(() => undefined)
      if (content === undefined) {
        throw new SmokeError("mission-files", `${file} does not exist`)
      }
      if (content !== `${line}\n` && content !== line) {
        throw new SmokeError("mission-files", `${file} does not contain exactly its expected line`)
      }
    }

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [
        session.id,
        coordinator.id,
        ...observed.builderSessionIDs,
        MISSION_DELEGATE_MARKER,
        MISSION_ALPHA_LINE,
        MISSION_BETA_LINE,
        MISSION_ALPHA_CHECK,
        MISSION_BETA_CHECK,
      ]),
    )
    assertSetupEvents(exported.events)
    if (exported.dropped !== 0) {
      throw new SmokeError("mission-diagnostics", `diagnostics dropped ${exported.dropped} events`)
    }
    const diagnosticCounts = assertMissionDiagnostics(exported.events, observed.run.id)
    budget.assert()

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "mission",
          verdict: "verified",
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          builderSessionIDs: observed.builderSessionIDs,
          runID,
          files: [MISSION_ALPHA_FILE, MISSION_BETA_FILE],
          deliveries: counts,
          mainBusyAtIdle,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...diagnosticCounts,
          },
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("mission: verified (2 builder orders, 2 files)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`run: ${runID}`)
    console.log(
      `coordinator worker completions: ${counts.coordinatorWorkerCompletions}/2`,
    )
    console.log(
      `main unsolicited deliveries: ${counts.mainUnsolicited} ` +
        `(final=${counts.mainFinal} ${counts.mainFinalOutcome ?? "unrecognized"}, ` +
        `worker=${counts.mainWorkerCompletions}, ` +
        `coordinator-idle=${counts.mainCoordinatorIdle}, ` +
        `stalled=${counts.mainStalled}, failed=${counts.mainFailed})`,
    )
    console.log(`main busy while coordinator worked: no (busy at ${mainBusyAtIdle})`)
    console.log(`files: ${MISSION_ALPHA_FILE}, ${MISSION_BETA_FILE} exact lines present`)
    console.log(
      `diagnostics: enabled, ${exported.events.length} events, ` +
        `dispatch.ok=${diagnosticCounts.dispatch} (2 orders, 2 children), ` +
        `verify.ok=${diagnosticCounts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`host events observed: ${recorder.events.length}`)
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    const evidence = {
      scenario: "mission",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      runID,
      providerInvocations: budget.used,
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

/**
 * Save the exact observations that produced a decision verdict. On failure the
 * same file sits beside the scrubbed retained database, so `--replay` can check
 * the classification without another provider call.
 */
async function writeDecisionObservation(
  scratch: string,
  dump: DecisionReplayDump,
): Promise<void> {
  await writeFile(
    join(scratch, "decision-observation.json"),
    `${JSON.stringify(dump, null, 2)}\n`,
  ).catch(() => undefined)
}

/**
 * Save the exact lifecycle observations that produced a stalled-resume,
 * failed, or restart verdict, so `--replay` can re-check them offline.
 */
async function writeMissionObservation(
  scratch: string,
  dump: DecisionReplayDump,
): Promise<void> {
  await writeFile(
    join(scratch, "mission-observation.json"),
    `${JSON.stringify(dump, null, 2)}\n`,
  ).catch(() => undefined)
}

async function runDecision(
  client: HttpClient,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  const budget = new ProviderBudget(DECISION_PROVIDER_BUDGET)
  const prompt = decisionPrompt()
  let coordinatorSessionID: string | undefined
  let runIDs: string[] = []
  let counts: DecisionDeliveryCounts | undefined
  let decision: DecisionIdentity | undefined
  let mainBusyAtIdle = 0
  let builderSessionIDs: string[] = []
  const recorder = await startEventRecorder(client)

  try {
    budget.spend("decision root prompt")
    await sendPrompt(client, session.id, prompt, "decision-root")

    const mainIdle = await waitForMainIdle(client, session.id)
    mainBusyAtIdle = mainIdle.time.busy ?? 0

    const coordinator = await waitForCoordinator(
      client,
      scratch,
      session.id,
      DECISION_COORDINATOR_TIMEOUT_MS,
      "decision-coordinator",
    )
    coordinatorSessionID = coordinator.id

    const open = await waitForDecisionOpen(
      client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      recorder,
      (runs, builders) => {
        runIDs = runs.map((run) => run.id)
        builderSessionIDs = [...builders]
      },
    )
    decision = open.decision
    counts = open.counts
    assertDecisionOpen(counts)

    // The decision delivery legitimately wakes main. Wait for that turn's busy
    // watermark to finish before prompt 2, so the pre-decision idle cannot pass.
    await waitForMainDecisionTurn(client, session.id, mainBusyAtIdle, decision.decisionID)

    // M2: re-read immediately before spending prompt 2. The decision must still
    // be open: no early answer and no early nudge, even if something raced.
    const rechecked = await observeDecision(
      client,
      scratch,
      session.id,
      coordinator.id,
      [prompt],
      recorder,
    )
    counts = rechecked.counts
    builderSessionIDs = [...rechecked.builderSessionIDs]
    runIDs = rechecked.runs.map((run) => run.id)
    assertDecisionOpen(counts)
    assertDecisionOpenScope(rechecked.runs, rechecked.builderSessionIDs, { requireOne: true })

    const answerPrompt = decisionAnswerPrompt(decision.missionID, decision.decisionID)
    budget.spend("decision answer prompt")
    await sendPrompt(client, session.id, answerPrompt, "decision-answer")

    const observed = await waitForDecisionComplete(
      client,
      scratch,
      session.id,
      coordinator.id,
      [prompt, answerPrompt],
      recorder,
      (runs, builders) => {
        runIDs = runs.map((run) => run.id)
        builderSessionIDs = [...builders]
      },
    )
    runIDs = observed.runs.map((run) => run.id)
    counts = observed.counts
    builderSessionIDs = observed.builderSessionIDs

    assertDecisionComplete(
      counts,
      decision.decisionID,
      DECISION_ANSWER,
      builderSessionIDs,
    )
    assertDecisionRuns(observed.runs)

    const answerPromptForDump = decisionAnswerPrompt(decision.missionID, decision.decisionID)
    await writeDecisionObservation(scratch, {
      scenario: "decision",
      stage: "complete",
      mainSessionID: session.id,
      coordinatorSessionID: coordinator.id,
      builderSessionIDs,
      rootPrompts: [prompt, answerPromptForDump],
      missionID: decision.missionID,
      decisionID: decision.decisionID,
      answer: DECISION_ANSWER,
      runIDs,
      runs: observed.runs,
      deliveries: observed.deliveries,
    })

    for (const [file, line] of [
      [DECISION_A_FILE, DECISION_A_LINE],
      [DECISION_B_FILE, DECISION_B_LINE],
    ] as const) {
      const content = await readFile(join(scratch, file), "utf8").catch(() => undefined)
      if (content === undefined) {
        throw new SmokeError("decision-files", `${file} does not exist`)
      }
      if (content !== `${line}\n` && content !== line) {
        throw new SmokeError("decision-files", `${file} does not contain exactly its expected line`)
      }
    }

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [
        session.id,
        coordinator.id,
        ...builderSessionIDs,
        decision.missionID,
        decision.decisionID,
        DECISION_DELEGATE_MARKER,
        DECISION_A_LINE,
        DECISION_B_LINE,
        DECISION_A_CHECK,
      ]),
    )
    assertSetupEvents(exported.events)
    if (exported.dropped !== 0) {
      throw new SmokeError("decision-diagnostics", `diagnostics dropped ${exported.dropped} events`)
    }
    if (exported.truncated) {
      throw new SmokeError("decision-diagnostics", "diagnostics export was truncated")
    }
    const diagnosticCounts = assertDecisionDiagnostics(exported.events, runIDs)
    budget.assert()

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "decision",
          verdict: "verified",
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID: decision.missionID,
          decisionID: decision.decisionID,
          answer: DECISION_ANSWER,
          builderSessionIDs,
          runIDs,
          files: [DECISION_A_FILE, DECISION_B_FILE],
          deliveries: counts,
          mainBusyAtIdle,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...diagnosticCounts,
          },
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("decision: verified (2 runs, 2 builder orders, 2 files)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${decision.missionID} decision: ${decision.decisionID}`)
    console.log(`runs: ${runIDs.join(", ")}`)
    console.log(
      `coordinator worker completions: ${counts.coordinatorWorkerCompletions}/2, ` +
        `answers=${counts.coordinatorAnswers}, nudges=${counts.coordinatorNudges}`,
    )
    console.log(
      `main unsolicited deliveries: ${counts.mainUnsolicited} ` +
        `(decision=${counts.mainDecisions}, ` +
        `final=${counts.mainFinal} ${counts.mainFinalOutcome ?? "unrecognized"}, ` +
        `worker=${counts.mainWorkerCompletions}, ` +
        `coordinator-idle=${counts.mainCoordinatorIdle}, ` +
        `stalled=${counts.mainStalled}, failed=${counts.mainFailed}, ` +
        `other=${counts.mainOther})`,
    )
    console.log(
      `files: ${DECISION_A_FILE}, ${DECISION_B_FILE} exact lines present ` +
        `(${DECISION_A_LINE}; ${DECISION_B_LINE})`,
    )
    console.log(
      `diagnostics: enabled, ${exported.events.length} events, ` +
        `dispatch.ok=${diagnosticCounts.dispatch} (1 order each), ` +
        `verify.ok=${diagnosticCounts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`host events observed: ${recorder.events.length}`)
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    if (coordinatorSessionID !== undefined) {
      try {
        const rootPrompts =
          decision === undefined
            ? [prompt]
            : [prompt, decisionAnswerPrompt(decision.missionID, decision.decisionID)]
        const seen = await observeDecision(
          client,
          scratch,
          session.id,
          coordinatorSessionID,
          rootPrompts,
          recorder,
        )
        await writeDecisionObservation(scratch, {
          scenario: "decision",
          stage: "failure",
          mainSessionID: session.id,
          coordinatorSessionID,
          builderSessionIDs: seen.builderSessionIDs,
          rootPrompts,
          ...(decision !== undefined
            ? {
                missionID: decision.missionID,
                decisionID: decision.decisionID,
                answer: DECISION_ANSWER,
              }
            : {}),
          runIDs: seen.runs.map((run) => run.id),
          runs: seen.runs,
          deliveries: seen.deliveries,
        })
      } catch {
        // Best effort: the server may already be gone. The retained scrubbed
        // database and failure.json still exist.
      }
    }
    const evidence = {
      scenario: "decision",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      missionID: decision?.missionID,
      decisionID: decision?.decisionID,
      answer: DECISION_ANSWER,
      runIDs,
      builderSessionIDs,
      providerInvocations: budget.used,
      deliveries: counts,
      mainBusyAtIdle,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

async function runStalledResume(
  client: HttpClient,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  const budget = new ProviderBudget(scenarioPromptBudget("stalled-resume"))
  const prompt = stalledResumePrompt()
  let coordinatorSessionID: string | undefined
  let missionID: string | undefined
  let runID: string | undefined
  let counts: MissionControlCounts | undefined
  let builderSessionIDs: string[] = []
  let rootPrompts: string[] = [prompt]
  const recorder = await startEventRecorder(client)

  try {
    budget.spend("stalled-resume root prompt")
    await sendPrompt(client, session.id, prompt, "stalled-root")

    const mainIdle = await waitForMainIdle(client, session.id, 120_000, "stalled-main")
    const mainBusyAtIdle = mainIdle.time.busy ?? 0
    const coordinator = await waitForCoordinator(
      client,
      scratch,
      session.id,
      MISSION_COORDINATOR_TIMEOUT_MS,
      "stalled-coordinator",
    )
    coordinatorSessionID = coordinator.id

    const stalled = await waitForStalledWindow(
      client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      recorder,
    )
    missionID = stalled.missionID
    counts = stalled.counts
    assertStalledWindow(counts)
    if (!counts.mainUnsolicited) {
      throw new SmokeError("stalled-notice", "the stalled notice was not the one delivery")
    }

    // Let main finish its notice turn before the human resume prompt.
    await waitForMainNewTurn(client, session.id, mainBusyAtIdle, DECISION_MAIN_TURN_TIMEOUT_MS, "stalled-main-turn")

    const resumePrompt = stalledResumeAnswerPrompt(missionID)
    rootPrompts = [prompt, resumePrompt]
    budget.spend("stalled-resume resume prompt")
    await sendPrompt(client, session.id, resumePrompt, "stalled-resume")

    const resumed = await waitForResumedComplete(
      client,
      scratch,
      session.id,
      coordinator.id,
      missionID,
      rootPrompts,
      recorder,
    )
    counts = resumed.counts
    builderSessionIDs = resumed.builderSessionIDs
    runID = resumed.runs[0]!.id

    const run = assertSingleRunMission(
      resumed.runs,
      resumed.builderSessionIDs,
      resumed.counts.coordinatorWorkerCompletions,
    )
    const order = run.orders[0]!
    if (order.agent !== MISSION_AGENT) {
      throw new SmokeError("stalled-workers", `order used agent ${order.agent}, not ${MISSION_AGENT}`)
    }
    if (order.files.length !== 1 || order.files[0] !== STALLED_FILE) {
      throw new SmokeError("stalled-workers", `the order did not declare only ${STALLED_FILE}`)
    }
    if (!Array.isArray(order.changedFiles) || !order.changedFiles.includes(STALLED_FILE)) {
      throw new SmokeError("stalled-workers", `${STALLED_FILE} was not attributed to the order`)
    }
    const content = await readFile(join(scratch, STALLED_FILE), "utf8").catch(() => undefined)
    if (content === undefined) {
      throw new SmokeError("stalled-files", `${STALLED_FILE} does not exist after the resume`)
    }
    if (content !== `${STALLED_LINE}\n` && content !== STALLED_LINE) {
      throw new SmokeError("stalled-files", `${STALLED_FILE} does not contain exactly its line`)
    }

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [
        session.id,
        coordinator.id,
        ...builderSessionIDs,
        missionID,
        STALLED_DELEGATE_MARKER,
        RESUME_NOTE_WORD,
        STALLED_LINE,
        STALLED_CHECK,
      ]),
    )
    assertSetupEvents(exported.events)
    if (exported.dropped !== 0) {
      throw new SmokeError(
        "stalled-diagnostics",
        `diagnostics dropped ${exported.dropped} events`,
      )
    }
    const diagnosticCounts = assertMissionDiagnostics(exported.events, runID, {
      dispatches: 1,
      orders: 1,
      spawned: 1,
      phase: "stalled-diagnostics",
    })
    budget.assert()

    await writeMissionObservation(scratch, {
      scenario: "stalled-resume",
      stage: "complete",
      mainSessionID: session.id,
      coordinatorSessionID: coordinator.id,
      builderSessionIDs,
      rootPrompts,
      missionID,
      runIDs: [runID],
      runs: resumed.runs,
      deliveries: resumed.deliveries,
    })

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "stalled-resume",
          verdict: "verified",
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID,
          runID,
          builderSessionIDs,
          deliveries: counts,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...diagnosticCounts,
          },
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("stalled-resume: verified (one nudge, one stall notice, one resume, one final)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${missionID} run: ${runID}`)
    console.log(`file: ${STALLED_FILE} exact line present after resume`)
    console.log(printControlCounts(counts))
    console.log(
      `diagnostics: enabled, ${exported.events.length} events, ` +
        `dispatch.ok=${diagnosticCounts.dispatch} (1 order, 1 child), ` +
        `verify.ok=${diagnosticCounts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`host events observed: ${recorder.events.length}`)
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    console.error(`deliveries: ${counts === undefined ? "unavailable" : formatControlCounts(counts)}`)
    const evidence = {
      scenario: "stalled-resume",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      missionID,
      runID,
      builderSessionIDs,
      providerInvocations: budget.used,
      rootPrompts: rootPrompts.map((text) => (text.length > 0 ? "<root prompt>" : text)),
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

async function runFailed(
  client: HttpClient,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  const budget = new ProviderBudget(scenarioPromptBudget("failed"))
  const prompt = failedPrompt()
  let coordinatorSessionID: string | undefined
  let missionID: string | undefined
  let counts: MissionControlCounts | undefined
  let buildSessionIDs: string[] = []
  let interruptResult: string | undefined
  let dispatchRejected: boolean | undefined
  const recorder = await startEventRecorder(client)

  try {
    budget.spend("failed root prompt")
    await sendPrompt(client, session.id, prompt, "failed-root")

    await waitForMainIdle(client, session.id, 120_000, "failed-main")
    const coordinator = await waitForCoordinator(
      client,
      scratch,
      session.id,
      MISSION_COORDINATOR_TIMEOUT_MS,
      "failed-coordinator",
    )
    coordinatorSessionID = coordinator.id

    // Interrupt only once the coordinator is actually executing, so the host
    // emits a real non-shutdown interruption for the plugin to classify.
    const deadline = Date.now() + MISSION_COORDINATOR_TIMEOUT_MS
    let interrupted = false
    while (Date.now() < deadline) {
      const info = await fetchSessionInfo(client, coordinator.id)
      if (!isSessionIdle(info)) {
        const result = expectOk(
          await httpRequest(client, "POST", `/api/session/${coordinator.id}/interrupt`, undefined, 20_000),
          "failed-interrupt",
          "session interrupt",
        )
        const data = isRecord(result.body) && isRecord(result.body.data) ? result.body.data : undefined
        interruptResult = isRecord(data) ? `interrupted=${String(data.interrupted)}` : "interrupted"
        interrupted = true
        break
      }
      await sleep(100)
    }
    if (!interrupted) {
      throw new SmokeError("failed-interrupt", "the coordinator never started an execution to interrupt")
    }

    const failed = await waitForFailedWindow(
      client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      recorder,
    )
    missionID = failed.missionID
    counts = failed.counts
    buildSessionIDs = failed.builderSessionIDs

    // The dispatch rejection cannot be exercised without prompting the failed
    // coordinator again, which would spend an unapproved provider call. Record
    // explicitly that it was skipped rather than implied.
    dispatchRejected = false

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [session.id, coordinator.id, missionID, STALLED_DELEGATE_MARKER]),
    )
    assertSetupEvents(exported.events)
    budget.assert()

    await writeMissionObservation(scratch, {
      scenario: "failed",
      stage: "complete",
      mainSessionID: session.id,
      coordinatorSessionID: coordinator.id,
      builderSessionIDs: buildSessionIDs,
      rootPrompts: [prompt],
      missionID,
      deliveries: failed.deliveries,
    })

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "failed",
          verdict: "failed",
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID,
          deliveries: counts,
          interrupt: interruptResult,
          dispatchRejectedExercised: dispatchRejected,
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("failed: failed (one interrupt, one failed notice, no decision or final)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${missionID}`)
    console.log(`interrupt: ${interruptResult ?? "none"}`)
    console.log(`dispatch-rejected assertion: skipped (would spend another provider prompt)`)
    console.log(printControlCounts(counts))
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    console.error(`deliveries: ${counts === undefined ? "unavailable" : formatControlCounts(counts)}`)
    const evidence = {
      scenario: "failed",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      missionID,
      buildSessionIDs,
      providerInvocations: budget.used,
      interrupt: interruptResult,
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

async function runRestart(
  initial: { client: HttpClient; handle: ServerHandle },
  scratch: string,
  restart: RestartServer,
): Promise<void> {
  let active = initial
  const doctor = await waitForDoctor(active.client, scratch)
  const session = await createRootSession(active.client, scratch)
  const budget = new ProviderBudget(scenarioPromptBudget("restart"))
  const prompt = restartPrompt()
  let coordinatorSessionID: string | undefined
  let missionID: string | undefined
  let decision: DecisionIdentity | undefined
  let counts: MissionControlCounts | undefined
  let builderSessionIDs: string[] = []
  let runIDs: string[] = []
  let rootPrompts: string[] = [prompt]
  let beforeRestart: DeliveryObservation[] = []
  let recorder = await startEventRecorder(active.client)

  try {
    budget.spend("restart root prompt")
    await sendPrompt(active.client, session.id, prompt, "restart-root")

    const mainIdle = await waitForMainIdle(active.client, session.id, 120_000, "restart-main")
    const mainBusyAtIdle = mainIdle.time.busy ?? 0
    const coordinator = await waitForCoordinator(
      active.client,
      scratch,
      session.id,
      DECISION_COORDINATOR_TIMEOUT_MS,
      "restart-coordinator",
    )
    coordinatorSessionID = coordinator.id

    const open = await waitForDecisionOpen(
      active.client,
      scratch,
      session.id,
      coordinator.id,
      prompt,
      recorder,
      (runs, builders) => {
        runIDs = runs.map((run) => run.id)
        builderSessionIDs = [...builders]
      },
    )
    decision = open.decision
    counts = {
      ...open.counts,
      coordinatorResumes: 0,
      coordinatorResumeMissionIDs: [],
    }
    assertDecisionOpen(open.counts)
    await waitForMainDecisionTurn(active.client, session.id, mainBusyAtIdle, decision.decisionID)

    const before = await observeControl(
      active.client,
      scratch,
      session.id,
      coordinator.id,
      [prompt],
      recorder,
      "restart-delivery",
    )
    beforeRestart = before.deliveries
    counts = before.counts
    builderSessionIDs = [...before.builderSessionIDs]
    runIDs = before.runs.map((run) => run.id)
    const preRestartRunIDs = [...runIDs]
    if (counts.coordinatorNudges > 0) {
      throw new SmokeError(
        "restart-nudge",
        `the coordinator received ${counts.coordinatorNudges} nudges while the decision waited`,
      )
    }

    // Restart the isolated smoke server on the same scratch data.
    recorder.stop()
    active = await restart()
    recorder = await startEventRecorder(active.client)
    await primeVcs(active.client, scratch)

    const restoredDoctor = await waitForDoctor(active.client, scratch)
    if (!restoredDoctor.ok) {
      throw new SmokeError("restart-doctor", "doctor was not healthy after the restart")
    }

    const after = await observeControl(
      active.client,
      scratch,
      session.id,
      coordinator.id,
      [prompt],
      recorder,
      "restart-delivery",
    )
    counts = after.counts
    builderSessionIDs = [...after.builderSessionIDs]
    const afterRunIDs = after.runs.map((run) => run.id)
    if (afterRunIDs.length !== runIDs.length || afterRunIDs.some((id) => !runIDs.includes(id))) {
      throw new SmokeError("restart-state", "the mission runs did not survive the restart with the same ids")
    }
    const mission = missionOf(after.missions, decision.missionID)
    if (mission === undefined) {
      throw new SmokeError("restart-state", "the mission did not survive the restart")
    }
    if (mission.state !== "needs-decision") {
      throw new SmokeError(
        "restart-state",
        `the restored mission was ${mission.state}, expected needs-decision`,
      )
    }
    assertNoReplayedDeliveries(beforeRestart, after.deliveries, {
      sessionIDs: [session.id, coordinator.id],
      rootPrompts: [prompt],
      inboundOnly: true,
    })
    if (counts.mainDecisions !== 1) {
      throw new SmokeError(
        "restart-decision",
        `the decision was delivered ${counts.mainDecisions} times across the restart`,
      )
    }
    if (counts.coordinatorNudges > 0 || counts.mainStalled > 0 || counts.mainFailed > 0) {
      throw new SmokeError(
        "restart-notice",
        "a coordinator waiting on a decision was nudged, stalled, or failed after restart",
      )
    }
    if (counts.coordinatorAnswers > 0) {
      throw new SmokeError("restart-answer", "an answer was delivered before prompt 2")
    }

    const answerPrompt = decisionAnswerPrompt(decision.missionID, decision.decisionID)
    rootPrompts = [prompt, answerPrompt]
    budget.spend("restart answer prompt")
    await sendPrompt(active.client, session.id, answerPrompt, "restart-answer")

    const complete = await waitForDecisionComplete(
      active.client,
      scratch,
      session.id,
      coordinator.id,
      rootPrompts,
      recorder,
      (runs, builders) => {
        runIDs = runs.map((run) => run.id)
        builderSessionIDs = [...builders]
      },
    )
    builderSessionIDs = [...complete.builderSessionIDs]
    runIDs = complete.runs.map((run) => run.id)

    const settled = await observeControl(
      active.client,
      scratch,
      session.id,
      coordinator.id,
      rootPrompts,
      recorder,
      "restart-delivery",
    )
    counts = settled.counts
    builderSessionIDs = [...settled.builderSessionIDs]

    assertRestartDecisionComplete(counts, {
      missionID: decision.missionID,
      decisionID: decision.decisionID,
      answer: DECISION_ANSWER,
      builderSessionIDs,
    })
    assertRestartRunsSurvived(
      {
        runIDs: preRestartRunIDs,
        missionID: decision.missionID,
        decisionID: decision.decisionID,
        expectedRunCount: 2,
      },
      {
        runIDs,
        ...(counts.decision !== undefined
          ? { missionID: counts.decision.missionID, decisionID: counts.decision.decisionID }
          : {}),
      },
    )
    assertDecisionRuns(complete.runs)

    const finalTimelines = await readMissionTimelines(active.client, scratch, session.id)
    const finished = missionOf(finalTimelines, decision.missionID)
    if (finished?.state !== "done" || finished.finalOutcome !== "verified") {
      throw new SmokeError(
        "restart-final",
        `the mission ended as ${finished?.state ?? "missing"}/${finished?.finalOutcome ?? "none"}`,
      )
    }

    for (const [file, line] of [
      [DECISION_A_FILE, DECISION_A_LINE],
      [DECISION_B_FILE, DECISION_B_LINE],
    ] as const) {
      const content = await readFile(join(scratch, file), "utf8").catch(() => undefined)
      if (content !== `${line}\n` && content !== line) {
        throw new SmokeError("restart-files", `${file} does not contain exactly its expected line`)
      }
    }

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(active.client, scratch),
      forbiddenValues(scratch, active.handle, [
        session.id,
        coordinator.id,
        ...builderSessionIDs,
        decision.missionID,
        decision.decisionID,
        STALLED_DELEGATE_MARKER,
        DECISION_A_LINE,
        DECISION_B_LINE,
      ]),
    )
    assertSetupEvents(exported.events)
    budget.assert()

    await writeMissionObservation(scratch, {
      scenario: "restart",
      stage: "complete",
      mainSessionID: session.id,
      coordinatorSessionID: coordinator.id,
      builderSessionIDs,
      rootPrompts,
      missionID: decision.missionID,
      decisionID: decision.decisionID,
      answer: DECISION_ANSWER,
      runIDs,
      runs: complete.runs,
      deliveries: settled.deliveries,
    })

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "restart",
          verdict: "verified",
          restarted: true,
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID: decision.missionID,
          decisionID: decision.decisionID,
          answer: DECISION_ANSWER,
          builderSessionIDs,
          runIDs,
          deliveries: counts,
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("restart: verified (decision survived, one answer, one final)")
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${decision.missionID} decision: ${decision.decisionID}`)
    console.log(`runs survived: ${runIDs.join(", ")}`)
    console.log(printControlCounts(counts))
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    console.error(`deliveries: ${counts === undefined ? "unavailable" : formatControlCounts(counts)}`)
    const evidence = {
      scenario: "restart",
      phase,
      message,
      mainSessionID: session.id,
      coordinatorSessionID,
      missionID: decision?.missionID,
      decisionID: decision?.decisionID,
      runIDs,
      builderSessionIDs,
      providerInvocations: budget.used,
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(active.client, scratch, coordinatorSessionID ?? session.id),
      diagnostics: await safeDiagnosticsSummary(active.client, scratch),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

type RestartServer = () => Promise<{ client: HttpClient; handle: ServerHandle }>

/**
 * Linked-worktree mission smoke:
 * 1. create the checkout through OpenCode's worktree inventory (not raw git);
 * 2. prove doctor is healthy at that location;
 * 3. spend one harness prompt: main delegates, the coordinator dispatches one
 *    writing builder, verifies it, and escalates one final;
 * 4. edit the file externally and prove state is stale with no verdict;
 * 5. restart the server and prove doctor, storage, the stale view and the
 *    delivered set survive with no replayed delivery.
 */
async function runWorktree(
  initial: { client: HttpClient; handle: ServerHandle },
  scratch: string,
  restart: RestartServer,
): Promise<void> {
  let active = initial
  let linked: string | undefined
  let sessionID: string | undefined
  let coordinatorSessionID: string | undefined
  let runID: string | undefined
  let orderID: string | undefined
  let childSessionID: string | undefined
  let missionID: string | undefined
  let counts: MissionControlCounts | undefined
  let beforeRestart: DeliveryObservation[] = []
  const budget = new ProviderBudget(scenarioPromptBudget("worktree"))
  const prompt = worktreeDelegatePrompt()
  let recorder = await startEventRecorder(active.client)

  try {
    const canonicalLocation = await fetchLocation(active.client, scratch)
    const parent = linkedWorktreeParent(scratch)
    await mkdir(parent, { recursive: true })
    const created = expectOk(
      await sendShape(
        active.client,
        worktreeCreateRequest(canonicalLocation.project.id, parent),
      ),
      "worktree",
      "worktree create",
    )
    linked = parseWorktreeDirectory(created.body)
    if (isWithin(scratch, linked)) {
      throw new SmokeError("worktree", "the linked checkout was created inside the canonical root")
    }

    const inventory = await waitForWorktreeInventory(
      active.client,
      canonicalLocation.project.id,
      linked,
    )
    const location = await fetchLocation(active.client, linked)
    assertLinkedWorktree(location, scratch, linked)
    await primeVcs(active.client, linked)

    const doctor = await waitForDoctor(active.client, linked)
    const worktreeCheck = doctor.checks.find((check) => check.name === "worktree")
    if (worktreeCheck?.ok !== true) {
      throw new SmokeError("doctor", "doctor did not confirm linked-worktree support")
    }

    const session = await createRootSession(active.client, linked)
    sessionID = session.id
    await primeVcs(active.client, linked)

    budget.spend("worktree root prompt")
    await sendPrompt(active.client, session.id, prompt, "worktree-root")
    const mainIdle = await waitForMainIdle(active.client, session.id, 120_000, "worktree-main")
    const coordinator = await waitForCoordinator(
      active.client,
      linked,
      session.id,
      MISSION_COORDINATOR_TIMEOUT_MS,
      "worktree-coordinator",
    )
    coordinatorSessionID = coordinator.id

    const observed = await waitForSingleRunMission(
      active.client,
      linked,
      session.id,
      coordinator.id,
      prompt,
      recorder,
      WORKTREE_MISSION_EXPECTATION,
      "worktree",
    )
    missionID = observed.missionID
    counts = observed.counts
    const run = assertSingleRunMission(
      observed.runs,
      observed.builderSessionIDs,
      observed.counts.coordinatorWorkerCompletions,
    )
    runID = run.id
    orderID = run.orders[0]!.id
    childSessionID = run.orders[0]!.childSessionID
    assertWorktreeVerified(run)

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(active.client, linked),
      forbiddenValues(scratch, active.handle, [
        linked,
        session.id,
        coordinator.id,
        childSessionID ?? "",
        missionID,
        WORKTREE_MARKER,
        WORKTREE_CONTENT,
        WORKTREE_CHECK,
        STALLED_DELEGATE_MARKER,
      ]),
    )
    assertSetupEvents(exported.events)
    const diagnosticCounts = assertMissionDiagnostics(exported.events, runID, {
      dispatches: 1,
      orders: 1,
      spawned: 1,
      phase: "worktree-diagnostics",
    })

    await writeFile(
      join(scratch, "diagnostics-before-restart.json"),
      `${JSON.stringify(exported, null, 2)}\n`,
    )

    await writeFile(join(linked, WORKTREE_FILE), `${WORKTREE_CONTENT} edited\n`)
    const stale = await waitForStale(active.client, linked, coordinator.id)
    assertStaleWorktreeView(stale, { revision: run.revision, file: WORKTREE_FILE })

    const before = await observeControl(
      active.client,
      linked,
      session.id,
      coordinator.id,
      [prompt],
      recorder,
      "worktree-delivery",
    )
    beforeRestart = before.deliveries

    recorder.stop()
    active = await restart()
    recorder = await startEventRecorder(active.client)
    await primeVcs(active.client, linked)

    const restartedDoctor = await waitForDoctor(active.client, linked)
    const restartedWorktree = restartedDoctor.checks.find((check) => check.name === "worktree")
    if (restartedWorktree?.ok !== true) {
      throw new SmokeError("restart", "doctor did not confirm linked-worktree support after restart")
    }

    const persisted = await readMissionRun(active.client, linked, coordinator.id)
    if (persisted === undefined) {
      throw new SmokeError("restart", "the run did not survive the server restart")
    }
    if (persisted.id !== runID || persisted.orders[0]?.id !== orderID) {
      throw new SmokeError("restart", "a different run or order survived the restart")
    }
    assertStaleWorktreeView(persisted, { revision: run.revision, file: WORKTREE_FILE })

    const after = await observeControl(
      active.client,
      linked,
      session.id,
      coordinator.id,
      [prompt],
      recorder,
      "worktree-delivery",
    )
    assertNoReplayedDeliveries(beforeRestart, after.deliveries, {
      sessionIDs: [session.id, coordinator.id],
      rootPrompts: [prompt],
      inboundOnly: true,
    })
    const mission = missionOf(after.missions, missionID)
    if (mission?.state !== "done" || mission.finalOutcome !== "verified") {
      throw new SmokeError(
        "restart",
        `the mission ended as ${mission?.state ?? "missing"}/${mission?.finalOutcome ?? "none"}`,
      )
    }
    counts = after.counts

    const afterRestart = assertDiagnosticsEnvelope(
      await exportDiagnostics(active.client, linked),
      forbiddenValues(scratch, active.handle, [
        linked,
        session.id,
        coordinator.id,
        childSessionID ?? "",
        missionID,
        WORKTREE_MARKER,
        WORKTREE_CONTENT,
        WORKTREE_CHECK,
        STALLED_DELEGATE_MARKER,
      ]),
    )
    assertSetupEvents(afterRestart.events)
    assertNoReplayedRunEvents(afterRestart.events, runID)
    budget.assert()

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "worktree",
          verdict: "verified",
          stale: true,
          restarted: true,
          revision: run.revision,
          mainSessionID: session.id,
          coordinatorSessionID: coordinator.id,
          missionID,
          runID,
          orderID,
          childSessionID,
          worktree: linked,
          inventory: inventory.length,
          deliveries: counts,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...diagnosticCounts,
          },
          afterRestart: {
            runs: 1,
            orders: 1,
            events: afterRestart.events.length,
            replayedRunEvents: 0,
            replayedDeliveries: 0,
          },
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log(
      `worktree: healthy (${restartedDoctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks, worktree ok)`,
    )
    console.log(`main: ${session.id}`)
    console.log(`coordinator: ${coordinator.id}`)
    console.log(`mission: ${missionID} run: ${runID}`)
    console.log(`verdict: verified (${WORKTREE_FILE} attributed, 0 unattributed)`)
    console.log(`stale: true (revision ${run.revision} unchanged)`)
    console.log(`restart: healthy, view persisted, replayed deliveries 0, replayed run events 0`)
    console.log(printControlCounts(counts))
    console.log(
      `diagnostics: ${exported.events.length} events, ` +
        `dispatch.ok=${diagnosticCounts.dispatch}, ` +
        `verify.ok=${diagnosticCounts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`scratch: ${scratch}`)
    console.log(`linked: ${linked}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    const directory = linked ?? scratch
    const diagnostics = await safeDiagnosticsSummary(active.client, directory)
    if (runID === undefined && isRecord(diagnostics) && Array.isArray(diagnostics.runIDs)) {
      const recovered = diagnostics.runIDs.find((value): value is string => typeof value === "string")
      if (recovered !== undefined) runID = recovered
    }
    console.error(`deliveries: ${counts === undefined ? "unavailable" : formatControlCounts(counts)}`)
    const evidence = {
      scenario: "worktree",
      phase,
      message,
      mainSessionID: sessionID,
      coordinatorSessionID,
      missionID,
      runID,
      orderID,
      childSessionID,
      providerInvocations: budget.used,
      worktree: linked,
      deliveries: counts,
      state:
        sessionID === undefined
          ? undefined
          : await safeStateSummary(active.client, directory, coordinatorSessionID ?? sessionID),
      diagnostics,
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

/** Run one git command in the scratch repository and return stdout. */
export const WORKTREE_MISSION_GIT_TIMEOUT_MS = 15_000

/**
 * Environment for read-only smoke git calls. Inherited `GIT_DIR`,
 * `GIT_WORK_TREE`, `GIT_INDEX_FILE`, object/common-directory overrides and the
 * rest of the `GIT_*` family are dropped so the command can only inspect the
 * checkout it is run in.
 */
export function sanitizedGitEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.startsWith("GIT_")) continue
    clean[key] = value
  }
  return clean
}

function worktreeMissionGit(directory: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    timeout: WORKTREE_MISSION_GIT_TIMEOUT_MS,
    env: sanitizedGitEnv(),
  })
  if (result.error !== undefined || result.status !== 0) {
    throw new SmokeError("worktree-mission-git", `git ${args[0]} failed`)
  }
  return result.stdout
}

function readWorktreeMissionBase(
  project: string,
  files: readonly string[],
): WorktreeMissionBaseSnapshot {
  return {
    head: worktreeMissionGit(project, ["rev-parse", "HEAD"]).trim(),
    branch: worktreeMissionGit(project, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    status: worktreeMissionGit(project, ["--no-optional-locks", "status", "--porcelain"]),
    index: worktreeMissionGit(project, ["--no-optional-locks", "ls-files", "-s"]),
    files: files.filter((file) => existsSync(join(project, file))),
  }
}

async function readWorktreeBranchSnapshot(
  project: string,
  worktree: MissionWorktree,
  expectedFiles: readonly string[],
): Promise<WorktreeBranchSnapshot> {
  const paths = worktreeMissionGit(project, ["ls-tree", "-r", "--name-only", worktree.branch])
    .split(/\r?\n/)
    .filter((path) => path.length > 0)
  const committed: Record<string, string> = {}
  for (const file of expectedFiles) {
    if (paths.includes(file)) {
      committed[file] = worktreeMissionGit(project, ["show", `${worktree.branch}:${file}`])
    }
  }
  const disk: Record<string, string> = {}
  for (const file of expectedFiles) {
    const content = await readFile(join(worktree.directory, file), "utf8").catch(() => undefined)
    if (content !== undefined) disk[file] = content
  }
  const commitsAhead = Number(
    worktreeMissionGit(project, [
      "rev-list",
      "--count",
      `${worktree.baseHead}..${worktree.branch}`,
    ]).trim(),
  )
  return { branch: worktree.branch, directory: worktree.directory, paths, committed, disk, commitsAhead }
}

interface WorktreeMissionDiscovery {
  mission: MissionTimelineObservation
  worktree: MissionWorktree
  coordinatorSessionID: string
  builderSessionIDs: string[]
  orders: RunOrderLike[]
}

interface WorktreeMissionObservation {
  missions: MissionTimelineObservation[]
  discovered: WorktreeMissionDiscovery[]
  coordinators: WorktreeMissionCoordinator[]
  counts: WorktreeMissionDeliveryCounts
  deliveries: DeliveryObservation[]
  gitWorktrees: GitWorktreeEntry[]
}

/**
 * Map each mission to the linked checkout that holds its coordinator. The
 * `missions` RPC is the mission read model (id/state/final/coordinator); git is
 * the authority for checkout and branch, and the host's per-directory session
 * list proves where the coordinator is located.
 */
async function discoverWorktreeMissions(
  client: HttpClient,
  project: string,
  missions: readonly MissionTimelineObservation[],
  gitWorktrees: readonly GitWorktreeEntry[],
  base: WorktreeMissionBaseSnapshot,
): Promise<WorktreeMissionDiscovery[]> {
  const linked = gitWorktrees.filter(
    (entry) => resolve(entry.directory) !== resolve(project),
  )
  if (linked.length > 2) {
    throw new SmokeError(
      "worktree-mission-layout",
      `the scratch repository has ${linked.length} linked worktrees, expected exactly 2`,
    )
  }
  const byCoordinator = new Map<string, MissionTimelineObservation>()
  for (const mission of missions) {
    if (mission.coordinatorSessionID !== undefined) {
      byCoordinator.set(mission.coordinatorSessionID, mission)
    }
  }
  const baseSessions = await fetchSessionList(client, project)
  const discovered: WorktreeMissionDiscovery[] = []
  const seenMissions = new Set<string>()
  for (const entry of linked) {
    if (entry.detached || entry.branch === undefined) {
      const sessions = await fetchSessionList(client, entry.directory)
      if (sessions.some((session) => session.agent === COORDINATOR_AGENT)) {
        throw new SmokeError(
          "worktree-mission-branch",
          `worktree ${entry.directory} is detached instead of on a mission branch`,
        )
      }
      continue
    }
    const sessions = await fetchSessionList(client, entry.directory)
    const coordinators = sessions.filter((session) => session.agent === COORDINATOR_AGENT)
    if (coordinators.length === 0) continue
    if (coordinators.length > 1) {
      throw new SmokeError(
        "worktree-mission-session",
        `worktree ${entry.directory} holds ${coordinators.length} coordinators, expected exactly 1`,
      )
    }
    const coordinator = coordinators[0]!
    const mission = byCoordinator.get(coordinator.id)
    if (mission === undefined) continue
    if (mission.isolation !== undefined && mission.isolation !== "worktree") {
      throw new SmokeError(
        "worktree-mission-layout",
        `mission ${mission.id} is ${mission.isolation}, not isolated in a worktree`,
      )
    }
    if (mission.worktree !== undefined) {
      if (mission.isolation !== "worktree") {
        throw new SmokeError(
          "worktree-mission-record",
          `mission ${mission.id} exposes a worktree but not isolation worktree`,
        )
      }
      if (
        resolve(mission.worktree.directory) !== resolve(entry.directory) ||
        mission.worktree.branch !== entry.branch
      ) {
        throw new SmokeError(
          "worktree-mission-layout",
          `mission ${mission.id} records a worktree that git does not report`,
        )
      }
      if (
        mission.worktree.baseBranch !== undefined &&
        mission.worktree.baseBranch !== base.branch
      ) {
        throw new SmokeError(
          "worktree-mission-base",
          `mission ${mission.id} records base branch ${mission.worktree.baseBranch}, not ${base.branch}`,
        )
      }
      if (
        mission.worktree.baseHead !== undefined &&
        mission.worktree.baseHead !== base.head
      ) {
        throw new SmokeError(
          "worktree-mission-base",
          `mission ${mission.id} records a different base commit`,
        )
      }
      if (
        mission.worktree.baseDirectory !== undefined &&
        resolve(mission.worktree.baseDirectory) !== resolve(project)
      ) {
        throw new SmokeError(
          "worktree-mission-base",
          `mission ${mission.id} records a different base directory`,
        )
      }
    }
    if (seenMissions.has(mission.id)) {
      throw new SmokeError(
        "worktree-mission-layout",
        `mission ${mission.id} has coordinators in two worktrees`,
      )
    }
    if (
      coordinator.directory !== undefined &&
      resolve(coordinator.directory) !== resolve(entry.directory)
    ) {
      throw new SmokeError(
        "worktree-mission-session",
        `coordinator ${coordinator.id} reports a different directory`,
      )
    }
    if (baseSessions.some((session) => session.id === coordinator.id)) {
      throw new SmokeError(
        "worktree-mission-session",
        `coordinator ${coordinator.id} is located in the base checkout`,
      )
    }
    const runs =
      (await readMissionRuns(
        client,
        entry.directory,
        coordinator.id,
        "worktree-mission-state",
      )) ?? []
    if (runs.length > 1) {
      throw new SmokeError(
        "worktree-mission-workers",
        `mission ${mission.id} has ${runs.length} runs, expected exactly 1`,
      )
    }
    const orders = runs.flatMap((run) => run.orders ?? [])
    if (orders.length > 1) {
      throw new SmokeError(
        "worktree-mission-workers",
        `mission ${mission.id} dispatched ${orders.length} orders, expected exactly 1`,
      )
    }
    if (orders[0] !== undefined && orders[0].agent !== WORKTREE_MISSION_AGENT) {
      throw new SmokeError(
        "worktree-mission-workers",
        `mission ${mission.id} dispatched ${orders[0].agent}, not ${WORKTREE_MISSION_AGENT}`,
      )
    }
    const builderSessionIDs = [
      ...new Set(
        orders
          .map((order) => order.childSessionID)
          .filter((id): id is string => typeof id === "string"),
      ),
    ]
    seenMissions.add(mission.id)
    discovered.push({
      mission,
      worktree: {
        directory: entry.directory,
        branch: entry.branch,
        baseBranch: base.branch,
        baseHead: base.head,
      },
      coordinatorSessionID: coordinator.id,
      builderSessionIDs,
      orders,
    })
  }
  return discovered
}

async function observeWorktreeMissions(
  client: HttpClient,
  project: string,
  mainSessionID: string,
  base: WorktreeMissionBaseSnapshot,
  rootPrompts: readonly string[],
  recorder: EventRecorder,
): Promise<WorktreeMissionObservation> {
  const timelines = await readMissionTimelines(
    client,
    project,
    mainSessionID,
    "worktree-mission-timeline",
  )
  // This is a fresh main session, so its missions are the scenario's two.
  // Exclude any explicitly shared mission; the read model may omit isolation.
  const missions = timelines.filter((entry) => entry.isolation !== "shared")
  const gitWorktrees = parseGitWorktreePorcelain(
    worktreeMissionGit(project, ["worktree", "list", "--porcelain"]),
  )
  const discovered = await discoverWorktreeMissions(
    client,
    project,
    missions,
    gitWorktrees,
    base,
  )
  const coordinators: WorktreeMissionCoordinator[] = discovered.map((entry) => ({
    missionID: entry.mission.id,
    coordinatorSessionID: entry.coordinatorSessionID,
    builderSessionIDs: entry.builderSessionIDs,
  }))

  const deliveries = [...deliveriesFromEvents(recorder.events)]
  for (const coordinator of coordinators) {
    deliveries.push(
      ...(await fetchSessionDeliveries(
        client,
        coordinator.coordinatorSessionID,
        "worktree-mission-delivery",
      )),
    )
  }
  deliveries.push(
    ...(await fetchSessionDeliveries(client, mainSessionID, "worktree-mission-delivery")),
  )
  const counts = countWorktreeMissionDeliveries({
    mainSessionID,
    coordinators,
    deliveries,
    rootPrompts,
  })
  return { missions, discovered, coordinators, counts, deliveries, gitWorktrees }
}

async function waitForWorktreeMissions(
  client: HttpClient,
  project: string,
  mainSessionID: string,
  base: WorktreeMissionBaseSnapshot,
  rootPrompt: string,
  recorder: EventRecorder,
): Promise<WorktreeMissionObservation> {
  const deadline = Date.now() + MISSION_COMPLETE_TIMEOUT_MS
  let last = "no missions"
  while (Date.now() < deadline) {
    const observed = await observeWorktreeMissions(
      client,
      project,
      mainSessionID,
      base,
      [rootPrompt],
      recorder,
    )
    const { missions, discovered, coordinators, counts, gitWorktrees } = observed
    if (missions.length > 2) {
      throw new SmokeError(
        "worktree-mission-layout",
        `main delegated ${missions.length} missions, expected exactly 2`,
      )
    }
    if (counts.mainWorkerCompletions > 0 || counts.mainCoordinatorIdle > 0) {
      throw new SmokeError(
        "worktree-mission-main-isolation",
        `main received ${counts.mainWorkerCompletions} worker-completion and ` +
          `${counts.mainCoordinatorIdle} coordinator-idle deliveries`,
      )
    }
    if (counts.mainStalled > 0 || counts.mainFailed > 0) {
      throw new SmokeError(
        "worktree-mission-notice",
        `main received ${counts.mainStalled} stalled and ${counts.mainFailed} failed notices`,
      )
    }
    if (counts.mainFinal > 2 || counts.mainOther > 0) {
      throw new SmokeError(
        "worktree-mission-other",
        `main received ${counts.mainFinal} finals and ${counts.mainOther} other deliveries`,
      )
    }
    if (counts.mainFinalOutcomes.some((outcome) => outcome !== "verified")) {
      throw new SmokeError(
        "worktree-mission-final",
        `a final outcome was ${counts.mainFinalOutcomes.join(", ")}, expected verified`,
      )
    }

    const missionsReady =
      missions.length === 2 &&
      missions.every(
        (mission) =>
          mission.state === "done" &&
          mission.finalOutcome === "verified" &&
          mission.coordinatorSessionID !== undefined,
      )
    const discoveredReady =
      discovered.length === 2 && discovered.every((entry) => entry.builderSessionIDs.length === 1)
    if (missions.length === 2 && missions.every((mission) => mission.state === "done") && discovered.length !== 2) {
      throw new SmokeError(
        "worktree-mission-layout",
        `both missions finished but only ${discovered.length} were located in isolated worktrees`,
      )
    }
    if (
      missions.length === 2 &&
      missions.every((mission) => mission.state === "done") &&
      discovered.some((entry) => entry.builderSessionIDs.length > 1)
    ) {
      throw new SmokeError(
        "worktree-mission-workers",
        "a coordinator dispatched more than one builder order",
      )
    }
    last =
      `missions=${missions.length} done=${missions.filter((mission) => mission.state === "done").length} ` +
      `discovered=${discovered.length} ` +
      `workers=${coordinators.map((entry) => entry.builderSessionIDs.length).join("/") || "0"} ` +
      `finals=${counts.mainFinal} worktrees=${gitWorktrees.length}`

    if (
      missionsReady &&
      discoveredReady &&
      counts.mainFinal === 2 &&
      counts.mainUnsolicited === 2 &&
      counts.mainFinalOutcomes.length === 2
    ) {
      return observed
    }
    await sleep(1000)
  }
  throw new SmokeError(
    "worktree-mission-timeout",
    `the two isolated missions did not complete in time (${last})`,
  )
}

/**
 * Two missions in one main session, each isolated in its own linked worktree.
 * Main delegates twice; each coordinator writes one exact file, verifies it,
 * commits on its mission branch, verifies the clean committed tree again, and
 * reports one verified final. The base checkout (`project`) must stay on its
 * original branch with a clean tree, index and neither file; both worktrees and
 * branches must still exist afterwards. Like every scenario, the scratch root
 * (`scratch`) is left in place for evidence after the server stops and
 * credentials are scrubbed.
 */
async function runWorktreeMission(
  client: HttpClient,
  project: string,
  scratch: string,
  handle: ServerHandle,
): Promise<void> {
  const doctor = await waitForDoctor(client, project)
  const expectedFiles = [WORKTREE_MISSION_A_FILE, WORKTREE_MISSION_B_FILE]
  const expectedLines: Record<string, string> = {
    [WORKTREE_MISSION_A_FILE]: WORKTREE_MISSION_A_LINE,
    [WORKTREE_MISSION_B_FILE]: WORKTREE_MISSION_B_LINE,
  }
  const expectedBase = {
    ...readWorktreeMissionBase(project, expectedFiles),
    files: expectedFiles,
  }
  const session = await createRootSession(client, project)
  const budget = new ProviderBudget(scenarioPromptBudget("worktree-mission"))
  const prompt = worktreeMissionPrompt()
  const recorder = await startEventRecorder(client)
  let counts: WorktreeMissionDeliveryCounts | undefined
  let missions: MissionTimelineObservation[] = []
  let coordinators: WorktreeMissionCoordinator[] = []
  let discovered: WorktreeMissionDiscovery[] = []
  let records: DelegateWorktreeOutput[] = []
  let worktreePaths: string[] = []
  let branches: string[] = []

  try {
    budget.spend("worktree-mission root prompt")
    await sendPrompt(client, session.id, prompt, "worktree-mission-root")
    await waitForMainIdle(client, session.id, 120_000, "worktree-mission-main")

    const observed = await waitForWorktreeMissions(
      client,
      project,
      session.id,
      expectedBase,
      prompt,
      recorder,
    )
    missions = observed.missions
    coordinators = observed.coordinators
    counts = observed.counts
    discovered = observed.discovered

    // The mission read model does not expose isolation/worktree, so the
    // authoritative record is the orca_delegate tool output in main's
    // transcript. Require its full worktree projection rather than inferring it.
    const mainMessages = await fetchSessionMessageItems(
      client,
      session.id,
      "worktree-mission-transcript",
    )
    const recordsParsed = parseDelegateWorktreeOutputs(mainMessages)
    records = recordsParsed
    assertMissionWorktreeRecords(
      recordsParsed,
      discovered.map((entry) => ({
        missionID: entry.mission.id,
        coordinatorSessionID: entry.coordinatorSessionID,
        branch: entry.worktree.branch,
        directory: entry.worktree.directory,
        baseHead: entry.worktree.baseHead,
        baseBranch: entry.worktree.baseBranch,
        baseDirectory: project,
      })),
    )
    assertWorktreeMissionLayout(
      records.map((record) => ({
        missionID: record.missionID,
        isolation: record.isolation,
        worktree: record.worktree,
      })),
      observed.gitWorktrees,
      { baseDirectory: project, scratchRoot: scratch },
    )
    assertWorktreeMissionDeliveries(counts, coordinators)

    const actualBase = readWorktreeMissionBase(project, expectedFiles)
    assertWorktreeMissionBase(actualBase, expectedBase)

    const snapshots: Record<string, WorktreeBranchSnapshot> = {}
    const owners: WorktreeMissionFileOwner[] = []
    for (const entry of discovered) {
      const worktree = entry.worktree
      const mergeBase = worktreeMissionGit(project, [
        "merge-base",
        expectedBase.head,
        worktree.branch,
      ]).trim()
      if (mergeBase !== expectedBase.head) {
        throw new SmokeError(
          "worktree-mission-base",
          `mission ${entry.mission.id} branch ${worktree.branch} was not cut from the base HEAD`,
        )
      }
      const snapshot = await readWorktreeBranchSnapshot(project, worktree, expectedFiles)
      snapshots[worktree.branch] = snapshot
      const owned = expectedFiles.filter((file) => snapshot.paths.includes(file))
      if (owned.length === 0) {
        throw new SmokeError(
          "worktree-mission-files",
          `branch ${worktree.branch} committed no expected file`,
        )
      }
      const file = owned[0]!
      if (entry.orders.length !== 1) {
        throw new SmokeError(
          "worktree-mission-workers",
          `mission ${entry.mission.id} has ${entry.orders.length} orders, expected exactly 1`,
        )
      }
      const order = entry.orders[0]!
      if (
        order.stage !== "verified" ||
        order.verdict !== "verified" ||
        order.stale === true
      ) {
        throw new SmokeError(
          "worktree-mission-workers",
          `mission ${entry.mission.id} order was not verified (stage=${order.stage}, verdict=${order.verdict ?? "none"})`,
        )
      }
      if (!Array.isArray(order.files) || !order.files.includes(file)) {
        throw new SmokeError(
          "worktree-mission-workers",
          `mission ${entry.mission.id} order did not declare ${file}`,
        )
      }
      // The post-commit verify fingerprints a clean tree, so its attributed
      // changed files may be empty. The file is proven through git instead.
      owners.push({
        missionID: entry.mission.id,
        branch: worktree.branch,
        directory: worktree.directory,
        file,
        content: expectedLines[file]!,
      })
    }
    worktreePaths = owners.map((owner) => owner.directory)
    branches = owners.map((owner) => owner.branch)
    assertWorktreeMissionFiles(owners, snapshots, expectedFiles)

    const merged = mergeDeliveryChannels(observed.deliveries)
    const finals = merged
      .filter(
        (delivery) =>
          delivery.sessionID === session.id &&
          (delivery.type === "user" || delivery.type === "synthetic") &&
          finalDeliveryOutcome(delivery) !== undefined,
      )
      .map((delivery) => ({ text: delivery.text }))
    assertWorktreeMissionFinals(
      finals,
      owners.map((owner) => ({
        missionID: owner.missionID,
        branch: owner.branch,
        directory: owner.directory,
        baseDirectory: project,
        commitsAhead: snapshots[owner.branch]!.commitsAhead,
      })),
    )

    // Discovery only follows the host's per-directory session list; re-read it
    // once more after the finals to prove each coordinator still lives in its
    // own worktree and the base checkout lists neither coordinator.
    const baseSessions = await fetchSessionList(client, project)
    const locations: Record<string, string> = {}
    for (const entry of discovered) {
      const sessions = await fetchSessionList(client, entry.worktree.directory)
      if (!sessions.some((session) => session.id === entry.coordinatorSessionID)) {
        throw new SmokeError(
          "worktree-mission-session",
          `coordinator ${entry.coordinatorSessionID} is not located in ${entry.worktree.directory}`,
        )
      }
      if (baseSessions.some((session) => session.id === entry.coordinatorSessionID)) {
        throw new SmokeError(
          "worktree-mission-session",
          `coordinator ${entry.coordinatorSessionID} is located in the base checkout`,
        )
      }
      locations[entry.coordinatorSessionID] = entry.worktree.directory
    }

    // Re-read after every assertion: neither the worktrees nor the branches may
    // be deleted by a successful mission.
    const survivingWorktrees = parseGitWorktreePorcelain(
      worktreeMissionGit(project, ["worktree", "list", "--porcelain"]),
    )
    const survivingBranches = worktreeMissionGit(project, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ])
      .split(/\r?\n/)
      .filter((branch) => branch.length > 0)
    const survivalMissions = []
    for (const owner of owners) {
      const disk = await readFile(join(owner.directory, owner.file), "utf8").catch(
        () => undefined,
      )
      survivalMissions.push({
        missionID: owner.missionID,
        branch: owner.branch,
        directory: owner.directory,
        file: owner.file,
        content: owner.content,
        disk,
      })
    }
    assertWorktreeMissionSurvived({
      missions: survivalMissions,
      gitWorktrees: survivingWorktrees,
      branches: survivingBranches,
    })

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, project),
      forbiddenValues(scratch, handle, [
        session.id,
        ...missions.map((mission) => mission.coordinatorSessionID ?? ""),
        ...coordinators.flatMap((entry) => [...entry.builderSessionIDs]),
        ...missions.map((mission) => mission.id),
        ...owners.map((owner) => owner.branch),
        ...owners.map((owner) => owner.directory),
        WORKTREE_MISSION_MARKER,
        WORKTREE_MISSION_A_LINE,
        WORKTREE_MISSION_B_LINE,
        WORKTREE_MISSION_A_CHECK,
        WORKTREE_MISSION_B_CHECK,
      ]),
    )
    assertSetupEvents(exported.events)
    if (exported.dropped !== 0) {
      throw new SmokeError(
        "worktree-mission-diagnostics",
        `diagnostics dropped ${exported.dropped} events`,
      )
    }
    budget.assert()

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "worktree-mission",
          verdict: "verified",
          mainSessionID: session.id,
          base: actualBase,
          missions: discovered.map((entry) => ({
            missionID: entry.mission.id,
            coordinatorSessionID: entry.coordinatorSessionID,
            isolation: records.find((record) => record.missionID === entry.mission.id)?.isolation,
            branch: entry.worktree.branch,
            worktree: entry.worktree.directory,
            baseHead: entry.worktree.baseHead,
            file: owners.find((owner) => owner.missionID === entry.mission.id)?.file,
            commitsAhead: snapshots[entry.worktree.branch]!.commitsAhead,
            coordinatorLocation: locations[entry.coordinatorSessionID],
          })),
          deliveries: counts,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
          },
          providerInvocations: budget.used,
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("worktree-mission: verified (2 isolated missions, 2 branches, 2 finals)")
    console.log(`main: ${session.id}`)
    console.log(`missions: ${missions.map((mission) => mission.id).join(", ")}`)
    console.log(`branches: ${branches.join(", ")}`)
    console.log(`worktrees: ${worktreePaths.join(", ")}`)
    console.log(
      `base: ${actualBase.head.slice(0, 12)} on ${actualBase.branch}, clean, neither file present`,
    )
    console.log(
      `finals: ${counts.mainFinal}/2 verified, each names branch, worktree, commits ahead, land command`,
    )
    console.log(
      `main unsolicited deliveries: ${counts.mainUnsolicited} ` +
        `(final=${counts.mainFinal}, worker=${counts.mainWorkerCompletions}, ` +
        `coordinator-idle=${counts.mainCoordinatorIdle}, ` +
        `stalled=${counts.mainStalled}, failed=${counts.mainFailed}, other=${counts.mainOther})`,
    )
    console.log(
      `coordinator worker completions: ${coordinators
        .map((entry) => `${counts!.coordinatorWorkerCompletions[entry.coordinatorSessionID] ?? 0}/1`)
        .join(", ")}`,
    )
    console.log(`worktrees and branches still present: yes (nothing deleted)`)
    console.log("records: 2 worktree-isolated orca_delegate outputs (branch, path, base commit)")
    console.log(`project: ${project}`)
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    console.error(
      `deliveries: ${
        counts === undefined ? "unavailable" : JSON.stringify(counts)
      }`,
    )
    const evidence = {
      scenario: "worktree-mission",
      phase,
      message,
      mainSessionID: session.id,
      missions: discovered.map((entry) => ({
        missionID: entry.mission.id,
        coordinatorSessionID: entry.coordinatorSessionID,
        isolation: records.find((record) => record.missionID === entry.mission.id)?.isolation,
        worktree: entry.worktree,
      })),
      branches,
      worktrees: worktreePaths,
      providerInvocations: budget.used,
      base: expectedBase,
      deliveries: counts,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      diagnostics: await safeDiagnosticsSummary(client, project),
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  } finally {
    recorder.stop()
  }
}

async function runScenario(
  scenario: Scenario,
  pluginDir: string = DEFAULT_PLUGIN_DIR,
): Promise<string> {
  const scratch = await createScratch(pluginDir, scenario)
  const project = scratchProjectDirectory(scenario, scratch)
  activeScratch = scratch
  activeScenario = scenario
  let handle: ServerHandle | undefined
  let client: HttpClient | undefined
  let credentialSecretsForLog: readonly string[] = []
  let failed = false

  try {
    // Refuse before credentials are prepared or a child is spawned.
    assertServerIsolation(scratch, buildServerEnv(scratch))
    credentialSecretsForLog = await prepareProviderCredentials(scenario, scratch)
    handle = await startServer(scratch, "server.log", credentialSecretsForLog, project)
    activeHandle = handle
    await waitForAnnouncement(handle)
    client = makeClient(handle)
    await waitForHttp(client)
    await assertNoPreexistingSessions(client, scratch)

    const restart: RestartServer = async () => {
      if (handle === undefined) throw new SmokeError("server", "no server to restart")
      const previous = handle
      // Keep the previous handle reachable from `activeHandle` until it has been
      // stopped AND redacted. A signal in this window must still scrub the log.
      await stopServer(previous)
      await redactServerLog(previous)
      if (activeHandle === previous) activeHandle = undefined
      // A separate log keeps the first announcement from being mistaken for the new one.
      handle = await startServer(
        scratch,
        "server-restart.log",
        credentialSecretsForLog,
        project,
      )
      activeHandle = handle
      await waitForAnnouncement(handle)
      client = makeClient(handle)
      await waitForHttp(client)
      return { client, handle }
    }

    if (scenario === "doctor") {
      await runDoctor(client, scratch, handle)
    } else if (scenario === "mission") {
      await runMission(client, scratch, handle)
    } else if (scenario === "decision") {
      await runDecision(client, scratch, handle)
    } else if (scenario === "canonical") {
      await runCanonical(client, scratch, handle)
    } else if (scenario === "stalled-resume") {
      await runStalledResume(client, scratch, handle)
    } else if (scenario === "failed") {
      await runFailed(client, scratch, handle)
    } else if (scenario === "restart") {
      await runRestart({ client, handle }, scratch, restart)
    } else if (scenario === "worktree") {
      await runWorktree({ client, handle }, scratch, restart)
    } else {
      await runWorktreeMission(client, project, scratch, handle)
    }
    return scratch
  } catch (error) {
    failed = true
    if (error instanceof SmokeError) {
      // runCanonical writes a richer evidence file before rethrowing. Do not
      // replace it with this smaller scenario-level summary.
      let hasEvidence = false
      try {
        await readFile(join(scratch, "failure.json"))
        hasEvidence = true
      } catch {
        hasEvidence = false
      }
      if (!hasEvidence) {
        const evidence = {
          scenario,
          phase: error.phase,
          message: error.message,
          diagnostics:
            client === undefined ? undefined : await safeDiagnosticsSummary(client, scratch),
        }
        await writeFile(
          join(scratch, "failure.json"),
          `${JSON.stringify(evidence, null, 2)}\n`,
        ).catch(() => undefined)
      }
      throw new ScenarioFailure(scratch, error.phase, error.message)
    }
    throw error
  } finally {
    await stopServer(handle)
    if (handle !== undefined) await redactServerLog(handle)
    if (activeHandle === handle) activeHandle = undefined

    // Success deletes the disposable database; failure keeps it for offline
    // debugging after scrubbing every credential row and byte.
    const cleanup = await cleanupScratchCredentials(scenario, scratch, failed)
    if (failed && cleanup.retainedDatabase !== undefined) {
      await recordRetainedDatabase(scratch, cleanup.retainedDatabase)
    }
    if (activeScratch === scratch) {
      activeScratch = undefined
      activeScenario = undefined
    }
  }
}

let activeHandle: ServerHandle | undefined
let activeScratch: string | undefined
let activeScenario: Scenario | undefined
let shuttingDown = false

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  const handle = activeHandle
  const scratch = activeScratch
  const scenario = activeScenario
  activeHandle = undefined
  activeScratch = undefined
  activeScenario = undefined
  if (handle !== undefined) {
    await stopServer(handle)
    await redactServerLog(handle)
  }
  if (scratch !== undefined && scenario !== undefined) {
    const cleanup = await cleanupScratchCredentials(scenario, scratch, true)
    if (cleanup.retainedDatabase !== undefined) {
      await recordRetainedDatabase(scratch, cleanup.retainedDatabase)
    }
  }
  process.exit(signal === "SIGINT" ? 130 : 143)
}

export interface ParsedScenario {
  scenario?: Scenario
  help: boolean
  /** Offline decision-dump replay path; no server or provider call. */
  replay?: string
  /** Plugin directory the isolated server loads instead of this source tree. */
  pluginDir?: string
}

/** Pure argument parser so help and errors are unit-testable. */
export function parseScenarioArg(argv: string[]): ParsedScenario {
  let scenario: string | undefined
  let replay: string | undefined
  let pluginDir: string | undefined
  let help = false
  const readValue = (name: string, index: number): string => {
    const value = argv[index + 1]
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new SmokeError("args", `${name} requires a value`)
    }
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === "--scenario") {
      scenario = argv[index + 1]
      index += 1
    } else if (arg.startsWith("--scenario=")) {
      scenario = arg.slice("--scenario=".length)
    } else if (arg === "--replay") {
      replay = argv[index + 1]
      index += 1
      if (replay === undefined) {
        throw new SmokeError("args", "--replay requires a decision-observation.json path")
      }
    } else if (arg.startsWith("--replay=")) {
      replay = arg.slice("--replay=".length)
      if (replay.length === 0) {
        throw new SmokeError("args", "--replay requires a decision-observation.json path")
      }
    } else if (arg === "--plugin-dir") {
      pluginDir = readValue("--plugin-dir", index)
      index += 1
    } else if (arg.startsWith("--plugin-dir=")) {
      pluginDir = arg.slice("--plugin-dir=".length)
      if (pluginDir.length === 0) {
        throw new SmokeError("args", "--plugin-dir requires a value")
      }
    } else if (arg === "--help" || arg === "-h") {
      help = true
    } else {
      throw new SmokeError("args", "unknown argument")
    }
  }
  if (help) return { help: true }
  if (replay !== undefined) {
    return { help: false, replay, ...(pluginDir !== undefined ? { pluginDir } : {}) }
  }
  const scenarios: readonly Scenario[] = [
    "doctor",
    "mission",
    "decision",
    "canonical",
    "worktree",
    "worktree-mission",
    "stalled-resume",
    "failed",
    "restart",
  ]
  if (!scenarios.includes(scenario as Scenario)) {
    throw new SmokeError("args", `use --scenario ${scenarios.join("|")}`)
  }
  return {
    scenario: scenario as Scenario,
    help: false,
    ...(pluginDir !== undefined ? { pluginDir } : {}),
  }
}

/** The usage block, kept pure so tests can assert the documented budgets. */
export function usageText(): string[] {
  return [
    "Usage: bun run smoke:host -- --scenario <name> [--plugin-dir <dir>]",
    "  --plugin-dir <dir> load the plugin from a frozen directory instead of this",
    "                     source worktree (env: ORCA_SMOKE_PLUGIN_DIR)",
    "       bun run smoke:host -- --replay <decision-observation.json>",
    "  doctor          hard budget: 0 harness prompts to main; no provider calls",
    "  mission         hard budget: 1 harness prompt to main; it delegates to a",
    "                  coordinator with two independent orca-builder orders. The",
    "                  coordinator and workers then spend their own provider calls.",
    "  decision        hard budget: 2 harness prompts to main; the first delegates",
    "                  a mission that dispatches one builder and escalates one",
    "                  decision; the second answers `beta`, then a second builder",
    "                  runs and the coordinator escalates one verified final.",
    "  canonical       hard budget: 1 harness prompt to main; the coordinator runs",
    "                  one read-only orca-researcher order, verifies it as",
    "                  `reviewed` without checks, and escalates one `unverified`",
    "                  final because the gate needs a verified write order.",
    "  worktree        hard budget: 1 harness prompt to main; one builder writes",
    "                  smoke.txt in a linked worktree, verify and final run through",
    "                  the coordinator, then a server restart proves the stale view.",
    "  worktree-mission hard budget: 1 harness prompt to main; two missions each",
    "                  run in their own linked worktree on an orca/<name> branch,",
    "                  commit one exact file, re-verify the clean tree, and report",
    "                  one final with branch, path, commits ahead and landing command.",
    "  stalled-resume  hard budget: 2 harness prompts to main; the first delegates",
    "                  a no-op mission that is nudged once and stalls; the second",
    "                  resumes it, one builder runs, and one verified final arrives.",
    "  failed          hard budget: 1 harness prompt to main; the harness interrupts",
    "                  the coordinator execution and expects one failed notice.",
    "  restart         hard budget: 2 harness prompts to main; a decision stays open",
    "                  across an isolated server restart, then is answered once.",
  ]
}

function printUsage(): void {
  for (const line of usageText()) console.log(line)
}

/** Print an offline replay verdict; no server or provider call is made. */
export async function replayDecisionFile(path: string): Promise<void> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(path, "utf8")) as unknown
  } catch {
    throw new SmokeError("replay", `could not read the replay dump at ${path}`)
  }
  const { counts, stage } = replayDecisionDump(value)
  console.log(`replay: ${stage ?? "classification"} (${path})`)
  console.log(
    `main unsolicited deliveries: ${counts.mainUnsolicited} ` +
      `(decision=${counts.mainDecisions}, ` +
      `final=${counts.mainFinal} ${counts.mainFinalOutcome ?? "unrecognized"}, ` +
      `worker=${counts.mainWorkerCompletions}, ` +
      `coordinator-idle=${counts.mainCoordinatorIdle}, ` +
      `stalled=${counts.mainStalled}, failed=${counts.mainFailed}, ` +
      `other=${counts.mainOther})`,
  )
  console.log(
    `coordinator worker completions: ${counts.coordinatorWorkerCompletions}, ` +
      `answers=${counts.coordinatorAnswers}, nudges=${counts.coordinatorNudges}`,
  )
}

function parseScenario(argv: string[]): ParsedScenario {
  const parsed = parseScenarioArg(argv)
  if (parsed.help) {
    printUsage()
    process.exit(0)
  }
  return parsed
}

async function main(): Promise<void> {
  let parsed: ParsedScenario
  try {
    parsed = parseScenario(process.argv.slice(2))
  } catch (error) {
    console.error(`smoke: ${error instanceof SmokeError ? error.message : "invalid arguments"}`)
    process.exitCode = 2
    return
  }

  if (parsed.replay !== undefined) {
    try {
      await replayDecisionFile(parsed.replay)
    } catch (error) {
      if (error instanceof SmokeError) {
        console.error(`smoke: replay failed at ${error.phase}: ${error.message}`)
      } else {
        console.error("smoke: replay failed: unexpected error")
      }
      process.exitCode = 1
    }
    return
  }

  const scenario = parsed.scenario!

  let pluginDir: string
  try {
    pluginDir = await assertPluginDir(
      parsed.pluginDir ?? process.env.ORCA_SMOKE_PLUGIN_DIR ?? DEFAULT_PLUGIN_DIR,
    )
  } catch (error) {
    console.error(`smoke: ${error instanceof SmokeError ? error.message : "invalid plugin directory"}`)
    process.exitCode = 2
    return
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown(signal)
    })
  }

  try {
    await runScenario(scenario, pluginDir)
  } catch (error) {
    if (error instanceof ScenarioFailure) {
      console.error(`smoke: failed at ${error.phase}: ${error.message}`)
      console.error(`scratch: ${error.scratch}`)
    } else {
      console.error("smoke: failed: unexpected error")
    }
    process.exitCode = 1
  }
}

if (import.meta.main) {
  void main()
}
