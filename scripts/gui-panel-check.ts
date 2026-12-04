#!/usr/bin/env bun
/**
 * Real-panel regression harness.
 *
 * Mounts the actual `RunPanel` (controller + Solid panel) with a stub for only
 * the host SDK (`usePlugin`/`usePanel`), in headless Chromium, and drives the
 * real-shaped mission list through refreshes. It fails when the panel throws,
 * logs a console error, blanks, or loses its timeline region.
 *
 * Scenarios:
 *   - 18 done + 1 failed, no active, sparse summaries, output only `missions`,
 *     at 260/320/640 x 480/800/1300.
 *   - A running mission whose detail resolves after mount (the first-paint
 *     flash then blank path).
 *   - A finished mission expanded by the user, so its detail resolves later.
 *   - Later list responses that add workerCount/reviewed/total, reorder, change
 *     revisions and drop optional fields, with the panel kept mounted.
 *   - A deliberate render error to prove the crash boundary shows a Retry
 *     instead of a blank panel.
 *   - The All view's shared geometry: 20 sparse finished missions with one
 *     older mission expanded, two overlapping missions (two coordinator lanes),
 *     toggle anchoring, and a same-data single-mission reference. Every
 *     measured rail must equal its pinned header and the single view.
 *
 * Set `ORCA_GUI_SHOTS=1` to run the visual-review cases instead, and
 * `ORCA_GUI_SHOT_DIR=/some/dir ORCA_GUI_SHOT_PREFIX=after` to write
 * `<prefix>-<case>-<width>-<theme>.png` (light and dark, 640x1300 and
 * 320x800). The output directory is never hard-coded.
 *
 * Requires Chromium. Set ORCA_CHROMIUM to its path; otherwise the usual Linux
 * locations are tried. Without a browser the local run prints "skipped" and
 * exits 0; with CI or ORCA_REQUIRE_BROWSER=1 it exits non-zero instead. It uses
 * ~/.cache/orca-gui-panel-check for its temporary Vite project and browser
 * profile, and leaves no process behind.
 *
 * Hard limits: each scenario has a timeout and the whole run has a deadline (a
 * few minutes). A timeout or error kills the browser and every helper, and the
 * run exits non-zero naming the scenario. Every scenario also fails when the
 * rendered text contains a raw i18n key (a catalog namespace followed by dotted
 * segments), so an untranslated key cannot ship unnoticed. The catalog is read
 * from src/gui.tsx, so the harness renders exactly the plugin's copy.
 *
 * Set ORCA_GUI_PANEL_ROOT to another checkout (for example a pristine 0fdffe6
 * extracted under ~/.cache) to run the same scenarios against that panel. Set
 * ORCA_GUI_ONLY to a scenario-name substring to run a subset.
 *
 * Usage: bun scripts/gui-panel-check.ts
 */

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PANEL_ROOT = resolve(process.env.ORCA_GUI_PANEL_ROOT ?? ROOT)
const WORK = join(homedir(), ".cache", "orca-gui-panel-check")
const PORT = 9345
const PROFILE = join(WORK, "profile")
/** A single scenario may never run longer than this. */
const SCENARIO_TIMEOUT_MS = 45_000
/** The whole run gives up after this, wherever it is. */
const OVERALL_TIMEOUT_MS = 4 * 60_000
const BUILD_TIMEOUT_MS = 180_000

/**
 * Read the plugin's real English catalog from its source. The harness renders
 * with exactly this copy, so a key the panel uses but the catalog forgot shows
 * up as a raw key instead of being papered over by a hand-kept stub copy.
 */
function readCatalog(): { messages: Record<string, string>; namespaces: string[] } {
  const file = join(PANEL_ROOT, "src/gui.tsx")
  const block = readFileSync(file, "utf8").match(/i18n:\s*\{\s*en:\s*\{([\s\S]*?)\n\s*\},\s*\},/)
  if (!block) throw new Error(`no English i18n catalog found in ${file}`)
  const messages: Record<string, string> = {}
  const entry = /^\s*"?([A-Za-z][A-Za-z0-9_.]*)"?\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/gm
  for (const match of block[1]!.matchAll(entry)) {
    messages[match[1]!] = match[2]!
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
  }
  if (Object.keys(messages).length === 0) throw new Error(`empty i18n catalog in ${file}`)
  const namespaces = [...new Set(Object.keys(messages).map((key) => key.split(".")[0]!))]
  return { messages, namespaces }
}

const catalog = readCatalog()
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/**
 * A raw key such as `all.missions`: a catalog namespace followed by one or
 * more dotted segments. File names and versions fail the namespace test.
 */
const RAW_KEY_PATTERN =
  `(?<![A-Za-z0-9_.])(?:${catalog.namespaces.map(escapeRegExp).join("|")})` +
  `(?:\\.[A-Za-z][A-Za-z0-9_]*)+(?![A-Za-z0-9_.])`
const FILE_EXTENSION_PATTERN = /\.(?:tsx?|jsx?|cjs|mjs|json|css|md|txt|png|html?)$/i

const REQUIRE_BROWSER =
  process.env.ORCA_REQUIRE_BROWSER === "1" ||
  (process.env.CI !== undefined && !["", "0", "false"].includes(process.env.CI.toLowerCase()))

function chromiumPath(): string | undefined {
  // An explicit path is authoritative, so a missing browser can be simulated.
  const configured = process.env.ORCA_CHROMIUM
  if (configured !== undefined) return existsSync(configured) ? configured : undefined
  const candidates = [
    "/usr/lib/chromium/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

const chromium = chromiumPath()
if (!chromium) {
  console.log("skipped: no Chromium found (set ORCA_CHROMIUM); 0 scenarios executed")
  if (REQUIRE_BROWSER) {
    console.error("ORCA_REQUIRE_BROWSER/CI is set, so a missing browser is a failure")
    process.exit(1)
  }
  process.exit(0)
}
if (!existsSync(join(PANEL_ROOT, "src/gui/panel.tsx"))) {
  console.error(`panel source not found under ${PANEL_ROOT}`)
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
mkdirSync(join(WORK, "src"), { recursive: true })
symlinkSync(join(ROOT, "node_modules"), join(WORK, "node_modules"), "dir")

const source = (path: string) => JSON.stringify(join(ROOT, path))
const panelSource = (path: string) => JSON.stringify(join(PANEL_ROOT, path))

writeFileSync(
  join(WORK, "package.json"),
  JSON.stringify({ name: "orca-gui-panel-check", private: true, type: "module" }),
)
writeFileSync(
  join(WORK, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0}#root{width:100%}</style></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
)
writeFileSync(
  join(WORK, "vite.config.ts"),
  `import { defineConfig } from "vite"
import solid from "vite-plugin-solid"
export default defineConfig({
  base: "./",
  plugins: [solid()],
  resolve: { alias: { "@opencode/plugin/gui": ${JSON.stringify(join(WORK, "src/stub-gui.tsx"))} } },
  build: { outDir: "dist", emptyOutDir: true },
})
`,
)

writeFileSync(
  join(WORK, "src/stub-gui.tsx"),
  `import type { JSX } from "solid-js"

const messages: Record<string, string> = ${JSON.stringify(catalog.messages)}

function translate(key: string, params: Record<string, string | number | boolean> = {}): string {
  const template = messages[key] ?? key
  return template.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name: string) => String(params[name] ?? ""))
}

const plugin = {
  t: translate,
  plural(key: string, count: number, params: Record<string, string | number | boolean> = {}) {
    const category = \`\${key}.\${count === 1 ? "one" : "other"}\`
    const other = \`\${key}.other\`
    if (messages[category] !== undefined) return translate(category, { ...params, count })
    if (messages[other] !== undefined) return translate(other, { ...params, count })
    if (messages[key] !== undefined) return translate(key, { ...params, count })
    return key
  },
  ui: {
    Icon: (props: { name: string; size?: string; class?: string }): JSX.Element => (
      <span class={props.class} aria-hidden="true">•</span>
    ),
    Loader: (props: { size?: string; class?: string }): JSX.Element => (
      <span class={props.class} aria-hidden="true">◌</span>
    ),
    Button: (props: {
      children: JSX.Element
      busy?: boolean
      disabled?: boolean
      onClick?: (event: MouseEvent) => void
    }): JSX.Element => (
      <button type="button" disabled={props.disabled || props.busy} onClick={props.onClick}>
        {props.children}
      </button>
    ),
  },
}

export function usePlugin() {
  return plugin
}

export function usePanel() {
  return {
    visible: () => true,
    present: () => true,
    placement: () => "side" as const,
    reserve: () => false,
    animate: () => false,
    open: () => ["run"],
    sidebar: {
      opened: () => true,
      width: () => 260,
      transition: () => false,
      resize() {},
      toggle() {},
      side: () => "start" as const,
      move() {},
    },
  }
}
`,
)

const panelPath = panelSource("src/gui/panel.tsx")
const cssPath = panelSource("src/gui/panel.css")
const fixturePath = source("test/fixtures/gui-real.ts")

writeFileSync(
  join(WORK, "src/main.tsx"),
  `import { ErrorBoundary, createSignal } from "solid-js"
import { render } from "solid-js/web"
import { RunPanel } from ${panelPath}
import ${cssPath}
import {
  REAL_NOW,
  activeSummaries,
  realDetail,
  realSparseSummaries,
} from ${fixturePath}
import type { MissionSummary } from ${source("src/gui/contract.ts")}

const params = new URLSearchParams(location.search)
const fixture = params.get("fixture") ?? "sparse"
const mode = params.get("mode") ?? "fixed"
const dynamic = params.get("dynamic") === "1"
const expand = params.get("expand") === "1"
const cache = params.get("cache") === "1"
const roundtrip = params.get("roundtrip") === "1"
const retry = params.get("retry") === "1"
const hostBoundary = params.get("hostboundary") === "1"
const width = Number(params.get("width") ?? "260")
const height = Number(params.get("height") ?? "800")
const shotCase = params.get("case") ?? ""
const probe = params.get("probe") ?? ""
const theme = params.get("theme") ?? "light"
const SESSION = "ses_harness"
const now = REAL_NOW

// A synthetic host theme. The real desktop supplies these variables; the
// harness only needs both surfaces to look like the two host themes.
const themes: Record<string, Record<string, string>> = {
  light: {
    "--v2-text-text-base": "#1c1c1c",
    "--v2-text-text-muted": "#666666",
    "--v2-text-text-faint": "#999999",
    "--v2-border-border-muted": "rgba(0,0,0,0.14)",
    "--v2-border-border-base": "rgba(0,0,0,0.28)",
    "--v2-overlay-simple-overlay-hover": "rgba(0,0,0,0.06)",
    "--v2-surface-surface-base": "#ffffff",
    "--v2-state-fg-info": "#2c47c8",
    "--v2-state-fg-success": "#198b43",
    "--v2-state-fg-danger": "#b82d35",
    "--v2-state-fg-warning": "#8e7231",
    "--v2-text-text-accent": "#5b7cfa",
  },
  dark: {
    "--v2-text-text-base": "#e6e6e6",
    "--v2-text-text-muted": "#9a9a9a",
    "--v2-text-text-faint": "#6f6f6f",
    "--v2-border-border-muted": "rgba(255,255,255,0.16)",
    "--v2-border-border-base": "rgba(255,255,255,0.3)",
    "--v2-overlay-simple-overlay-hover": "rgba(255,255,255,0.08)",
    "--v2-surface-surface-base": "#181818",
    "--v2-state-fg-info": "#9db4ff",
    "--v2-state-fg-success": "#4cc27a",
    "--v2-state-fg-danger": "#ff7a82",
    "--v2-state-fg-warning": "#d8b766",
    "--v2-text-text-accent": "#8ea4ff",
  },
}
const themeVars = themes[theme] ?? themes.light!
for (const [name, value] of Object.entries(themeVars)) {
  document.documentElement.style.setProperty(name, value)
}
document.documentElement.style.colorScheme = theme
document.documentElement.style.background = themeVars["--v2-surface-surface-base"]!
document.body.style.background = themeVars["--v2-surface-surface-base"]!

const MINUTE = 60_000
const ALLFIX_BASE = Date.now() - 300 * MINUTE
const ALLFIX_GOALS = [
  "Tidy the ledger reader",
  "Add the router retry policy",
  "Rework the panel timeline so every rail branch and rejoin is legible at a glance in a narrow sidebar and a wide panel",
  "Cache session facts across list refreshes",
  "Fix the flaky mission lane packing test",
  "Document the authority rules for decision answers",
  "Make the summary cost estimate account for cache reads and writes per order",
  "Split the worktree bootstrap script into its own verified step with a clean rollback path and a clear message for the human",
  "Trim the worker status vocabulary",
  "Review the final usage report",
  "Add keyboard access to the mission list and the expanded detail region without stealing the scroll keys",
  "Stabilise the gui panel harness fixture",
  "Group verify nodes under their run",
  "Show the coordinator model in the lane header",
  "Drop stale notices after a resume",
  "Keep the pinned lane headers aligned when the vertical scrollbar appears in a narrow panel with long goals",
  "Rename the timeline events store",
  "Close the ledger pagination gap",
  "Add the partial view hint",
  "Retire the old fan-out copy",
]

/** 20 finished missions with sparse summaries, then optional live shapes. */
function allfixSummaries(kind: string): MissionSummary[] {
  const missions: MissionSummary[] = []
  for (let index = 0; index < 20; index += 1) {
    const createdAt =
      kind === "two-lanes" && index === 11
        ? ALLFIX_BASE + 10 * 9 * MINUTE + MINUTE
        : ALLFIX_BASE + index * 9 * MINUTE
    const duration =
      (index === 7 || index === 11 ? 8 : 2 + (index % 3)) * MINUTE
    const failed = index === 4
    const unverified = index === 9 || index === 13
    const summary: MissionSummary = {
      id: \`mis_allfix_\${index}\`,
      goal: ALLFIX_GOALS[index]!,
      state: failed ? "failed" : "done",
      isolation: index % 3 === 0 ? "worktree" : "shared",
      createdAt,
      updatedAt: createdAt + duration,
      revision: \`rev-\${index}\`,
      final: {
        outcome: failed ? "failed" : unverified ? "unverified" : "verified",
        at: createdAt + duration,
      },
      ...(index % 4 === 0 ? { workerCount: (index % 3) + 1 } : {}),
      ...(index === 9 ? { reviewed: true } : {}),
      ...(index % 3 === 0
        ? {
            total: {
              cost: 0.01 * (index + 1),
              includesCoordinator: index % 2 === 0,
              estimated: index % 4 === 0,
              listPrice: false,
              partial: index % 6 === 0,
            },
          }
        : {}),
    }
    missions.push(summary)
  }
  if (kind === "running-bottom") {
    missions.push({
      id: "mis_allfix_running",
      goal: "Ship the collapsed segment connector redesign while the coordinator waits on the final verification",
      state: "running",
      isolation: "shared",
      createdAt: ALLFIX_BASE + 290 * MINUTE,
      updatedAt: Date.now(),
      revision: "rev-running",
    })
  }
  return missions
}

function allfixOrder(runID: string, index: number, createdAt: number, open = false) {
  return {
    id: \`\${runID}-O\${index}\`,
    goal: \`worker \${index}: \${["tighten the rails", "cover the geometry", "check the harness"][index % 3]}\`,
    agent: index % 2 === 0 ? "orca-builder" : "orca-reviewer",
    stage: open ? "running" : "verified",
    createdAt,
    startedAt: createdAt,
    ...(open ? {} : { returnedAt: createdAt + MINUTE }),
    childSessionID: \`ses_child_\${runID}_\${index}\`,
    ...(open ? {} : { verdict: "verified" }),
    model: "opencode-go/deepseek-v4.1-flash",
    usage: { input: 1200 + index * 100, output: 300, reasoning: 0, cacheRead: 800, cacheWrite: 0 },
    cost: 0.02,
    costSource: "host",
  }
}

function allfixDetail(summary: MissionSummary, kind: string): MissionTimeline {
  const created = summary.createdAt
  const shape =
    kind === "running-bottom" && summary.state === "running"
      ? "running"
      : (kind === "expand-workers" || kind === "parity" || kind === "single-parity") &&
          summary.id === "mis_allfix_11"
        ? "parallel3"
        : kind === "expand-old" && summary.id === "mis_allfix_7"
          ? "old"
          : kind === "single-ref" && summary.id === "mis_allfix_7"
            ? "old"
            : "default"
  const runs: MissionTimeline["runs"] = []
  if (shape === "running") {
    runs.push(
      {
        id: "run_running_1",
        createdAt: created + MINUTE,
        verifiedAt: created + 4 * MINUTE,
        verdict: "verified",
        orders: [allfixOrder("run_running_1", 0, created + MINUTE)],
      },
      {
        id: "run_running_2",
        createdAt: created + 6 * MINUTE,
        orders: [
          allfixOrder("run_running_2", 0, created + 6 * MINUTE, true),
          allfixOrder("run_running_2", 1, created + 6 * MINUTE, true),
        ],
      },
    )
  } else if (shape === "parallel3") {
    runs.push(
      {
        id: "run_parallel",
        createdAt: created + MINUTE,
        verifiedAt: created + 3 * MINUTE,
        verdict: "verified",
        orders: [0, 1, 2].map((index) => allfixOrder("run_parallel", index, created + MINUTE)),
      },
      {
        id: "run_parallel_2",
        createdAt: created + 4 * MINUTE,
        verifiedAt: created + 6 * MINUTE,
        verdict: "verified",
        orders: [allfixOrder("run_parallel_2", 0, created + 4 * MINUTE)],
      },
    )
  } else if (shape === "old") {
    runs.push(
      {
        id: "run_old_1",
        createdAt: created + MINUTE,
        verifiedAt: created + 3 * MINUTE,
        verdict: "verified",
        orders: [
          allfixOrder("run_old_1", 0, created + MINUTE),
          allfixOrder("run_old_1", 1, created + MINUTE),
        ],
      },
      {
        id: "run_old_2",
        createdAt: created + 4 * MINUTE,
        verifiedAt: created + 6 * MINUTE,
        verdict: "reviewed",
        orders: [allfixOrder("run_old_2", 0, created + 4 * MINUTE)],
      },
      {
        id: "run_old_3",
        createdAt: created + 6.5 * MINUTE,
        verifiedAt: created + 8 * MINUTE,
        verdict: "verified",
        orders: [
          allfixOrder("run_old_3", 0, created + 6.5 * MINUTE),
          allfixOrder("run_old_3", 1, created + 6.5 * MINUTE),
        ],
      },
    )
  } else {
    runs.push(
      {
        id: "run_default_1",
        createdAt: created + MINUTE,
        verifiedAt: created + 3 * MINUTE,
        verdict: "verified",
        orders: [allfixOrder("run_default_1", 0, created + MINUTE)],
      },
      {
        id: "run_default_2",
        createdAt: created + 4 * MINUTE,
        verifiedAt: created + 6 * MINUTE,
        verdict: "verified",
        orders: [allfixOrder("run_default_2", 0, created + 4 * MINUTE)],
      },
    )
  }
  return {
    id: summary.id,
    goal: summary.goal,
    state: summary.state,
    coordinatorSessionID: \`ses_coord_\${summary.id}\`,
    createdAt: created,
    updatedAt: summary.updatedAt,
    revision: summary.revision,
    decisions: [],
    notices: [],
    totals: {
      usageKnown: runs.length,
      usageUnknown: 0,
      costKnown: runs.length,
      costUnknown: 0,
      costEstimated: 0,
      costListPrice: 0,
    },
    total: {
      cost: 0.02,
      includesCoordinator: false,
      estimated: false,
      listPrice: false,
      partial: false,
    },
    runs,
    ...(summary.final ? { final: summary.final } : {}),
  }
}

const errors: string[] = []
const errorEvents: string[] = []
const rejectionEvents: string[] = []
const consoleErrors: string[] = []
window.addEventListener("error", (event) => {
  const message = \`error: \${event.message}\`
  errors.push(message)
  errorEvents.push(message)
})
window.addEventListener("unhandledrejection", (event) => {
  const message = \`rejection: \${String(event.reason)}\`
  errors.push(message)
  rejectionEvents.push(message)
})
const originalError = console.error
console.error = (...args: unknown[]) => {
  const message = \`console.error: \${args.map(String).join(" ")}\`
  errors.push(message)
  consoleErrors.push(message)
  originalError(...args)
}

const root = document.getElementById("root")!
const host = document.createElement("div")
host.id = "host"
root.append(host)
root.style.width = \`\${width}px\`
document.documentElement.style.width = \`\${width}px\`
document.body.style.width = \`\${width}px\`
document.documentElement.style.height = "100vh"
document.body.style.height = "100vh"

switch (mode) {
  case "flex":
    root.style.height = \`\${height}px\`
    root.style.display = "flex"
    root.style.flexDirection = "column"
    root.style.minHeight = "0"
    host.style.flex = "1"
    host.style.minHeight = "0"
    host.style.display = "flex"
    host.style.flexDirection = "column"
    break
  case "fixed":
  default:
    root.style.height = \`\${height}px\`
    host.style.height = "100%"
}

let summaries: MissionSummary[] =
  fixture === "allfix"
    ? allfixSummaries(shotCase)
    : fixture === "active"
      ? activeSummaries()
      : realSparseSummaries()
let detailDelay = fixture === "active" ? 450 : 150
let detailCalls = 0
const listeners = new Map<string, (event: { data?: unknown }) => void>()

const client = {
  rpc() {
    return {
      missionList: async () => ({ missions: summaries }),
      missionDetail: async ({ missionID }: { missionID: string }) => {
        detailCalls += 1
        await new Promise((resolve) => setTimeout(resolve, detailDelay))
        const summary = summaries.find((mission) => mission.id === missionID)
        if (!summary) return {}
        if (fixture === "allfix") {
          return { mission: allfixDetail(summary, shotCase) }
        }
        return summary ? { mission: realDetail(summary) } : {}
      },
      events: {
        on(name: string, handler: (event: { data?: unknown }) => void) {
          listeners.set(name, handler)
          return () => listeners.delete(name)
        },
      },
    }
  },
}

const emit = (missionID?: string) => {
  listeners.get("missionChanged")?.({ data: { mainSessionID: SESSION, missionID } })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const panelView = () => <RunPanel session={{ id: SESSION, server: { id: "server", client } }} />
render(
  () =>
    hostBoundary ? (
      <ErrorBoundary fallback={() => <div id="host-error" />}>{panelView()}</ErrorBoundary>
    ) : (
      panelView()
    ),
  host,
)

const steps: string[] = []
const firstPaint = { panelHeight: 0, segments: 0, rails: 0 }
// The still-running mission's rails, sampled before its state flips to done
// (a finished mission collapses, so the final DOM has no rails by design).
const midChecks = { railsWhileActive: 0, detailCallsWhileActive: 0 }
const cacheChecks = {
  expand: false,
  collapse: false,
  reexpand: false,
  callsAfterFirst: 0,
  callsAfterReexpand: 0,
  placeholderAfterExpand: null as string | null,
  placeholderAfterReexpand: null as string | null,
}
let fallbackBefore: string | null = null
let retryClicked = false
let recovered = false
let viewChecks: Record<string, unknown> | null = null
let toggleLog: Array<{ phase: string; before: number; after: number }> | null = null
let stabilityLog: Array<{ phase: string; x: number }> | null = null
let anchorLog: Record<string, { before: number; after: number }> | null = null
let singleChecks: Record<string, unknown> | null = null

const boxOf = (element: Element | null) => {
  if (!element) return null
  const box = element.getBoundingClientRect()
  return {
    left: box.left,
    right: box.right,
    top: box.top,
    bottom: box.bottom,
    width: box.width,
    height: box.height,
    centerX: (box.left + box.right) / 2,
    centerY: (box.top + box.bottom) / 2,
  }
}

/** Rail x positions per segment and header, plus connector boxes for the guards. */
function measureAllView() {
  const all = document.querySelector<HTMLElement>(".orca-all")
  if (!all) return null
  const region = document.querySelector<HTMLElement>(".orca-all-region")
  const headers = [...document.querySelectorAll<HTMLElement>(".orca-all-lane-head")].map(
    (element) => ({
      lane: element.dataset.lane ?? "",
      label: element.dataset.label ?? "",
      text: element.textContent?.trim() ?? "",
      x: boxOf(element)!.centerX,
    }),
  )
  const segments = [...document.querySelectorAll<HTMLElement>(".orca-all-segment")].map(
    (element) => {
      const rails = [...element.querySelectorAll<HTMLElement>(".orca-all-rails .orca-rail")].map(
        (rail) => ({ lane: rail.dataset.lane ?? "", x: boxOf(rail)!.centerX }),
      )
      const text = {
        goals: [...element.querySelectorAll<HTMLElement>(".orca-all-goal")].map(
          (node) => boxOf(node)!,
        ),
        metas: [...element.querySelectorAll<HTMLElement>(".orca-all-meta")].map(
          (node) => boxOf(node)!,
        ),
        events: [...element.querySelectorAll<HTMLElement>(".orca-all-rails .orca-event")].map(
          (node) => boxOf(node)!,
        ),
      }
      const events = [
        ...element.querySelectorAll<HTMLElement>(".orca-all-rails .orca-event-row"),
      ].map((row) => ({
        kind: row.dataset.kind ?? "",
        y: boxOf(row)!.centerY,
        nodeY: boxOf(row.querySelector<HTMLElement>(".orca-node"))?.centerY ?? null,
        nodeX: boxOf(row.querySelector<HTMLElement>(".orca-node"))?.centerX ?? null,
      }))
      const connectors = [
        ...element.querySelectorAll<HTMLElement>(
          ".orca-all-stub, .orca-all-wakeup, .orca-all-wakeup-arrow, .orca-link",
        ),
      ].map((node) => ({
        kind: node.dataset.kind ?? node.className,
        box: boxOf(node)!,
      }))
      const arrows = [...element.querySelectorAll<HTMLElement>(".orca-wakeup-arrow")].map(
        (arrow) => boxOf(arrow)!,
      )
      const arrowheads = [...element.querySelectorAll<HTMLElement>(".orca-link")].map((link) => {
        const style = getComputedStyle(link, "::after")
        return {
          point: Math.max(
            Number.parseFloat(style.borderLeftWidth) || 0,
            Number.parseFloat(style.borderRightWidth) || 0,
          ),
          halfHeight:
            (Number.parseFloat(style.borderTopWidth) || 0) +
            (Number.parseFloat(style.borderBottomWidth) || 0),
        }
      })
      const bars = [...element.querySelectorAll<HTMLElement>(".orca-all-rails .orca-bar")].map(
        (bar) => boxOf(bar)!,
      )
      const firstNode = boxOf(element.querySelector<HTMLElement>(".orca-all-rails .orca-node"))
      const coordBox = boxOf(element.querySelector<HTMLElement>(".orca-all-coordinator-rail"))
      const node = element.querySelector<HTMLElement>(".orca-all-final-node")
      const head = element.querySelector<HTMLElement>(".orca-all-head")
      return {
        id: element.dataset.missionId ?? "",
        lane: Number(element.dataset.lane ?? "0"),
        state: element.dataset.state ?? "",
        box: boxOf(element)!,
        expanded: element.dataset.expanded === "true",
        coordinatorX: coordBox ? coordBox.centerX : null,
        coordinatorRail: coordBox,
        branchDot: boxOf(element.querySelector<HTMLElement>(".orca-all-branch-dot")),
        finalNode: boxOf(node),
        finalOutcome: node?.dataset.outcome ?? null,
        finalTone: node?.dataset.tone ?? null,
        finalGlyph: node?.textContent?.trim() ?? null,
        finalTitle: node?.getAttribute("title") ?? null,
        finalAriaHidden: node ? node.closest('[aria-hidden="true"]') !== null : null,
        finalRole: node?.getAttribute("role") ?? null,
        headLabel: head?.getAttribute("aria-label") ?? null,
        ariaControls: head?.getAttribute("aria-controls") ?? null,
        chevronRight: boxOf(element.querySelector<HTMLElement>(".orca-all-chevron"))?.right ?? null,
        events,
        text,
        rails,
        bars,
        nodeSize: firstNode ? firstNode.width : null,
        connectors,
        arrows,
        arrowheads,
        headLeft: boxOf(head)?.left ?? null,
      }
    },
  )
  return {
    width: region?.clientWidth ?? 0,
    scrollWidth: region?.scrollWidth ?? 0,
    region: boxOf(region),
    viewport: boxOf(all),
    headers,
    mainRail: boxOf(document.querySelector<HTMLElement>(".orca-all-main-rail")),
    workersRail: boxOf(document.querySelector<HTMLElement>(".orca-all-workers-rail")),
    workersTrack: boxOf(document.querySelector<HTMLElement>(".orca-all-workers-track")),
    railWrap: boxOf(document.querySelector<HTMLElement>(".orca-all-rail-wrap")),
    nowMarkers: document.querySelectorAll<HTMLElement>(".orca-all-region .orca-now").length,
    segments,
  }
}

async function run() {
  await sleep(120)
  firstPaint.panelHeight = document.querySelector(".orca-run")?.getBoundingClientRect().height ?? 0
  firstPaint.segments = document.querySelectorAll(".orca-all-segment").length
  firstPaint.rails = document.querySelectorAll(".orca-all-rails").length
  steps.push(\`first:\${firstPaint.panelHeight}:\${firstPaint.segments}:\${firstPaint.rails}\`)

  if (fixture === "allfix") {
    await sleep(350)
    if (probe === "toggle") {
      const region = document.querySelector<HTMLElement>(".orca-all-region")
      const head = () =>
        region?.querySelector<HTMLElement>(
          '[data-mission-id="mis_allfix_7"] .orca-all-head',
        )
      if (region && head()) {
        region.scrollTop +=
          head()!.getBoundingClientRect().top - region.getBoundingClientRect().top - 40
      }
      await sleep(120)
      toggleLog = []
      const measure = (phase: string) => {
        const before = head()?.getBoundingClientRect().top ?? 0
        head()?.click()
        return { phase, before }
      }
      const settle = async (entry: { phase: string; before: number }) => {
        await sleep(80)
        toggleLog!.push({
          phase: entry.phase,
          before: entry.before,
          after: head()?.getBoundingClientRect().top ?? 0,
        })
      }
      await settle(measure("expand"))
      await sleep(650)
      await settle(measure("collapse"))
      steps.push("probe-toggle")
      await sleep(300)
    } else if (probe === "stability") {
      const region = document.querySelector<HTMLElement>(".orca-all-region")
      const metaLeft = (missionID: string) =>
        region
          ?.querySelector<HTMLElement>(\`[data-mission-id="\${missionID}"] .orca-all-meta\`)
          ?.getBoundingClientRect().left ?? 0
      const toggle = async (missionID: string) => {
        region
          ?.querySelector<HTMLElement>(\`[data-mission-id="\${missionID}"] .orca-all-head\`)
          ?.click()
        await sleep(650)
      }
      stabilityLog = [{ phase: "initial", x: metaLeft("mis_allfix_18") }]
      await toggle("mis_allfix_11")
      stabilityLog.push({ phase: "expand-3workers", x: metaLeft("mis_allfix_18") })
      await toggle("mis_allfix_11")
      stabilityLog.push({ phase: "collapse-3workers", x: metaLeft("mis_allfix_18") })
      await toggle("mis_allfix_7")
      stabilityLog.push({ phase: "expand-2workers", x: metaLeft("mis_allfix_18") })
      steps.push("probe-stability")
      await sleep(300)
    } else if (probe === "anchor") {
      const region = document.querySelector<HTMLElement>(".orca-all-region")
      const row = (missionID: string) =>
        region?.querySelector<HTMLElement>(
          \`[data-mission-id="\${missionID}"] .orca-all-head\`,
        )
      const regionBox = () => region!.getBoundingClientRect()
      const scrollToRow = (missionID: string) => {
        const target = row(missionID)
        if (region && target) {
          region.scrollTop += target.getBoundingClientRect().top - regionBox().top - 30
        }
      }
      scrollToRow("mis_allfix_15")
      await sleep(120)
      const beforeExpand = row("mis_allfix_15")?.getBoundingClientRect().top ?? 0
      row("mis_allfix_7")?.click()
      await sleep(650)
      const afterExpand = row("mis_allfix_15")?.getBoundingClientRect().top ?? 0
      scrollToRow("mis_allfix_18")
      await sleep(120)
      const beforeCollapse = row("mis_allfix_18")?.getBoundingClientRect().top ?? 0
      row("mis_allfix_7")?.click()
      await sleep(650)
      const afterCollapse = row("mis_allfix_18")?.getBoundingClientRect().top ?? 0
      anchorLog = {
        expand: { before: beforeExpand, after: afterExpand },
        collapse: { before: beforeCollapse, after: afterCollapse },
      }
      steps.push("probe-anchor")
      await sleep(300)
    } else if (shotCase === "single-ref" || shotCase === "single-parity") {
      const index = shotCase === "single-parity" ? 11 : 7
      const row = [...document.querySelectorAll<HTMLButtonElement>(".orca-mission-list .orca-mission")].find(
        (button) => button.title === ALLFIX_GOALS[index],
      )
      row?.click()
      steps.push(shotCase)
      await sleep(700)
      const singleRegion = document.querySelector<HTMLElement>(".orca-timeline-region")
      if (singleRegion) singleRegion.scrollTop = 0
      await sleep(150)
      const single = document.querySelector<HTMLElement>(".orca-detail .orca-timeline")
      if (single) {
        const rails = [...single.querySelectorAll<HTMLElement>(".orca-rail")].map((rail) => ({
          lane: rail.dataset.lane ?? "",
          x: boxOf(rail)!.centerX,
        }))
        const firstEvent = single.querySelector<HTMLElement>(".orca-event")
        const firstNode = single.querySelector<HTMLElement>(".orca-node")
        const firstBar = single.querySelector<HTMLElement>(".orca-bar")
        singleChecks = {
          missionID: \`mis_allfix_\${index}\`,
          rails,
          labelLeft: firstEvent ? boxOf(firstEvent)!.left : null,
          nodeSize: firstNode ? boxOf(firstNode)!.width : null,
          barLeft: firstBar ? boxOf(firstBar)!.left : null,
          barWidth: firstBar ? boxOf(firstBar)!.width : null,
        }
      }
    } else if (
      shotCase === "expand-old" ||
      shotCase === "expand-workers" ||
      shotCase === "parity"
    ) {
      const targetID = shotCase === "expand-old" ? "mis_allfix_7" : "mis_allfix_11"
      const region = document.querySelector<HTMLElement>(".orca-all-region")
      const head = region?.querySelector<HTMLElement>(
        \`[data-mission-id="\${targetID}"] .orca-all-head\`,
      )
      head?.click()
      steps.push("expand-" + targetID)
      await sleep(650)
      const freshRegion = document.querySelector<HTMLElement>(".orca-all-region")
      const freshHead = freshRegion?.querySelector<HTMLElement>(
        \`[data-mission-id="\${targetID}"] .orca-all-head\`,
      )
      if (freshRegion && freshHead) {
        const delta = freshHead.getBoundingClientRect().top - freshRegion.getBoundingClientRect().top
        freshRegion.scrollTop += delta - 10
      }
      await sleep(200)
    } else {
      // Leave the default auto-follow position: newest at the bottom.
      await sleep(150)
      if (shotCase === "outcomes") {
        const region = document.querySelector<HTMLElement>(".orca-all-region")
        if (region) region.scrollTop = 0
        await sleep(120)
      }
    }
  }

  if (dynamic) {
    await sleep(150)
    summaries = summaries.map((mission, index) => ({
      ...mission,
      ...(index % 3 === 0 ? { workerCount: (index % 5) + 1 } : {}),
      ...(index % 4 === 0 ? { reviewed: true } : {}),
    }))
    steps.push("facts")
    emit(summaries[0]?.id)

    await sleep(250)
    summaries = summaries.map((mission, index) => ({
      ...mission,
      revision: \`\${mission.revision}-b\`,
      ...(index % 2 === 0
        ? {
            total: {
              cost: 0.01 * (index + 1),
              includesCoordinator: false,
              estimated: index % 4 === 0,
              listPrice: false,
              partial: index % 3 === 0,
            },
          }
        : {}),
    }))
    steps.push("totals")
    emit(summaries[1]?.id)

    await sleep(250)
    summaries = [...summaries].reverse()
    steps.push("reorder")
    emit()

    await sleep(250)
    midChecks.railsWhileActive = document.querySelectorAll(".orca-all-rails").length
    midChecks.detailCallsWhileActive = detailCalls
    steps.push("rails-active:" + midChecks.railsWhileActive)

    if (fixture === "active") {
      summaries = summaries.map((mission) =>
        mission.state === "running"
          ? {
              ...mission,
              state: "done" as const,
              updatedAt: mission.updatedAt + 1000,
              revision: \`\${mission.revision}-done\`,
              final: { outcome: "verified" as const, at: mission.updatedAt + 1000 },
            }
          : mission,
      )
      steps.push("active-done")
    } else {
      summaries = summaries.map((mission) => {
        const { final: _final, workerCount: _workers, reviewed: _reviewed, total: _total, ...rest } = mission
        return { ...rest, revision: \`\${mission.revision}-c\` }
      })
      steps.push("drop-optional")
    }
    emit(summaries[0]?.id)

    await sleep(250)
    summaries = summaries.map((mission) => ({
      ...mission,
      goal: \`\${mission.goal} (refreshed)\`,
      updatedAt: mission.updatedAt + 1,
    }))
    steps.push("goal")
    emit(summaries[2]?.id)
  }

  if (expand) {
    await sleep(220)
    const head = document.querySelector<HTMLButtonElement>(
      '.orca-all-segment[data-state="failed"] .orca-all-head',
    )
    head?.click()
    steps.push("expand-failed")
    // A second list/detail cycle while the segment is expanded: the controller
    // refetches the detail, so later responses must not blank the rails.
    await sleep(260)
    const failed = summaries.find((mission) => mission.state === "failed")
    if (failed) emit(failed.id)
    await sleep(380)
    steps.push("expand-refresh")
  }

  const failedHead = () =>
    document.querySelector<HTMLButtonElement>(
      '.orca-all-segment[data-state="failed"] .orca-all-head',
    )

  if (roundtrip) {
    await sleep(260)
    // Load a detail in the single-mission view, then return to All and expand
    // that same finished mission: the All view serves it from the cache.
    const row = [...document.querySelectorAll<HTMLButtonElement>(".orca-mission-list .orca-mission")].find(
      (button) => button.title.includes("failed mission"),
    )
    row?.click()
    steps.push("single-view")
    await sleep(520)
    document.querySelector<HTMLButtonElement>(".orca-mission-all")?.click()
    steps.push("back-to-all")
    await sleep(220)
    failedHead()?.click()
    steps.push("expand-cached-from-single")
    await sleep(520)
  }

  if (cache) {
    await sleep(250)
    failedHead()?.click()
    steps.push("cache-expand")
    await sleep(520)
    const firstExpandRails = document.querySelectorAll(".orca-all-rails").length
    const callsAfterFirst = detailCalls
    const placeholderAfterExpand =
      document.querySelector(".orca-all-placeholder")?.textContent ?? null
    failedHead()?.click()
    steps.push("cache-collapse")
    await sleep(260)
    const collapsedRails = document.querySelectorAll(".orca-all-rails").length
    failedHead()?.click()
    steps.push("cache-reexpand")
    await sleep(460)
    const reexpandedRails = document.querySelectorAll(".orca-all-rails").length
    cacheChecks.expand = firstExpandRails > 0
    cacheChecks.collapse = collapsedRails === 0
    cacheChecks.reexpand = reexpandedRails > 0
    cacheChecks.callsAfterFirst = callsAfterFirst
    cacheChecks.callsAfterReexpand = detailCalls
    cacheChecks.placeholderAfterExpand = placeholderAfterExpand
    cacheChecks.placeholderAfterReexpand =
      document.querySelector(".orca-all-placeholder")?.textContent ?? null
    steps.push(
      \`cache:\${cacheChecks.expand}:\${cacheChecks.collapse}:\${cacheChecks.reexpand}:\${cacheChecks.callsAfterFirst}:\${detailCalls}\`,
    )
  }

  if (retry) {
    await sleep(220)
    const base = realSparseSummaries()[0]!
    const bad = { ...base, id: "mis_crash" } as MissionSummary
    Object.defineProperty(bad, "goal", {
      enumerable: true,
      get() {
        throw new Error("fixture render crash")
      },
    })
    summaries = [...summaries, bad]
    steps.push("crash")
    emit()
    await sleep(600)
    fallbackBefore = document.querySelector(".orca-crash")?.textContent ?? null
    const button = document.querySelector<HTMLButtonElement>(".orca-crash-retry")
    retryClicked = button !== null
    // Make the failure recoverable, then retry: the boundary remounts the body,
    // the fresh controller fetches the healthy list, and the panel returns.
    summaries = summaries.filter((mission) => mission.id !== "mis_crash")
    button?.click()
    await sleep(900)
    const panel = document.querySelector<HTMLElement>(".orca-run")
    recovered =
      panel !== null &&
      panel.getBoundingClientRect().height > 0 &&
      document.querySelector(".orca-crash") === null
    steps.push(\`retry:\${retryClicked}:\${recovered}\`)
  }

  await sleep(900)
}

await run()

const rect = (element: Element | null) => {
  const box = element?.getBoundingClientRect()
  return box ? { top: box.top, width: box.width, height: box.height, bottom: box.bottom } : null
}
const region = document.querySelector<HTMLElement>(".orca-all-region")
const segments = [...document.querySelectorAll<HTMLElement>(".orca-all-segment")]
const view = region?.getBoundingClientRect()
const visibleSegments = segments.filter((segment) => {
  const box = segment.getBoundingClientRect()
  return box.width > 0 && box.height > 0 && view ? box.bottom > view.top && box.top < view.bottom : false
})
const panel = document.querySelector<HTMLElement>(".orca-run")
const rootNow = document.getElementById("root")
if (
  viewChecks === null &&
  fixture === "allfix" &&
  shotCase !== "single-ref" &&
  shotCase !== "single-parity"
) {
  viewChecks = measureAllView()
}
if (viewChecks !== null && toggleLog !== null) {
  viewChecks.toggleLog = toggleLog
}
if (viewChecks !== null && stabilityLog !== null) {
  viewChecks.stability = stabilityLog
}
if (viewChecks !== null && anchorLog !== null) {
  viewChecks.anchor = anchorLog
}
const RAW_KEY_RE = new RegExp(${JSON.stringify(RAW_KEY_PATTERN)}, "gi")
const FILE_EXTENSION_RE = new RegExp(${JSON.stringify(FILE_EXTENSION_PATTERN.source)}, "i")

/** Any rendered token that is a catalog-like key, not a file name or version. */
function rawKeyHits(): string[] {
  const hits = new Set<string>()
  const text = document.getElementById("root")?.innerText ?? ""
  for (const match of text.matchAll(RAW_KEY_RE)) {
    const token = match[0]
    if (FILE_EXTENSION_RE.test(token)) continue
    hits.add(token)
  }
  return [...hits].slice(0, 8)
}

document.body.dataset.check = JSON.stringify({
  fixture,
  mode,
  dynamic,
  expand,
  cache,
  roundtrip,
  retry,
  hostBoundary,
  width,
  height,
  steps,
  errors,
  errorEvents,
  rejectionEvents,
  consoleErrors,
  firstPaint,
  midChecks,
  cacheChecks,
  fallbackBefore,
  retryClicked,
  recovered,
  crashFallback: document.querySelector(".orca-crash")?.textContent ?? null,
  panelPresent: panel !== null,
  panelConnected: panel?.isConnected ?? false,
  panelRect: rect(panel),
  rootChildCount: rootNow?.childElementCount ?? 0,
  rootTextLength: rootNow?.innerText.length ?? 0,
  panelHtmlLength: panel?.innerHTML.length ?? 0,
  allPresent: document.querySelector(".orca-all") !== null,
  regionPresent: region !== null,
  regionRect: rect(region),
  regionScroll: region
    ? { top: region.scrollTop, height: region.scrollHeight, client: region.clientHeight }
    : null,
  segments: segments.length,
  expandedSegments: document.querySelectorAll(".orca-all-segment[data-expanded='true']").length,
  placeholders: document.querySelectorAll(".orca-all-placeholder").length,
  visibleSegments: visibleSegments.length,
  detailCalls,
  rails: document.querySelectorAll(".orca-all-rails").length,
  bodyText: document.body.innerText.slice(0, 200),
  bodyHasTypeError: document.body.innerText.includes("Cannot read properties"),
  rawKeys: rawKeyHits(),
  placeholderTexts: [...document.querySelectorAll(".orca-all-placeholder")].map(
    (element) => element.textContent,
  ),
  detailErrorTexts: [...document.querySelectorAll(".orca-all-stale")].map(
    (element) => element.textContent,
  ),
  view: viewChecks,
  single: singleChecks,
})
`,
)

const viteBin = join(ROOT, "node_modules", ".bin", "vite")
const build = Bun.spawnSync([viteBin, "build", "--config", join(WORK, "vite.config.ts")], {
  cwd: WORK,
  stdout: "pipe",
  stderr: "pipe",
  timeout: BUILD_TIMEOUT_MS,
  killSignal: "SIGKILL",
})
if (build.exitCode !== 0) {
  console.error(`harness build failed or timed out after ${BUILD_TIMEOUT_MS}ms (exit ${String(build.exitCode)})`)
  console.error(build.stdout.toString())
  console.error(build.stderr.toString())
  process.exit(1)
}

const html = await Bun.file(join(WORK, "dist/index.html")).text()
const jsPath = html.match(/src="\.\/(assets\/[^"]+\.js)"/)?.[1]
const cssPathBuilt = html.match(/href="\.\/(assets\/[^"]+\.css)"/)?.[1]
if (!jsPath) {
  console.error("harness build has no JS asset")
  process.exit(1)
}
const js = await Bun.file(join(WORK, "dist", jsPath)).text()
const css = cssPathBuilt ? await Bun.file(join(WORK, "dist", cssPathBuilt)).text() : ""
const inlined = html
  .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${css}</style>`)
  .replace(
    /<script type="module"[^>]*src="[^"]*"[^>]*><\/script>/,
    // A function replacement: minified JS can contain `$&` / `$1`, which a
    // string replacement would expand to the matched <script> tag.
    () => `<script type="module">${js.replace(/<\/script>/g, "<\\/script>")}</script>`,
  )
await Bun.write(join(WORK, "harness.html"), inlined)

type Scenario = {
  name: string
  url: string
  width: number
  height: number
  expectSegments: number
  expectCrash?: boolean
  expectRails?: boolean
  expectRailsWhileActive?: boolean
  expectFirstPaint?: boolean
  expectDetailCalls?: number
  exactDetailCalls?: number
  expectCache?: boolean
  expectRecovered?: boolean
  /** Opt-in screenshot: file stem and theme, written under ORCA_GUI_SHOT_DIR. */
  shot?: string
  theme?: string
  /** The view must open at the end of the list (auto-follow). */
  expectBottom?: boolean
  /** A probe that must produce a non-empty result, or the scenario fails. */
  expectProbe?: "stability" | "anchor"
  /** A reference shot of the single-mission view, so All-view checks do not apply. */
  singleView?: boolean
}

const scenarios: Scenario[] = []
for (const width of [260, 320, 640]) {
  for (const height of [480, 800, 1300]) {
    scenarios.push({
      name: `sparse ${width}x${height}`,
      url: `fixture=sparse&mode=fixed&width=${width}&height=${height}`,
      width,
      height,
      expectSegments: 19,
    })
  }
}
scenarios.push({
  name: "sparse flex host 260x800",
  url: "fixture=sparse&mode=flex&width=260&height=800",
  width: 260,
  height: 800,
  expectSegments: 19,
})
scenarios.push({
  name: "sparse refresh cycles 260x800",
  url: "fixture=sparse&mode=fixed&width=260&height=800&dynamic=1",
  width: 260,
  height: 800,
  expectSegments: 19,
})
for (const width of [260, 320, 640]) {
  scenarios.push({
    name: `active detail host boundary ${width}x800`,
    url: `fixture=active&mode=fixed&width=${width}&height=800&hostboundary=1`,
    width,
    height: 800,
    expectSegments: 20,
    expectRails: true,
    exactDetailCalls: 1,
  })
}
for (const width of [260, 320, 640]) {
  scenarios.push({
    name: `active detail static ${width}x800`,
    url: `fixture=active&mode=fixed&width=${width}&height=800`,
    width,
    height: 800,
    expectSegments: 20,
    expectRails: true,
    expectFirstPaint: true,
    exactDetailCalls: 1,
  })
}
for (const width of [260, 320, 640]) {
  scenarios.push({
    name: `active detail resolves ${width}x800`,
    url: `fixture=active&mode=fixed&width=${width}&height=800&dynamic=1`,
    width,
    height: 800,
    expectSegments: 20,
    expectRailsWhileActive: true,
  })
  scenarios.push({
    name: `finished mission expanded ${width}x800`,
    url: `fixture=sparse&mode=fixed&width=${width}&height=800&dynamic=1&expand=1`,
    width,
    height: 800,
    expectSegments: 19,
    expectRails: true,
    expectDetailCalls: 2,
  })
}
scenarios.push({
  name: "cached detail from single view 260x800",
  url: "fixture=sparse&mode=fixed&width=260&height=800&roundtrip=1",
  width: 260,
  height: 800,
  expectSegments: 19,
  expectRails: true,
  exactDetailCalls: 1,
})
scenarios.push({
  name: "cached detail re-expand 260x800",
  url: "fixture=sparse&mode=fixed&width=260&height=800&cache=1",
  width: 260,
  height: 800,
  expectSegments: 19,
  expectRails: true,
  exactDetailCalls: 1,
  expectCache: true,
})
scenarios.push({
  name: "retry after crash 260x800",
  url: "fixture=sparse&mode=fixed&width=260&height=800&retry=1",
  width: 260,
  height: 800,
  expectSegments: 19,
  expectCrash: true,
  expectRecovered: true,
})

scenarios.push({
  name: "all fix toggle anchor 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=expand-old&probe=toggle",
  width: 640,
  height: 800,
  expectSegments: 20,
})
scenarios.push({
  name: "all fix toggle anchor 320x800",
  url: "fixture=allfix&mode=fixed&width=320&height=800&case=expand-old&probe=toggle",
  width: 320,
  height: 800,
  expectSegments: 20,
})
scenarios.push({
  name: "all fix stability 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=collapsed&probe=stability",
  width: 640,
  height: 800,
  expectSegments: 20,
  expectProbe: "stability",
})
scenarios.push({
  name: "all fix stability 320x800",
  url: "fixture=allfix&mode=fixed&width=320&height=800&case=collapsed&probe=stability",
  width: 320,
  height: 800,
  expectSegments: 20,
  expectProbe: "stability",
})
scenarios.push({
  name: "all fix anchor above 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=collapsed&probe=anchor",
  width: 640,
  height: 800,
  expectSegments: 20,
  expectProbe: "anchor",
})
scenarios.push({
  name: "all fix anchor above 320x800",
  url: "fixture=allfix&mode=fixed&width=320&height=800&case=collapsed&probe=anchor",
  width: 320,
  height: 800,
  expectSegments: 20,
  expectProbe: "anchor",
})
scenarios.push({
  name: "all fix geometry 260x800",
  url: "fixture=allfix&mode=fixed&width=260&height=800&case=two-lanes",
  width: 260,
  height: 800,
  expectSegments: 20,
})
scenarios.push({
  name: "all fix geometry 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=two-lanes",
  width: 640,
  height: 800,
  expectSegments: 20,
})
scenarios.push({
  name: "all fix running follow 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=running-bottom",
  width: 640,
  height: 800,
  expectSegments: 21,
  expectRails: true,
  expectBottom: true,
})
scenarios.push({
  name: "all fix expanded reference 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=parity",
  width: 640,
  height: 800,
  expectSegments: 20,
  expectRails: true,
})
scenarios.push({
  name: "all fix single reference 640x800",
  url: "fixture=allfix&mode=fixed&width=640&height=800&case=single-parity",
  width: 640,
  height: 800,
  expectSegments: 20,
  singleView: true,
})

// Opt-in visual review of the All view: a real-shaped 20-mission list at a
// desktop and a sidebar width, light and dark, with one older mission expanded
// (two workers and three parallel workers), a live mission at the bottom, two
// parallel coordinator lanes, and the single view as the visual reference.
const screenshotDir = process.env.ORCA_GUI_SHOT_DIR
if (screenshotDir) {
  const cases = [
    "collapsed",
    "outcomes",
    "expand-old",
    "expand-workers",
    "running-bottom",
    "two-lanes",
    "single-ref",
  ]
  for (const shotCase of cases) {
    for (const width of [640, 320]) {
      for (const theme of ["light", "dark"]) {
        scenarios.push({
          name: `shot ${shotCase} ${width}x${width === 640 ? 1300 : 800} ${theme}`,
          url: `fixture=allfix&mode=fixed&width=${width}&height=${
            width === 640 ? 1300 : 800
          }&case=${shotCase}&theme=${theme}`,
          width,
          height: width === 640 ? 1300 : 800,
          expectSegments: shotCase === "running-bottom" ? 21 : 20,
          ...(shotCase.startsWith("expand-") || shotCase === "running-bottom"
            ? { expectRails: true }
            : {}),
          ...(shotCase === "running-bottom" ? { expectBottom: true } : {}),
          shot: `${shotCase}-${width}-${theme}`,
          theme,
          ...(shotCase === "single-ref" ? { singleView: true } : {}),
        })
      }
    }
  }
}

const shotsOnly = process.env.ORCA_GUI_SHOTS === "1"
if (shotsOnly) {
  for (const scenario of [...scenarios]) {
    if (scenario.shot === undefined) scenarios.splice(scenarios.indexOf(scenario), 1)
  }
}

const only = process.env.ORCA_GUI_ONLY
if (only) {
  for (const scenario of [...scenarios]) {
    if (!scenario.name.includes(only)) scenarios.splice(scenarios.indexOf(scenario), 1)
  }
}

const chromiumArgs = [
  chromium,
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-first-run",
  "--hide-scrollbars",
  "--force-device-scale-factor=1",
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  "about:blank",
]
const chromiumProcess = Bun.spawn(chromiumArgs, { stdout: "ignore", stderr: "ignore" })

/**
 * Kill the browser and every helper it forked. The leader alone is not enough:
 * renderer, gpu and zygote children outlive it, and the unique debugging port
 * names exactly this run's tree.
 */
function killBrowser(): void {
  try {
    chromiumProcess.kill("SIGKILL")
  } catch {}
  Bun.spawnSync(["pkill", "-KILL", "-f", `remote-debugging-port=${PORT}`], {
    stdout: "ignore",
    stderr: "ignore",
  })
}

// A signal or an unexpected top-level throw must still leave no browser behind.
process.on("exit", killBrowser)
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    killBrowser()
    process.exit(1)
  })
}

async function waitForVersion(): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/json/version`, {
        signal: AbortSignal.timeout(2_000),
      })).ok) {
        return
      }
    } catch {}
    await Bun.sleep(100)
  }
  throw new Error("chromium did not start")
}

/** Race a task against a hard deadline; the message names the scenario. */
async function withTimeout<T>(label: string, ms: number, task: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          Math.max(0, ms),
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type Reply = { id: number; result?: { result?: { value?: unknown } }; error?: { message: string } }

async function runScenario(
  scenario: Scenario,
  remainingMs: number,
): Promise<Record<string, unknown>> {
  const attemptMs = Math.max(5_000, Math.min(SCENARIO_TIMEOUT_MS, remainingMs))
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, {
    method: "PUT",
    signal: AbortSignal.timeout(attemptMs),
  })
  const target = (await created.json()) as { id: string; webSocketDebuggerUrl: string }
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`websocket open timed out after ${attemptMs}ms`)),
      attemptMs,
    )
    socket.addEventListener("open", () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new Error("websocket error"))
    })
  })
  let nextID = 1
  const pending = new Map<number, (reply: Reply) => void>()
  socket.addEventListener("message", (event) => {
    const reply = JSON.parse(String(event.data)) as Reply
    if (reply.id === undefined) return
    pending.get(reply.id)?.(reply)
    pending.delete(reply.id)
  })
  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const id = nextID++
    return new Promise((resolve, reject) => {
      pending.set(id, (reply) => {
        if (reply.error) reject(new Error(reply.error.message))
        else resolve(reply.result)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  try {
    await send("Runtime.enable")
    await send("Page.enable")
    await send("Emulation.setDeviceMetricsOverride", {
      width: scenario.width,
      height: scenario.height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await send("Page.navigate", { url: `file://${join(WORK, "harness.html")}?${scenario.url}` })
    const deadline = Date.now() + Math.min(30_000, attemptMs)
    let value: string | undefined
    while (Date.now() < deadline) {
      const result = await send("Runtime.evaluate", {
        expression: "document.body && document.body.dataset.check",
        returnByValue: true,
      })
      value = result?.result?.value
      if (typeof value === "string" && value) break
      await Bun.sleep(100)
    }
    if (!value) {
      const text = await send("Runtime.evaluate", {
        expression: "document.body.innerText.slice(0, 160)",
        returnByValue: true,
      })
      throw new Error(`no data-check: ${text?.result?.value ?? ""}`)
    }
    if (scenario.shot !== undefined && screenshotDir) {
      await Bun.sleep(250)
      const shot = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      })
      mkdirSync(screenshotDir, { recursive: true })
      const prefix = process.env.ORCA_GUI_SHOT_PREFIX ?? "shot"
      await Bun.write(
        join(screenshotDir, `${prefix}-${scenario.shot}.png`),
        Buffer.from(String(shot.data), "base64"),
      )
    }
    return JSON.parse(value) as Record<string, unknown>
  } finally {
    socket.close()
    await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined)
  }
}

type Check = Record<string, unknown>

/**
 * The expanded All segment must be the same component as the single-mission
 * view: same rail x, node size, worker bar and text column.
 */
function singleReferenceProblems(results: Map<string, Check>): string[] {
  const single = results.get("all fix single reference 640x800")?.single as
    | {
        missionID: string
        rails: Array<{ lane: string; x: number }>
        labelLeft: number | null
        nodeSize: number | null
        barLeft: number | null
        barWidth: number | null
      }
    | null
    | undefined
  const view = results.get("all fix expanded reference 640x800")?.view as
    | ViewCheck
    | null
    | undefined
  if (!single) return ["single view reference: no single-view measurement"]
  if (!view) return ["single view reference: no expanded All-view measurement"]
  if (single.rails.length < 3) {
    return [`single view reference: only ${single.rails.length} rails measured`]
  }
  if (single.labelLeft === null) return ["single view reference: no text column measured"]
  if (single.nodeSize === null) return ["single view reference: no event node measured"]
  if (single.barLeft === null || single.barWidth === null) {
    return ["single view reference: no worker bar measured"]
  }
  const segment = view.segments.find(
    (entry) => entry.expanded && entry.id === single.missionID,
  )
  if (!segment) {
    return [`single view reference: mission ${single.missionID} is not expanded in All`]
  }
  if (segment.bars.length === 0) return ["single view reference: All segment has no worker bars"]
  if (segment.arrows.length === 0) return ["single view reference: All segment has no wake arrows"]
  const found: string[] = []
  const tol = 0.5
  for (const rail of single.rails) {
    const mine =
      rail.lane === "main"
        ? view.mainRail
        : rail.lane === "workers"
          ? view.workersRail
          : segment.coordinatorRail
    if (!mine) {
      found.push(`all-view: expanded reference is missing the ${rail.lane} rail`)
      continue
    }
    if (Math.abs(mine.centerX - rail.x) > tol) {
      found.push(
        `all-view: expanded ${rail.lane} rail x ${mine.centerX.toFixed(2)} != single view ${rail.x.toFixed(2)}`,
      )
    }
  }
  const label = segment.text.metas[0]?.left
  if (single.labelLeft !== null && label !== undefined && Math.abs(label - single.labelLeft) > tol) {
    found.push(
      `all-view: expanded text x ${label.toFixed(2)} != single view ${single.labelLeft.toFixed(2)}`,
    )
  }
  if (
    single.nodeSize !== null &&
    segment.nodeSize !== null &&
    Math.abs(segment.nodeSize - single.nodeSize) > tol
  ) {
    found.push(
      `all-view: expanded node ${segment.nodeSize.toFixed(2)} != single view ${single.nodeSize.toFixed(2)}`,
    )
  }
  const bar = segment.bars[0]
  if (
    bar &&
    single.barLeft !== null &&
    single.barWidth !== null &&
    (Math.abs(bar.left - single.barLeft) > tol || Math.abs(bar.width - single.barWidth) > tol)
  ) {
    found.push(
      `all-view: expanded worker bar ${bar.left.toFixed(2)}/${bar.width.toFixed(2)} != single view ${single.barLeft.toFixed(2)}/${single.barWidth.toFixed(2)}`,
    )
  }
  return found
}


type Box = {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
  centerX: number
  centerY: number
}
type ViewCheck = {
  width: number
  scrollWidth: number
  headers: Array<{ lane: string; label: string; text: string; x: number }>
  mainRail: Box | null
  workersRail: Box | null
  workersTrack: Box | null
  railWrap: Box | null
  nowMarkers: number
  segments: Array<{
    id: string
    lane: number
    state: string
    box: Box
    expanded: boolean
    coordinatorX: number | null
    coordinatorRail: Box | null
    branchDot: Box | null
    finalNode: Box | null
    finalOutcome: string | null
    finalTone: string | null
    finalGlyph: string | null
    finalTitle: string | null
    finalAriaHidden: boolean | null
    finalRole: string | null
    headLabel: string | null
    ariaControls: string | null
    chevronRight: number | null
    events: Array<{ kind: string; y: number; nodeY: number | null; nodeX: number | null }>
    text: { goals: Box[]; metas: Box[]; events: Box[] }
    rails: Array<{ lane: string; x: number }>
    bars: Box[]
    nodeSize: number | null
    connectors: Array<{ kind: string; box: Box }>
    arrows: Box[]
    arrowheads: Array<{ point: number; halfHeight: number }>
    headLeft: number | null
  }>
  toggleLog?: Array<{ phase: string; before: number; after: number }>
  stability?: Array<{ phase: string; x: number }>
  anchor?: Record<string, { before: number; after: number }>
}

/**
 * Programmatic look-and-alignment guards for the All view: every segment reads
 * one shared geometry, the pinned headers sit on the same rails, the main rail
 * is continuous, connectors clear their text, and the toggled head holds still.
 */
function viewProblems(view: ViewCheck): string[] {
  const found: string[] = []
  const tol = 0.5
  const near = (a: number, b: number) => Math.abs(a - b) <= tol
  const headerX = (label: string) => view.headers.find((head) => head.label === label)?.x
  const mainX = headerX("main")
  const workersX = headerX("workers")
  const coordinatorX = (lane: number) => headerX(`coordinator-${lane + 1}`)
  const laneCount = Math.max(0, ...view.segments.map((segment) => segment.lane)) + 1
  const mainHeads = view.headers.filter((head) => head.lane === "main")
  const workerHeads = view.headers.filter((head) => head.lane === "workers")
  const coordinatorHeads = view.headers.filter((head) => head.lane === "coordinator")
  if (mainHeads.length !== 1) found.push(`all-view: ${mainHeads.length} main headers, expected 1`)
  if (workerHeads.length !== 1) {
    found.push(`all-view: ${workerHeads.length} workers headers, expected 1`)
  }
  if (coordinatorHeads.length !== laneCount) {
    found.push(
      `all-view: ${coordinatorHeads.length} coordinator headers, expected ${laneCount}`,
    )
  }
  if (view.headers.length !== laneCount + 2) {
    found.push(
      `all-view: ${view.headers.length} lane headers, expected ${laneCount + 2}`,
    )
  }
  for (let lane = 0; lane < laneCount; lane += 1) {
    const head = view.headers.find((entry) => entry.label === `coordinator-${lane + 1}`)
    const expected = laneCount > 1 ? `C${lane + 1}` : "C"
    if (head && head.text !== expected) {
      found.push(`all-view: coordinator chip '${head.text}' != '${expected}'`)
    }
  }
  if (view.nowMarkers !== 1) {
    found.push(`all-view: ${view.nowMarkers} now markers, expected exactly 1`)
  }
  const collapsedSegments = view.segments.filter((segment) => !segment.expanded)
  if (collapsedSegments.length === 0) found.push("all-view: no collapsed segments measured")
  const collapsedNodes = collapsedSegments.filter((segment) => segment.finalNode != null)
  if (collapsedNodes.length !== collapsedSegments.length) {
    found.push(
      `all-view: ${collapsedNodes.length}/${collapsedSegments.length} collapsed nodes measured`,
    )
  }
  if (mainX === undefined) found.push("all-view: main lane header missing")
  if (workersX === undefined) found.push("all-view: workers lane header missing")
  if (view.scrollWidth > view.width + 1) {
    found.push(`all-view: horizontal overflow ${view.scrollWidth} > ${view.width}`)
  }
  if (mainX !== undefined) {
    if (!view.mainRail) found.push("all-view: main rail missing")
    else {
      if (!near(view.mainRail.centerX, mainX)) {
        found.push(
          `all-view: main rail x ${view.mainRail.centerX.toFixed(2)} != header ${mainX.toFixed(2)}`,
        )
      }
      if (!view.railWrap || !near(view.mainRail.top, view.railWrap.top) || !near(view.mainRail.bottom, view.railWrap.bottom)) {
        found.push("all-view: main rail does not span the whole list")
      }
    }
  }
  if (workersX !== undefined) {
    if (!view.workersRail) found.push("all-view: workers rail missing")
    else if (!near(view.workersRail.centerX, workersX)) {
      found.push(
        `all-view: workers rail x ${view.workersRail.centerX.toFixed(2)} != header ${workersX.toFixed(2)}`,
      )
    }
  }

  const metas = view.segments.map((segment) => segment.text.metas[0]?.left).filter(
    (value): value is number => value !== undefined,
  )
  const textX = metas[0]
  if (textX === undefined) found.push("all-view: no text column measured")
  else {
    for (const left of metas) {
      if (!near(left, textX)) {
        found.push(`all-view: text column ${left.toFixed(2)} != ${textX.toFixed(2)}`)
      }
    }
  }

  for (const segment of view.segments) {
    const tag = `segment ${segment.id}`
    const meta = segment.text.metas[0]
    if (textX !== undefined && meta && !near(meta.left, textX)) {
      found.push(`${tag}: meta x ${meta.left.toFixed(2)} != ${textX.toFixed(2)}`)
    }
    if (textX !== undefined && segment.headLeft !== null && !near(segment.headLeft, textX)) {
      found.push(`${tag}: head x ${segment.headLeft.toFixed(2)} != text ${textX.toFixed(2)}`)
    }
    if (textX !== undefined) {
      const goal = segment.text.goals[0]
      if (goal && !near(goal.left, textX)) {
        found.push(`${tag}: goal x ${goal.left.toFixed(2)} != text ${textX.toFixed(2)}`)
      }
      for (const event of segment.text.events) {
        if (!near(event.left, textX)) {
          found.push(`${tag}: event text x ${event.left.toFixed(2)} != ${textX.toFixed(2)}`)
        }
      }
    }
    if (segment.headLabel !== null) {
      const stateWord =
        segment.state === "done" ? "Done" : segment.state === "failed" ? "Failed" : null
      if (stateWord !== null && !segment.headLabel.includes(stateWord)) {
        found.push(`${tag}: head label does not name the state '${stateWord}'`)
      }
      const outcomeWord =
        segment.finalOutcome === "verified"
          ? "verified"
          : segment.finalOutcome === "reviewed"
            ? "reviewed"
            : segment.finalOutcome === "unverified"
              ? "unverified"
              : segment.finalOutcome === "failed"
                ? "failed"
                : null
      if (outcomeWord !== null && !segment.headLabel.includes(outcomeWord)) {
        found.push(`${tag}: head label does not name the outcome '${outcomeWord}'`)
      }
      if (laneCount > 1 && !segment.headLabel.includes(`lane ${segment.lane + 1}`)) {
        found.push(`${tag}: head label does not name lane ${segment.lane + 1}`)
      }
    }
    if (!segment.expanded && segment.ariaControls !== null) {
      found.push(`${tag}: collapsed head aria-controls points at a detail that is absent`)
    }
    if (segment.expanded) {
      if (segment.bars.length === 0) found.push(`${tag}: expanded segment has no worker bars`)
      if (segment.arrowheads.length === 0) {
        found.push(`${tag}: expanded segment has no link arrowheads`)
      }
      if (segment.state !== "running" && segment.arrows.length === 0) {
        found.push(`${tag}: expanded segment has no wake-up arrow`)
      }
      const expected = coordinatorX(segment.lane)
      if (expected === undefined) {
        found.push(`${tag}: coordinator lane ${segment.lane + 1} header missing`)
      } else if (!segment.coordinatorRail) {
        found.push(`${tag}: coordinator rail missing`)
      } else {
        if (!near(segment.coordinatorRail.centerX, expected)) {
          found.push(
            `${tag}: coordinator rail x ${segment.coordinatorRail.centerX.toFixed(2)} != header ${expected.toFixed(2)}`,
          )
        }
        const branch = segment.events.find((event) => event.kind === "delegated")
        const final = [...segment.events].reverse().find((event) => event.kind === "final")
        if (branch?.nodeY !== null && branch?.nodeY !== undefined) {
          if (!near(segment.coordinatorRail.top, branch.nodeY)) {
            found.push(
              `${tag}: coordinator rail top ${segment.coordinatorRail.top.toFixed(2)} != delegation ${branch.nodeY.toFixed(2)}`,
            )
          }
        }
        if (final?.nodeY !== null && final?.nodeY !== undefined) {
          if (!near(segment.coordinatorRail.bottom, final.nodeY)) {
            found.push(
              `${tag}: coordinator rail bottom ${segment.coordinatorRail.bottom.toFixed(2)} != final ${final.nodeY.toFixed(2)}`,
            )
          }
        } else if (segment.events.length > 0 && segment.state !== "running") {
          found.push(`${tag}: expanded rail has no final/rejoin event`)
        }
      }
      for (const rail of segment.rails) {
        if (rail.lane === "main" || rail.lane === "workers") {
          found.push(`${tag}: doubled ${rail.lane} rail inside the segment`)
        }
      }
    } else {
      const expected = coordinatorX(segment.lane)
      if (segment.branchDot) {
        if (expected !== undefined && !near(segment.branchDot.centerX, expected)) {
          found.push(
            `${tag}: branch dot x ${segment.branchDot.centerX.toFixed(2)} != header ${expected.toFixed(2)}`,
          )
        }
      } else {
        found.push(`${tag}: collapsed branch marker missing`)
      }
      if (mainX !== undefined) {
        if (!segment.finalNode) found.push(`${tag}: collapsed final node missing`)
        else if (!near(segment.finalNode.centerX, mainX)) {
          found.push(
            `${tag}: final node x ${segment.finalNode.centerX.toFixed(2)} != main ${mainX.toFixed(2)}`,
          )
        }
        if (segment.finalNode && (segment.finalNode.centerY < segment.box.top || segment.finalNode.centerY > segment.box.bottom)) {
          // The node sits inside the row next to its one-line text, never in another row.
          found.push(`${tag}: final node is outside its row`)
        }
      }
      if (Math.abs(segment.box.height - 46) > tol) {
        found.push(`${tag}: collapsed row ${segment.box.height.toFixed(2)}px tall, expected 46`)
      }
      if (segment.finalAriaHidden !== true || segment.finalRole !== null) {
        found.push(
          `${tag}: collapsed outcome node must stay decorative inside aria-hidden (head label carries the outcome)`,
        )
      }
      if (segment.finalTitle === null || segment.finalTitle.length === 0) {
        found.push(`${tag}: collapsed outcome node has no title`)
      }
      const expectedTone: Record<string, string> = {
        verified: "success",
        reviewed: "review",
        unverified: "warning",
        failed: "danger",
      }
      const expectedGlyph: Record<string, string> = {
        verified: "✓",
        reviewed: "◎",
        unverified: "?",
        failed: "×",
      }
      const outcome = segment.finalOutcome ?? ""
      if (outcome in expectedTone) {
        if (segment.finalTone !== expectedTone[outcome]) {
          found.push(`${tag}: outcome ${outcome} tone '${segment.finalTone}' != '${expectedTone[outcome]}'`)
        }
        if (segment.finalGlyph !== expectedGlyph[outcome]) {
          found.push(`${tag}: outcome ${outcome} glyph '${segment.finalGlyph}' != '${expectedGlyph[outcome]}'`)
        }
      }
      if (segment.chevronRight === null) {
        found.push(`${tag}: collapsed finished row has no chevron`)
      }
      if (segment.connectors.length === 0) {
        found.push(`${tag}: collapsed branch has no connector`)
      }
      if (view.workersRail) {
        for (const connector of segment.connectors) {
          if (
            connector.box.left < view.workersRail.centerX - tol &&
            connector.box.right > view.workersRail.centerX + tol
          ) {
            found.push(`${tag}: collapsed connector crosses the workers rail`)
          }
        }
      }
    }

    for (const connector of segment.connectors) {
      if (connector.box.width <= 0 || connector.box.height <= 0) {
        found.push(`${tag}: empty connector ${connector.kind}`)
      }
      for (const text of [...segment.text.goals, ...segment.text.metas, ...segment.text.events]) {
        const overlap =
          connector.box.left < text.right - 0.01 &&
          connector.box.right > text.left + 0.01 &&
          connector.box.top < text.bottom - 0.01 &&
          connector.box.bottom > text.top + 0.01
        if (overlap) found.push(`${tag}: connector ${connector.kind} overlaps text`)
      }
    }
    for (const arrow of segment.arrows) {
      if (arrow.width < 5 || arrow.width > 8.5) {
        found.push(`${tag}: wake arrow width ${arrow.width.toFixed(2)} outside 5..8.5`)
      }
      if (arrow.height < 7 || arrow.height > 10) {
        found.push(`${tag}: wake arrow height ${arrow.height.toFixed(2)} outside 7..10`)
      }
    }
    if (view.workersTrack) {
      for (const bar of segment.bars) {
        if (bar.left < view.workersTrack.left - tol || bar.right > view.workersTrack.right + tol) {
          found.push(`${tag}: worker bar outside the workers track`)
        }
      }
    }
    for (const head of segment.arrowheads) {
      if (head.point < 4 || head.point > 6 || head.halfHeight < 6 || head.halfHeight > 10) {
        found.push(
          `${tag}: link arrowhead ${head.point}x${head.halfHeight} outside the crisp range`,
        )
      }
    }
  }

  const chevrons = view.segments
    .map((segment) => segment.chevronRight)
    .filter((value): value is number => value !== null)
  if (chevrons.length === 0) {
    found.push("all-view: no expand chevrons measured")
  } else {
    const min = Math.min(...chevrons)
    const max = Math.max(...chevrons)
    if (max - min > tol) {
      found.push(`all-view: chevrons not pinned (${min.toFixed(2)}..${max.toFixed(2)})`)
    }
  }
  const outcomes = new Set(
    collapsedSegments
      .map((segment) => segment.finalOutcome)
      .filter((value): value is string => value !== null),
  )
  for (const outcome of ["verified", "reviewed", "unverified", "failed"]) {
    if (!outcomes.has(outcome)) {
      found.push(`all-view: no collapsed '${outcome}' outcome measured`)
    }
  }
  if (view.stability) {
    if (view.stability.length < 2) found.push("all-view: stability probe measured nothing")
    const first = view.stability[0]
    if (!first || first.x <= 0) {
      found.push("all-view: stability probe has no text column")
    } else {
      for (const entry of view.stability) {
        if (!near(entry.x, first.x)) {
          found.push(
            `all-view: text column moved on ${entry.phase} (${first.x.toFixed(2)} -> ${entry.x.toFixed(2)})`,
          )
        }
      }
    }
  }
  for (const [phase, entry] of Object.entries(view.anchor ?? {})) {
    if (!near(entry.after, entry.before)) {
      found.push(
        `all-view: ${phase} from above the viewport moved the visible row ${entry.before.toFixed(2)} -> ${entry.after.toFixed(2)}`,
      )
    }
  }
  for (const toggle of view.toggleLog ?? []) {
    if (Math.abs(toggle.after - toggle.before) > tol) {
      found.push(
        `all-view: ${toggle.phase} moved the head ${toggle.before.toFixed(2)} -> ${toggle.after.toFixed(2)}`,
      )
    }
  }
  return found
}

function problems(scenario: Scenario, data: Check): string[] {
  const found: string[] = []
  const errors = (data.errors as string[] | undefined) ?? []
  if (scenario.expectCrash) {
    const fallback = data.fallbackBefore
    if (typeof fallback !== "string") found.push("crash fallback missing")
    else if (!fallback.includes("fixture render crash")) {
      found.push(`crash fallback did not name the error: ${fallback}`)
    }
    if (data.retryClicked !== true) found.push("Retry control missing")
    if (!errors.some((error) => error.includes("Orca Run panel failed"))) {
      found.push("crash was not logged")
    }
    if (scenario.expectRecovered) {
      if (data.recovered !== true) found.push("panel did not recover after Retry")
      const panelAfter = data.panelRect as { height: number } | null
      if (!panelAfter || panelAfter.height <= 0) found.push("recovered panel is blank")
      if (data.segments !== scenario.expectSegments) {
        found.push(`recovered segments ${String(data.segments)} != ${scenario.expectSegments}`)
      }
      if (data.crashFallback !== null) found.push("crash fallback still shown after Retry")
    }
    return found
  }
  const rawKeys = (data.rawKeys as string[] | undefined) ?? []
  if (rawKeys.length > 0) {
    found.push(`raw i18n key(s) rendered: ${rawKeys.join(", ")}`)
  }
  if (errors.length > 0) found.push(`errors: ${errors.map((error) => error.split("\n")[0]).join(" | ")}`)
  if (data.crashFallback !== null) found.push("crash boundary shown unexpectedly")
  const panel = data.panelRect as { height: number } | null
  if (scenario.singleView) {
    if (!panel || panel.height <= 0) found.push(`panel height ${panel?.height ?? 0}`)
    if (data.allPresent !== false) found.push("single view still shows the All view")
    return found
  }
  const view = data.view as ViewCheck | null
  if (view && view.segments.length > 0) found.push(...viewProblems(view))
  if (scenario.expectProbe === "stability") {
    const log = view?.stability
    if (!log || log.length < 2) {
      found.push("all-view: stability probe produced no measurements")
    } else {
      const phases = new Set(log.map((entry) => entry.phase))
      for (const phase of ["initial", "expand-3workers", "collapse-3workers", "expand-2workers"]) {
        if (!phases.has(phase)) found.push(`all-view: stability probe is missing '${phase}'`)
      }
      if (log.some((entry) => !Number.isFinite(entry.x) || entry.x <= 0)) {
        found.push("all-view: stability probe measured no text column")
      }
    }
  }
  if (scenario.expectProbe === "anchor") {
    const anchor = view?.anchor
    if (!anchor?.expand || !anchor?.collapse) {
      found.push("all-view: anchor probe produced no expand and collapse measurements")
    } else {
      for (const phase of ["expand", "collapse"] as const) {
        const entry = anchor[phase]!
        if (!Number.isFinite(entry.before) || !Number.isFinite(entry.after) || entry.before <= 0) {
          found.push(`all-view: anchor probe '${phase}' measured no visible row`)
        }
      }
    }
  }
  if (!panel || panel.height <= 0) found.push(`panel height ${panel?.height ?? 0}`)
  const region = data.regionRect as { height: number } | null
  if (!region || region.height <= 0) found.push(`timeline region height ${region?.height ?? 0}`)
  if (scenario.expectBottom) {
    const scroll = data.regionScroll as
      | { top: number; height: number; client: number }
      | null
    const gap = scroll ? scroll.height - scroll.top - scroll.client : Number.NaN
    if (!scroll || !Number.isFinite(gap) || gap > 24) {
      found.push(`view not at the bottom after auto-follow (gap ${Number.isFinite(gap) ? gap.toFixed(1) : "?"})`)
    }
  }
  if (data.segments !== scenario.expectSegments) {
    found.push(`segments ${String(data.segments)} != ${scenario.expectSegments}`)
  }
  if ((data.visibleSegments as number) < 1) found.push("no visible segment")
  if (scenario.expectRails && (data.rails as number) < 1) found.push("expanded rails missing")
  if (scenario.expectRailsWhileActive) {
    const mid = data.midChecks as
      | { railsWhileActive: number; detailCallsWhileActive: number }
      | undefined
    if (!mid || mid.railsWhileActive < 1) {
      found.push(`running mission rails missing while active (${mid?.railsWhileActive ?? 0})`)
    }
    if (!mid || mid.detailCallsWhileActive < 1) {
      found.push("running mission detail never fetched")
    }
  }
  if (scenario.expectFirstPaint) {
    const paint = data.firstPaint as
      | { panelHeight: number; segments: number }
      | undefined
    if (!paint || paint.panelHeight <= 0) {
      found.push(`first paint panel height ${paint?.panelHeight ?? 0}`)
    }
    if (!paint || paint.segments !== scenario.expectSegments) {
      found.push(`first paint segments ${String(paint?.segments ?? 0)} != ${scenario.expectSegments}`)
    }
  }
  if (scenario.expectDetailCalls !== undefined && (data.detailCalls as number) < scenario.expectDetailCalls) {
    found.push(`detail calls ${String(data.detailCalls)} < ${scenario.expectDetailCalls}`)
  }
  if (scenario.exactDetailCalls !== undefined && data.detailCalls !== scenario.exactDetailCalls) {
    found.push(`detail calls ${String(data.detailCalls)} != ${scenario.exactDetailCalls}`)
  }
  if (scenario.expectCache) {
    const cache = data.cacheChecks as
      | { expand: boolean; collapse: boolean; reexpand: boolean; callsAfterFirst: number; callsAfterReexpand: number }
      | undefined
    if (!cache?.expand) found.push("cached detail: first expand showed no rails")
    if (!cache?.collapse) found.push("cached detail: collapse left rails")
    if (!cache?.reexpand) found.push("cached detail: re-expand showed no rails")
    if (cache && cache.callsAfterFirst !== cache.callsAfterReexpand) {
      found.push(
        `cached detail: re-expand read the detail again (${cache.callsAfterFirst} -> ${cache.callsAfterReexpand})`,
      )
    }
  }
  return found
}

if (scenarios.length === 0) {
  console.error("no scenarios matched ORCA_GUI_ONLY; 0 scenarios executed")
  process.exit(1)
}

let failed = false
let executed = 0
const results = new Map<string, Check>()
const overallDeadline = Date.now() + OVERALL_TIMEOUT_MS
try {
  await withTimeout(
    "chromium startup",
    Math.max(5_000, overallDeadline - Date.now()),
    waitForVersion,
  )
  for (const scenario of scenarios) {
    const remaining = overallDeadline - Date.now()
    if (remaining <= 0) {
      failed = true
      console.error(
        `FAIL overall deadline ${OVERALL_TIMEOUT_MS}ms reached before scenario: ${scenario.name}`,
      )
      break
    }
    let data: Check
    try {
      data = await withTimeout(
        `scenario '${scenario.name}'`,
        Math.min(SCENARIO_TIMEOUT_MS, remaining),
        () => runScenario(scenario, remaining),
      )
    } catch (error) {
      failed = true
      executed += 1
      const message = error instanceof Error ? error.message : String(error)
      console.log(`FAIL ${scenario.name.padEnd(34)} :: ${message}`)
      console.error(`scenario failed: ${scenario.name}: ${message}`)
      // Stop here: the browser is killed below and a wedged page tells us
      // nothing about the scenarios after it.
      break
    }
    executed += 1
    results.set(scenario.name, data)
    if (process.env.ORCA_GUI_DUMP === "1") {
      console.log(JSON.stringify({ scenario: scenario.name, ...data }, null, 2))
    }
    const found = problems(scenario, data)
    const ok = found.length === 0
    failed ||= !ok
    console.log(
      `${ok ? "OK  " : "FAIL"} ${scenario.name.padEnd(34)} ` +
        `panel ${(data.panelRect as { height: number } | null)?.height ?? 0} ` +
        `region ${(data.regionRect as { height: number } | null)?.height ?? 0} ` +
        `segments ${String(data.segments)} visible ${String(data.visibleSegments)} ` +
        `rails ${String(data.rails)} steps ${(data.steps as string[] | undefined)?.join(",") ?? ""}` +
        (ok ? "" : ` :: ${found.join("; ")}`),
    )
  }
  const referenceAvailable =
    scenarios.some((scenario) => scenario.name === "all fix single reference 640x800") &&
    scenarios.some((scenario) => scenario.name === "all fix expanded reference 640x800")
  const reference = shotsOnly || !referenceAvailable ? [] : singleReferenceProblems(results)
  if (reference.length > 0) {
    failed = true
    console.log(`FAIL single view reference parity          :: ${reference.join("; ")}`)
  } else if (results.has("all fix single reference 640x800")) {
    console.log("OK   single view reference parity")
  }
} catch (error) {
  failed = true
  console.error(`gui panel check failed: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  killBrowser()
  await Promise.race([chromiumProcess.exited, Bun.sleep(2_000)])
  rmSync(PROFILE, { recursive: true, force: true })
}
console.log(`executed ${executed} scenarios`)
process.exit(failed ? 1 : 0)
