#!/usr/bin/env bun
/**
 * Real-host smoke harness for Orca.
 *
 * Three scenarios:
 *   doctor     zero provider calls. Creates an isolated scratch git repo and an
 *              `opencode serve` on loopback/ephemeral port, calls the `doctor` RPC
 *              over raw HTTP, then exports diagnostics and checks setup events
 *              and redaction.
 *   canonical  a no-model doctor preflight plus exactly two provider prompts in
 *              one explicit root session: dispatch one read-only orca-researcher
 *              order, wait for the child report through `orca.state`, then ask
 *              for `orca_verify` on that run. There is no retry after either
 *              prompt; the budget is two provider invocations.
 *   worktree   zero-call doctor plus exactly two provider prompts in a linked
 *              worktree created through OpenCode's own inventory. Dispatch one
 *              orca-builder order that writes smoke.txt, verify it, then prove
 *              the view goes stale after an external edit and survives a server
 *              restart without another provider call.
 *
 * Nothing here changes global OpenCode config. The scratch project points at the
 * absolute source worktree plugin, sets an isolated XDG_CONFIG_HOME, and keeps
 * its artifacts under /tmp/opencode. The admin password announced by the server
 * is used only for loopback requests and is redacted from the retained log.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { DIAGNOSTIC_EVENT_NAMES, DIAGNOSTIC_SUBSYSTEMS } from "../src/orca/diagnostics.ts"
import { DOCTOR_CHECK_CODES, DOCTOR_CHECK_NAMES, isWithin } from "../src/orca/doctor.ts"

const SMOKE_ROOT = process.env.ORCA_SMOKE_ROOT ?? "/tmp/opencode"
const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const CANONICAL_AGENT = "orca"
const CANONICAL_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as const
const PROVIDER_BUDGET = 2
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

type Scenario = "doctor" | "canonical" | "worktree"

interface ServerHandle {
  child: ChildProcess
  logPath: string
  url?: string
  password?: string
  stopped: boolean
  spawnError: boolean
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

/** The worktree scenario may spend exactly its budget, never fewer or more. */
export function assertProviderBudget(
  invocations: number,
  budget: number = PROVIDER_BUDGET,
): void {
  if (invocations !== budget) {
    throw new SmokeError("budget", `expected ${budget} provider invocations, used ${invocations}`)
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
export function buildSmokeConfig(sourceRoot: string): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    default_agent: CANONICAL_AGENT,
    agents: Object.fromEntries(
      ["orca", "orca-builder", "orca-general", "orca-reviewer", "orca-researcher"].map((id) => [
        id,
        { model: `${CANONICAL_MODEL.providerID}/${CANONICAL_MODEL.id}` },
      ]),
    ),
    plugins: [
      {
        package: sourceRoot,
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
): { dispatch: number; track: number; verify: number; stages: number } {
  const relevant = events.filter((event) => event.runID === runID)
  const errors = relevant.filter((event) => event.event.endsWith(".error"))
  if (errors.length > 0) {
    throw new SmokeError("diagnostics", "the run retained an error diagnostic")
  }

  const dispatch = countEvents(relevant, "dispatch.ok")
  const track = countEvents(relevant, "track.report", (event) => event.orderID === orderID)
  const verify = countEvents(relevant, "verify.ok")
  const stages = countEvents(relevant, "order.stage", (event) => event.orderID === orderID)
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
  if (verifyEvents.at(-1)?.data?.verdict !== "verified") {
    throw new SmokeError("diagnostics", "verify.ok did not record a verified verdict")
  }

  // The documented canonical evidence is dispatch.ok + track.report + verify.ok.
  // `order.stage` is informational: verification persists the `verified` stage
  // through the ledger without emitting a separate order.stage diagnostic, so
  // requiring that value here would assert something production never emits.
  return { dispatch, track, verify, stages }
}

async function createScratch(): Promise<string> {
  await mkdir(SMOKE_ROOT, { recursive: true })
  const scratch = await mkdtemp(join(SMOKE_ROOT, "orca-host-smoke-"))
  await mkdir(join(scratch, "xdg-config", "opencode"), { recursive: true })
  await writeFile(
    join(scratch, "opencode.json"),
    `${JSON.stringify(buildSmokeConfig(SOURCE_ROOT), null, 2)}\n`,
  )
  await writeFile(
    join(scratch, "README.md"),
    "# Orca host smoke\n\nDisposable scratch repository created by `scripts/host-smoke.ts`.\n",
  )
  // Keep the moving server log, isolated config, and result files out of the
  // VCS baseline. Otherwise every log append would look like an unattributed
  // tree change during verification.
  await writeFile(
    join(scratch, ".gitignore"),
    [
      "server.log",
      "server-restart.log",
      "xdg-config/",
      "result.json",
      "failure.json",
      "diagnostics-before-restart.json",
    ].join("\n") + "\n",
  )

  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: scratch, stdio: "ignore", encoding: "utf8" })
    if (result.status !== 0) throw new SmokeError("scratch", `git ${args[0]} failed`)
  }
  git(["init", "-q"])
  git(["add", "-A"])
  git([
    "-c",
    "user.name=Orca Smoke",
    "-c",
    "user.email=orca-smoke@example.invalid",
    "commit",
    "-qm",
    "baseline",
  ])
  return scratch
}

async function startServer(scratch: string, logName = "server.log"): Promise<ServerHandle> {
  const logPath = join(scratch, logName)
  const logFd = openSync(logPath, "a")
  let child: ChildProcess
  try {
    child = spawn(
      "opencode",
      ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
      {
        cwd: scratch,
        env: { ...process.env, XDG_CONFIG_HOME: join(scratch, "xdg-config") },
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    )
  } finally {
    closeSync(logFd)
  }

  const handle: ServerHandle = { child, logPath, stopped: false, spawnError: false }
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
    const secrets = handle.password === undefined ? [] : [handle.password]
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

/** Best effort only: queueing a second prompt while a turn ends is still valid. */
async function bestEffortIdle(client: HttpClient, sessionID: string): Promise<void> {
  await httpRequest(
    client,
    "POST",
    `/api/experimental/session/${sessionID}/wait`,
    undefined,
    60_000,
  ).catch(() => undefined)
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

function assertReadOnlyOrder(order: RunOrderLike): void {
  if (order.agent !== READ_ONLY_AGENT) {
    throw new SmokeError("dispatch", `order used agent ${order.agent}, not ${READ_ONLY_AGENT}`)
  }
  if (!Array.isArray(order.files) || order.files.length !== 0) {
    throw new SmokeError("dispatch", "the read-only order declared files")
  }
  if (order.stage !== "returned") {
    throw new SmokeError("dispatch", `the child did not return a report (stage ${order.stage})`)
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

function firstPrompt(): string {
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

  return [
    `${DISPATCH_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        orders: [
          {
            id: SMOKE_ORDER_ID,
            goal: "Inspect the scratch directory read-only",
            files: [],
            acceptance: [],
            agent: READ_ONLY_AGENT,
            prompt: researcherPrompt,
          },
        ],
      },
      null,
      2,
    ),
    "```",
    "Do not edit files. Do not call orca_verify yet. After the tool returns, reply briefly with the run id.",
  ].join("\n")
}

function secondPrompt(runID: string): string {
  return [
    "Call the orca_verify tool exactly once, now, with exactly this input:",
    "```json",
    JSON.stringify({ runID }, null, 2),
    "```",
    "Do not dispatch new work and do not call any other tool. After it returns, reply with the verdict on one line.",
  ].join("\n")
}

function worktreeFirstPrompt(): string {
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

  return [
    `${DISPATCH_MARKER}, now, with exactly this input and no other work:`,
    "```json",
    JSON.stringify(
      {
        orders: [
          {
            id: WORKTREE_ORDER_ID,
            goal: `Write ${WORKTREE_FILE} in the linked worktree`,
            files: [WORKTREE_FILE],
            acceptance: [WORKTREE_CHECK],
            agent: WORKTREE_AGENT,
            prompt: builderPrompt,
          },
        ],
      },
      null,
      2,
    ),
    "```",
    "Do not call orca_verify yet. After the tool returns, reply briefly with the run id.",
  ].join("\n")
}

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
        orders: Array.isArray(run.orders)
          ? run.orders.map((order) =>
              isRecord(order)
                ? {
                    id: order.id,
                    stage: order.stage,
                    agent: order.agent,
                    verdict: order.verdict,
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

async function runCanonical(client: HttpClient, scratch: string, handle: ServerHandle): Promise<void> {
  const doctor = await waitForDoctor(client, scratch)
  const session = await createRootSession(client, scratch)
  let runID: string | undefined
  let childSessionID: string | undefined
  let orderID: string | undefined
  let providerInvocations = 0

  const spendProvider = (phase: string): void => {
    if (providerInvocations >= PROVIDER_BUDGET) {
      throw new SmokeError("budget", `provider budget exhausted before ${phase}`)
    }
    providerInvocations += 1
  }

  try {
    spendProvider("dispatch")
    await sendPrompt(client, session.id, firstPrompt(), "dispatch")
    const run = await waitForRun(client, scratch, session.id, "child", 300_000)
    runID = run.id
    const order = run.orders[0]!
    orderID = order.id
    childSessionID = order.childSessionID
    assertReadOnlyOrder(order)

    await bestEffortIdle(client, session.id)

    spendProvider("verify")
    await sendPrompt(client, session.id, secondPrompt(runID), "verify")
    const verified = await waitForRun(client, scratch, session.id, "verify", 240_000)
    assertVerified(verified)

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(client, scratch),
      forbiddenValues(scratch, handle, [
        session.id,
        childSessionID ?? "",
        PROMPT_MARKER,
        DISPATCH_MARKER,
        DEFAULT_CHECK,
        "Inspect the scratch directory read-only",
      ]),
    )
    assertSetupEvents(exported.events)
    const counts = assertCanonicalDiagnostics(exported.events, runID, orderID)

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "canonical",
          verdict: "verified",
          sessionID: session.id,
          runID,
          orderID,
          childSessionID,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...counts,
          },
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log("canonical: verified")
    console.log(`session: ${session.id} run: ${runID}`)
    console.log(`orders: 1 (${READ_ONLY_AGENT}, ${order.files.length} files)`)
    console.log(`checks: ${order.checks?.length ?? 0} passed`)
    console.log(
      `diagnostics: enabled, ${exported.events.length} events, ` +
        `dispatch.ok=${counts.dispatch}, track.report=${counts.track}, ` +
        `verify.ok=${counts.verify}, dropped=${exported.dropped}`,
    )
    console.log(`scratch: ${scratch}`)
  } catch (error) {
    const phase = error instanceof SmokeError ? error.phase : "unknown"
    const message = error instanceof SmokeError ? error.message : "unexpected error"
    const diagnostics = await safeDiagnosticsSummary(client, scratch)
    if (runID === undefined && isRecord(diagnostics) && Array.isArray(diagnostics.runIDs)) {
      const recovered = diagnostics.runIDs.find((value): value is string => typeof value === "string")
      if (recovered !== undefined) runID = recovered
    }
    const evidence = {
      scenario: "canonical",
      phase,
      message,
      sessionID: session.id,
      runID,
      orderID,
      childSessionID,
      providerInvocations,
      doctor: {
        ok: doctor.ok,
        checks: doctor.checks.map((check) => ({
          name: check.name,
          ok: check.ok,
          ...(check.code !== undefined ? { code: check.code } : {}),
        })),
      },
      state: await safeStateSummary(client, scratch, session.id),
      diagnostics,
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  }
}

type RestartServer = () => Promise<{ client: HttpClient; handle: ServerHandle }>

/**
 * Linked-worktree end-to-end smoke:
 * 1. create the checkout through OpenCode's worktree inventory (not raw git);
 * 2. prove doctor is healthy at that location;
 * 3. spend exactly two provider prompts: dispatch one writing builder order and
 *    verify it in the same root session;
 * 4. edit the file externally and prove state is stale with no verdict;
 * 5. restart the server and prove doctor, storage, and the stale view survive.
 */
async function runWorktree(
  initial: { client: HttpClient; handle: ServerHandle },
  scratch: string,
  restart: RestartServer,
): Promise<void> {
  let active = initial
  let linked: string | undefined
  let sessionID: string | undefined
  let runID: string | undefined
  let orderID: string | undefined
  let childSessionID: string | undefined
  let providerInvocations = 0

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

    const spendProvider = (phase: string): void => {
      if (providerInvocations >= PROVIDER_BUDGET) {
        throw new SmokeError("budget", `provider budget exhausted before ${phase}`)
      }
      providerInvocations += 1
    }

    spendProvider("dispatch")
    await sendPrompt(active.client, session.id, worktreeFirstPrompt(), "dispatch")
    const dispatched = await waitForRun(active.client, linked, session.id, "child", 300_000)
    runID = dispatched.id
    const order = dispatched.orders[0]!
    orderID = order.id
    childSessionID = order.childSessionID
    if (order.agent !== WORKTREE_AGENT) {
      throw new SmokeError("dispatch", `order used agent ${order.agent}, not ${WORKTREE_AGENT}`)
    }
    if (order.files.length !== 1 || order.files[0] !== WORKTREE_FILE) {
      throw new SmokeError("dispatch", `the order did not declare only ${WORKTREE_FILE}`)
    }

    await bestEffortIdle(active.client, session.id)

    spendProvider("verify")
    await sendPrompt(active.client, session.id, secondPrompt(runID), "verify")
    const verified = await waitForRun(active.client, linked, session.id, "verify", 240_000)
    assertWorktreeVerified(verified)

    const exported = assertDiagnosticsEnvelope(
      await exportDiagnostics(active.client, linked),
      forbiddenValues(scratch, active.handle, [
        linked,
        session.id,
        childSessionID ?? "",
        WORKTREE_MARKER,
        WORKTREE_CONTENT,
        WORKTREE_CHECK,
        DISPATCH_MARKER,
      ]),
    )
    assertSetupEvents(exported.events)
    const counts = assertCanonicalDiagnostics(exported.events, runID, orderID)
    if (counts.track !== 1) {
      throw new SmokeError(
        "diagnostics",
        `expected one track.report event, found ${counts.track}`,
      )
    }

    // Diagnostics are in-memory only; keep the pre-restart evidence on disk.
    await writeFile(
      join(scratch, "diagnostics-before-restart.json"),
      `${JSON.stringify(exported, null, 2)}\n`,
    )

    await writeFile(join(linked, WORKTREE_FILE), `${WORKTREE_CONTENT} edited\n`)
    const stale = await waitForStale(active.client, linked, session.id)
    assertStaleWorktreeView(stale, { revision: verified.revision, file: WORKTREE_FILE })

    active = await restart()
    await primeVcs(active.client, linked)

    const restartedDoctor = await waitForDoctor(active.client, linked)
    const restartedWorktree = restartedDoctor.checks.find((check) => check.name === "worktree")
    if (restartedWorktree?.ok !== true) {
      throw new SmokeError("restart", "doctor did not confirm linked-worktree support after restart")
    }

    const persisted = await readRun(active.client, linked, session.id)
    if (persisted === undefined) {
      throw new SmokeError("restart", "the run did not survive the server restart")
    }
    if (persisted.id !== runID || persisted.orders[0]?.id !== orderID) {
      throw new SmokeError("restart", "a different run or order survived the restart")
    }
    assertStaleWorktreeView(persisted, { revision: verified.revision, file: WORKTREE_FILE })

    const afterRestart = assertDiagnosticsEnvelope(
      await exportDiagnostics(active.client, linked),
      forbiddenValues(scratch, active.handle, [
        linked,
        session.id,
        childSessionID ?? "",
        WORKTREE_MARKER,
        WORKTREE_CONTENT,
        WORKTREE_CHECK,
        DISPATCH_MARKER,
      ]),
    )
    assertSetupEvents(afterRestart.events)
    assertNoReplayedRunEvents(afterRestart.events, runID)
    assertProviderBudget(providerInvocations)

    await writeFile(
      join(scratch, "result.json"),
      `${JSON.stringify(
        {
          scenario: "worktree",
          verdict: "verified",
          stale: true,
          restarted: true,
          revision: verified.revision,
          sessionID: session.id,
          runID,
          orderID,
          childSessionID,
          worktree: linked,
          inventory: inventory.length,
          diagnostics: {
            enabled: exported.enabled,
            events: exported.events.length,
            total: exported.total,
            dropped: exported.dropped,
            ...counts,
          },
          afterRestart: {
            runs: 1,
            orders: 1,
            events: afterRestart.events.length,
            replayedRunEvents: 0,
          },
        },
        null,
        2,
      )}\n`,
    )

    console.log(`doctor: healthy (${doctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks)`)
    console.log(
      `worktree: healthy (${restartedDoctor.checks.length}/${DOCTOR_CHECK_NAMES.length} checks, worktree ok)`,
    )
    console.log(`session: ${session.id} run: ${runID}`)
    console.log(`verdict: verified (${WORKTREE_FILE} attributed, 0 unattributed)`)
    console.log(`stale: true (revision ${verified.revision} unchanged)`)
    console.log(`restart: healthy, view persisted, replayed run events 0`)
    console.log(
      `diagnostics: ${exported.events.length} events, ` +
        `dispatch.ok=${counts.dispatch}, track.report=${counts.track}, ` +
        `verify.ok=${counts.verify}, dropped=${exported.dropped}`,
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
    const evidence = {
      scenario: "worktree",
      phase,
      message,
      sessionID,
      runID,
      orderID,
      childSessionID,
      providerInvocations,
      worktree: linked,
      state:
        sessionID === undefined
          ? undefined
          : await safeStateSummary(active.client, directory, sessionID),
      diagnostics,
    }
    await writeFile(join(scratch, "failure.json"), `${JSON.stringify(evidence, null, 2)}\n`).catch(
      () => undefined,
    )
    throw error
  }
}

async function runScenario(scenario: Scenario): Promise<string> {
  const scratch = await createScratch()
  let handle: ServerHandle | undefined
  let client: HttpClient | undefined

  try {
    handle = await startServer(scratch)
    activeHandle = handle
    await waitForAnnouncement(handle)
    client = makeClient(handle)
    await waitForHttp(client)

    const restart: RestartServer = async () => {
      if (handle === undefined) throw new SmokeError("server", "no server to restart")
      const previous = handle
      activeHandle = undefined
      await stopServer(previous)
      await redactServerLog(previous)
      // A separate log keeps the first announcement from being mistaken for the new one.
      handle = await startServer(scratch, "server-restart.log")
      activeHandle = handle
      await waitForAnnouncement(handle)
      client = makeClient(handle)
      await waitForHttp(client)
      return { client, handle }
    }

    if (scenario === "doctor") {
      await runDoctor(client, scratch, handle)
    } else if (scenario === "canonical") {
      await runCanonical(client, scratch, handle)
    } else {
      await runWorktree({ client, handle }, scratch, restart)
    }
    return scratch
  } catch (error) {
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
  }
}

let activeHandle: ServerHandle | undefined
let shuttingDown = false

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  const handle = activeHandle
  activeHandle = undefined
  if (handle !== undefined) {
    await stopServer(handle)
    await redactServerLog(handle)
  }
  process.exit(signal === "SIGINT" ? 130 : 143)
}

function parseScenario(argv: string[]): Scenario {
  let scenario: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === "--scenario") {
      scenario = argv[index + 1]
      index += 1
    } else if (arg.startsWith("--scenario=")) {
      scenario = arg.slice("--scenario=".length)
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun run smoke:host -- --scenario doctor|canonical|worktree")
      console.log("  doctor     no provider calls")
      console.log("  canonical  exactly two provider prompts (dispatch, verify)")
      console.log("  worktree   exactly two provider prompts in a linked worktree")
      process.exit(0)
    } else {
      throw new SmokeError("args", "unknown argument")
    }
  }
  if (scenario !== "doctor" && scenario !== "canonical" && scenario !== "worktree") {
    throw new SmokeError("args", "use --scenario doctor, canonical, or worktree")
  }
  return scenario
}

async function main(): Promise<void> {
  let scenario: Scenario
  try {
    scenario = parseScenario(process.argv.slice(2))
  } catch (error) {
    console.error(`smoke: ${error instanceof SmokeError ? error.message : "invalid arguments"}`)
    process.exitCode = 2
    return
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown(signal)
    })
  }

  try {
    await runScenario(scenario)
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
