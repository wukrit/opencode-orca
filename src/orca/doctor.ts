/**
 * Bounded, no-model health check for Orca.
 *
 * The report is intentionally small and closed: each check has a fixed name and,
 * on failure, a token code from a closed union. Paths, host values, prompts,
 * environment data and raw errors never enter the report.
 *
 * A failing check must not discard the rest of the report: every check runs in
 * its own guard, with a timeout, and the caller always gets one row per check.
 * The RPC roundtrip that delivered the report is itself the proof that the RPC
 * surface works, so there is no separate "rpc" check.
 */

import { randomUUID } from "node:crypto"
import { isAbsolute, relative, resolve, win32 } from "node:path"
import type { OrcaContext } from "./context.ts"
import { displayTreeFingerprint } from "./verify.ts"

export const DOCTOR_CHECK_NAMES = [
  "storage",
  "storage_scan",
  "agents",
  "tools",
  "skill",
  "vcs",
  "worktree",
] as const

export type DoctorCheckName = (typeof DOCTOR_CHECK_NAMES)[number]

export const DOCTOR_CHECK_CODES = [
  "unavailable",
  "timeout",
  "invalid_response",
  "read_failed",
  "write_failed",
  "remove_failed",
  "scan_unavailable",
  "agent_missing",
  "tool_missing",
  "tool_codemode_enabled",
  "tool_codemode_disabled",
  "skill_missing",
  "skill_unreadable",
  "vcs_provider_missing",
  "vcs_evidence_unavailable",
  "location_unavailable",
  "worktree_list_unavailable",
  "worktree_not_listed",
] as const

export type DoctorCheckCode = (typeof DOCTOR_CHECK_CODES)[number]

export interface DoctorCheck {
  name: DoctorCheckName
  ok: boolean
  code?: DoctorCheckCode
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
}

/** One check must settle quickly; the whole report is a health probe, not a scan. */
const CHECK_TIMEOUT_MS = 2000

/** The canonical roster every setup registers beside the primary agent. */
const REQUIRED_AGENTS = [
  "orca",
  "orca-coordinator",
  "orca-builder",
  "orca-general",
  "orca-reviewer",
  "orca-researcher",
] as const

/**
 * The tool registry Orca commits to. Dispatch, verify, delegate, escalate,
 * answer and resume are direct-only because they have side effects; status and
 * fanout are the only two read-only Code Mode tools. Any other enabled tool is a
 * regression the guardrails catch against the real registrations.
 */
const REQUIRED_TOOLS = [
  { name: "orca_dispatch", codemode: false },
  { name: "orca_verify", codemode: false },
  { name: "orca_delegate", codemode: false },
  { name: "orca_escalate", codemode: false },
  { name: "orca_answer", codemode: false },
  { name: "orca_resume", codemode: false },
  { name: "orca_status", codemode: true },
  { name: "orca_fanout", codemode: true },
] as const

type RequiredTool = (typeof REQUIRED_TOOLS)[number]

class DoctorTimeout extends Error {}

function withinTimeout<T>(task: Promise<T>, ms = CHECK_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolveTask, rejectTask) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rejectTask(new DoctorTimeout("timed out"))
    }, ms)
    task.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveTask(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectTask(error)
      },
    )
  })
}

/** Absolute, normalized path or undefined. Never returned to a caller. */
function absolutePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) return undefined
  return resolve(value)
}

/** Windows-style input, whether or not this process is running on Windows. */
function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.includes("\\")
}

/**
 * True when `target` is `root` or lives below it, without crossing to a sibling.
 *
 * Both separators are normalized after taking the relative path, so a Windows-style
 * `..\\other` cannot masquerade as a child on a POSIX host. Windows-style inputs are
 * compared with `win32` semantics so the same rule holds on every platform. Exported
 * for the path-containment tests.
 */
export function isWithin(root: string, target: string): boolean {
  const windows = isWindowsPath(root) || isWindowsPath(target)
  const rel = windows ? win32.relative(root, target) : relative(root, target)
  const normalized = rel.replace(/\\/g, "/")
  if (normalized === "" || normalized === ".") return true
  if (isAbsolute(rel) || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return false
  }
  return normalized !== ".." && !normalized.startsWith("../")
}

/**
 * Read a bare array or an OpenCode `{ location, data }` envelope. The real
 * AgentDomain/SkillDomain list surfaces use the envelope; fakes and the tool list
 * use a bare array.
 */
function readEntries(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === "object") {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data
  }
  return undefined
}

/** Best-effort disposal for the transform fallbacks used by alternate host APIs. */
async function disposeRegistration(value: unknown): Promise<void> {
  if (value === null || typeof value !== "object") return
  const dispose = (value as { dispose?: unknown }).dispose
  if (typeof dispose !== "function") return
  try {
    await (dispose as () => Promise<void> | void).call(value)
  } catch {
    // The caller is already done with the registration; a failing dispose changes nothing.
  }
}

/** Run one guarded check. A thrown or timed-out check becomes a token code. */
async function runCheck(
  name: DoctorCheckName,
  task: () => Promise<DoctorCheckCode | undefined>,
): Promise<DoctorCheck> {
  try {
    const code = await withinTimeout(Promise.resolve().then(task))
    return code === undefined ? { name, ok: true } : { name, ok: false, code }
  } catch (error) {
    return {
      name,
      ok: false,
      code: error instanceof DoctorTimeout ? "timeout" : "unavailable",
    }
  }
}

/**
 * Exercise the plugin storage contract end to end, then remove the probe key in
 * `finally` so a half-failed check cannot leave test data behind.
 */
async function checkStorage(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const storage = (ctx as { storage?: any }).storage
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    return "unavailable"
  }

  const key = `orca/doctor/${randomUUID()}`
  let phase: "write" | "read" | "remove" = "write"
  try {
    await storage.set(key, { probe: true })
    phase = "read"
    const value = await storage.get(key)
    if (value === undefined || value === null) return "read_failed"

    phase = "remove"
    if (typeof storage.remove !== "function") return "remove_failed"
    await storage.remove(key)
    const after = await storage.get(key)
    // Hosts may resolve `null` for an absent key, the same way the ledger reads it.
    if (after !== undefined && after !== null) return "remove_failed"
    return undefined
  } catch {
    if (phase === "write") return "write_failed"
    if (phase === "read") return "read_failed"
    return "remove_failed"
  } finally {
    try {
      if (typeof storage.remove === "function") await storage.remove(key)
    } catch {
      // Cleanup is best-effort; the probe key is namespaced and inert.
    }
  }
}

/** Durable enumeration is what startup reconciliation depends on. */
async function checkStorageScan(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const storage = (ctx as { storage?: any }).storage
  if (!storage || typeof storage.scan !== "function") return "scan_unavailable"
  try {
    const page = await storage.scan({ prefix: "orca/doctor/", limit: 1 })
    if (page === null || typeof page !== "object" || !Array.isArray(page.entries)) {
      return "invalid_response"
    }
    if (page.next !== undefined && typeof page.next !== "string") return "invalid_response"
    return undefined
  } catch {
    return "scan_unavailable"
  }
}

/** The primary agent and the four canonical roster ids must be registered. */
async function checkAgents(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const agent = (ctx as { agent?: any }).agent

  // Prefer the read-only API: no registration, no editor, no leak.
  if (agent && typeof agent.list === "function") {
    const entries = readEntries(await agent.list())
    if (!entries) return "invalid_response"
    const missing = REQUIRED_AGENTS.some(
      (id) => !entries.some((entry: any) => entry?.id === id || entry?.name === id),
    )
    return missing ? "agent_missing" : undefined
  }

  if (!agent || typeof agent.transform !== "function") return "unavailable"

  // Alternate hosts expose only the transform editor. Use it once, then dispose it.
  let missing = false
  let sawEditor = false
  let registration: unknown
  try {
    registration = await agent.transform((editor: any) => {
      sawEditor = true
      for (const id of REQUIRED_AGENTS) {
        if (typeof editor?.get !== "function" || !editor.get(id)) missing = true
      }
    })
  } finally {
    await disposeRegistration(registration)
  }

  if (!sawEditor) return "unavailable"
  return missing ? "agent_missing" : undefined
}

/**
 * Every committed tool must be present with its exact Code Mode posture: control tools
 * direct-only, with status and fanout enabled as the two read-only Code Mode surfaces. A
 * missing tool and a wrong posture are distinct codes so the report never hides which broke.
 */
async function checkTools(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const tool = (ctx as { tool?: any }).tool

  const inspect = (value: any, required: RequiredTool): DoctorCheckCode | undefined => {
    if (!value) return "tool_missing"
    const codemode = value.options?.codemode
    if (required.codemode && !codemode) return "tool_codemode_disabled"
    if (!required.codemode && codemode !== false) return "tool_codemode_enabled"
    return undefined
  }

  if (tool && typeof tool.list === "function") {
    const entries = readEntries(await tool.list())
    if (!entries) return "invalid_response"
    let code: DoctorCheckCode | undefined
    for (const required of REQUIRED_TOOLS) {
      const found = entries.find(
        (entry: any) => entry?.name === required.name || entry?.id === required.name,
      )
      code = code ?? inspect(found, required)
    }
    return code
  }

  if (!tool || typeof tool.transform !== "function") return "unavailable"

  // Alternate hosts expose only the transform editor. Use it once, then dispose it.
  let code: DoctorCheckCode | undefined
  let sawEditor = false
  let registration: unknown
  try {
    registration = await tool.transform((editor: any) => {
      sawEditor = true
      for (const required of REQUIRED_TOOLS) {
        let value =
          typeof editor?.get === "function" ? editor.get(required.name) : undefined
        if (!value && typeof editor?.list === "function") {
          value = editor
            .list()
            .find(
              (entry: any) => entry?.name === required.name || entry?.id === required.name,
            )
        }
        code = code ?? inspect(value, required)
      }
    })
  } finally {
    await disposeRegistration(registration)
  }

  if (!sawEditor) return "unavailable"
  return code
}

/** Registration and readability, through whichever host surface is present. */
async function checkSkill(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const skill = (ctx as { skill?: any }).skill

  const inspect = (found: any): DoctorCheckCode | undefined => {
    if (!found) return "skill_missing"
    if (typeof found.content !== "string" || found.content.trim().length === 0) {
      return "skill_unreadable"
    }
    return undefined
  }

  // Prefer the read-only API: no registration, no editor, no leak.
  if (skill && typeof skill.list === "function") {
    const entries = readEntries(await skill.list())
    if (!entries) return "invalid_response"
    return inspect(entries.find((entry: any) => entry?.id === "orca"))
  }

  if (!skill || typeof skill.transform !== "function") return "skill_missing"

  // Alternate hosts expose only the transform editor. Use it once, then dispose it.
  let found: any
  let registration: unknown
  try {
    registration = await skill.transform((editor: any) => {
      if (typeof editor?.get === "function") found = editor.get("orca")
      if (!found && typeof editor?.list === "function") {
        found = editor.list().find((entry: any) => entry?.id === "orca")
      }
    })
  } finally {
    await disposeRegistration(registration)
  }

  return inspect(found)
}

/** A provider plus readable status/diff evidence is what verification needs. */
async function checkVcs(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const vcs = (ctx as { vcs?: any }).vcs
  if (!vcs || typeof vcs.get !== "function") return "vcs_provider_missing"

  let provider: unknown
  try {
    const info = await vcs.get()
    const data = info?.data
    provider = data !== null && typeof data === "object" ? data?.provider : info?.provider
  } catch {
    return "vcs_provider_missing"
  }
  if (typeof provider !== "string" || provider.length === 0) return "vcs_provider_missing"

  // The display accessor is bounded, single-flight and briefly cached per
  // context, so a doctor retry after a timeout reuses the unavailable result
  // instead of multiplying VCS work. Verification itself never uses it.
  const fingerprint = await displayTreeFingerprint(ctx)
  if (typeof fingerprint !== "string" || fingerprint.length === 0) {
    return "vcs_evidence_unavailable"
  }
  return undefined
}

/**
 * A linked worktree is usable only when the location is coherent and the
 * project's inventory lists the working-copy root. The canonical checkout needs
 * no inventory proof.
 */
async function checkWorktree(ctx: OrcaContext): Promise<DoctorCheckCode | undefined> {
  const location = (ctx as { location?: any }).location
  const directory = absolutePath(location?.directory)
  const canonical = absolutePath(location?.project?.canonical)
  const worktreeRoot = absolutePath(location?.project?.directory)
  if (!directory || !canonical || !worktreeRoot) return "location_unavailable"
  if (!isWithin(worktreeRoot, directory)) return "location_unavailable"
  if (resolve(worktreeRoot) === resolve(canonical)) return undefined

  const worktree = (ctx as { worktree?: any }).worktree
  if (!worktree || typeof worktree.list !== "function") return "worktree_list_unavailable"

  const projectID = location?.project?.id
  if (typeof projectID !== "string" || projectID.length === 0) {
    return "worktree_list_unavailable"
  }

  let entries: unknown[] | undefined
  try {
    entries = readEntries(await worktree.list({ projectID }))
  } catch {
    return "worktree_list_unavailable"
  }
  if (!entries) return "invalid_response"

  for (const entry of entries) {
    const root = absolutePath((entry as { directory?: unknown })?.directory)
    if (root && resolve(root) === resolve(worktreeRoot)) return undefined
  }
  return "worktree_not_listed"
}

/**
 * Run every health check, sequentially and bounded, and return the full report.
 * Never throws for an individual check failure.
 */
export async function runDoctor(ctx: OrcaContext): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [
    await runCheck("storage", () => checkStorage(ctx)),
    await runCheck("storage_scan", () => checkStorageScan(ctx)),
    await runCheck("agents", () => checkAgents(ctx)),
    await runCheck("tools", () => checkTools(ctx)),
    await runCheck("skill", () => checkSkill(ctx)),
    await runCheck("vcs", () => checkVcs(ctx)),
    await runCheck("worktree", () => checkWorktree(ctx)),
  ]

  return { ok: checks.every((check) => check.ok), checks }
}
