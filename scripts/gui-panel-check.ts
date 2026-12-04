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
 *
 * Requires Chromium. Set ORCA_CHROMIUM to its path; otherwise the usual Linux
 * locations are tried. Without a browser the local run prints "skipped" and
 * exits 0; with CI or ORCA_REQUIRE_BROWSER=1 it exits non-zero instead. It uses
 * ~/.cache/orca-gui-panel-check for its temporary Vite project and browser
 * profile, and leaves no process behind.
 *
 * Set ORCA_GUI_PANEL_ROOT to another checkout (for example a pristine 0fdffe6
 * extracted under ~/.cache) to run the same scenarios against that panel. Set
 * ORCA_GUI_ONLY to a scenario-name substring to run a subset.
 *
 * Usage: bun scripts/gui-panel-check.ts
 */

import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PANEL_ROOT = resolve(process.env.ORCA_GUI_PANEL_ROOT ?? ROOT)
const WORK = join(homedir(), ".cache", "orca-gui-panel-check")
const PORT = 9345
const PROFILE = join(WORK, "profile")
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

const messages: Record<string, string> = {
  "panel.title": "Orca Run",
  "status.loading": "Loading missions",
  retry: "Retry",
  "empty.title": "No missions yet",
  "empty.body": "Delegate a mission.",
  "missions.title": "Missions",
  "state.running": "Running",
  "state.needsDecision": "Needs decision",
  "state.done": "Done",
  "state.failed": "Failed",
  "state.stalled": "Stalled",
  "status.queued": "Queued",
  "status.running": "Running",
  "status.returned": "Unverified",
  "status.verifying": "Verifying",
  "status.verified": "Verified",
  "status.reviewed": "Reviewed",
  "status.report": "Report",
  "status.reportHint": "Report awaiting review",
  "status.failed": "Failed",
  "status.needsInput": "Needs input",
  "status.stale": "Stale",
  "event.delegated": "Delegated to coordinator",
  "event.returned": "Returned",
  "event.verify": "Verify",
  "event.fanout": "Read-only fan-out",
  "event.fanoutShort": "Fan-out",
  "event.decisionAsked": "Decision asked",
  "event.decisionAnswered": "Decision answered",
  "event.resumed": "Resumed",
  "event.stalled": "Stalled",
  "event.failed": "Failed",
  "event.final": "Final report",
  "verdict.verified": "verified",
  "verdict.unverified": "unverified",
  "verdict.failed": "failed",
  "verdict.reviewed": "reviewed",
  "verdict.unknown": "no verdict",
  "cost.coordinator": "Coordinator",
  "cost.estimatedLong": "estimated",
  "cost.listPrice": "estimated (list price)",
  "cost.unknownValue": "unknown",
  "cost.workersOnly": "workers only",
  "cost.inclCoordinator": "incl. coordinator",
  "cost.partial": "partial",
  "cost.unknown": "cost unknown",
  "cost.someUnknown": "some unknown",
  "cost.approx": "~{{value}}",
  "cost.estimated": "est.",
  "lane.main": "Main",
  "lane.coordinator": "Coordinator",
  "lane.workers": "Workers",
  openCoordinator: "Open coordinator session",
  openChild: "Open child session",
  "session.unavailable": "Session unavailable",
  "worker.agent": "Agent",
  "worker.status": "Status",
  "tokens.in": "in",
  "tokens.out": "out",
  "tokens.reasoning": "reasoning",
  "tokens.cached": "cached",
  "tokens.cacheWrite": "cache write",
  "tokens.unknown": "tokens unknown",
  waiting: "waiting",
  "waiting.onWorkers": "waiting on workers",
  "waiting.hint": "Inferred from the gap between recorded events.",
  now: "now",
  "timeline.events": "Mission events",
  "timeline.notes": "Waits and now marker",
  "hint.decisions": "Older decisions hidden",
  "hint.orders": "Older workers hidden",
  "hint.runs": "Older runs hidden",
  "hint.missions": "Older missions hidden",
  "hint.partial": "View may be incomplete",
  "hint.events.one": "{{count}} event hidden",
  "hint.events.other": "{{count}} events hidden",
  "role.builder": "builder",
  "role.reviewer": "reviewer",
  "role.general": "general",
  "role.worker": "worker",
  "role.researcher": "researcher",
  "dispatch.role.one": "{{count}} {{role}} dispatched",
  "dispatch.role.other": "{{count}} {{role}}s dispatched",
  "dispatch.mixed.one": "{{count}} worker dispatched",
  "dispatch.mixed.other": "{{count}} workers dispatched",
  "worktree.aria": "Worktree {{branch}} at {{path}}",
  "worktree.ahead.one": "{{count}} ahead",
  "worktree.ahead.other": "{{count}} ahead",
  "worktree.uncommitted": "uncommitted",
}

function translate(key: string, params: Record<string, string | number | boolean> = {}): string {
  const template = messages[key] ?? key
  return template.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name: string) => String(params[name] ?? ""))
}

const plugin = {
  t: translate,
  plural(key: string, count: number, params: Record<string, string | number | boolean> = {}) {
    const category = \`\${key}.\${count === 1 ? "one" : "other"}\`
    if (messages[category] === undefined && messages[key] === undefined) return key
    return translate(category, { ...params, count })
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
const SESSION = "ses_harness"
const now = REAL_NOW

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
  fixture === "active" ? activeSummaries() : realSparseSummaries()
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

async function run() {
  await sleep(120)
  firstPaint.panelHeight = document.querySelector(".orca-run")?.getBoundingClientRect().height ?? 0
  firstPaint.segments = document.querySelectorAll(".orca-all-segment").length
  firstPaint.rails = document.querySelectorAll(".orca-all-rails").length
  steps.push(\`first:\${firstPaint.panelHeight}:\${firstPaint.segments}:\${firstPaint.rails}\`)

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
  placeholderTexts: [...document.querySelectorAll(".orca-all-placeholder")].map(
    (element) => element.textContent,
  ),
  detailErrorTexts: [...document.querySelectorAll(".orca-all-stale")].map(
    (element) => element.textContent,
  ),
})
`,
)

const viteBin = join(ROOT, "node_modules", ".bin", "vite")
const build = Bun.spawnSync([viteBin, "build", "--config", join(WORK, "vite.config.ts")], {
  cwd: WORK,
  stdout: "pipe",
  stderr: "pipe",
})
if (build.exitCode !== 0) {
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
  .replace(/<link rel="stylesheet"[^>]*>/, `<style>${css}</style>`)
  .replace(
    /<script type="module"[^>]*src="[^"]*"[^>]*><\/script>/,
    `<script type="module">${js.replace(/<\/script>/g, "<\\/script>")}</script>`,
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

const only = process.env.ORCA_GUI_ONLY
if (only) {
  for (const scenario of [...scenarios]) {
    if (!scenario.name.includes(only)) scenarios.splice(scenarios.indexOf(scenario), 1)
  }
}

const chromiumProcess = Bun.spawn(
  [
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
  ],
  { stdout: "ignore", stderr: "ignore" },
)

async function waitForVersion(): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return
    } catch {}
    await Bun.sleep(100)
  }
  throw new Error("chromium did not start")
}

type Reply = { id: number; result?: { result?: { value?: unknown } }; error?: { message: string } }

async function runScenario(scenario: Scenario): Promise<Record<string, unknown>> {
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })
  const target = (await created.json()) as { id: string; webSocketDebuggerUrl: string }
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve())
    socket.addEventListener("error", () => reject(new Error("websocket error")))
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
    const deadline = Date.now() + 30_000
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
    return JSON.parse(value) as Record<string, unknown>
  } finally {
    socket.close()
    await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`).catch(() => undefined)
  }
}

type Check = Record<string, unknown>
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
  if (errors.length > 0) found.push(`errors: ${errors.map((error) => error.split("\n")[0]).join(" | ")}`)
  if (data.crashFallback !== null) found.push("crash boundary shown unexpectedly")
  const panel = data.panelRect as { height: number } | null
  if (!panel || panel.height <= 0) found.push(`panel height ${panel?.height ?? 0}`)
  const region = data.regionRect as { height: number } | null
  if (!region || region.height <= 0) found.push(`timeline region height ${region?.height ?? 0}`)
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
try {
  await waitForVersion()
  for (const scenario of scenarios) {
    const data = await runScenario(scenario)
    executed += 1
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
} finally {
  chromiumProcess.kill()
  await chromiumProcess.exited
  rmSync(PROFILE, { recursive: true, force: true })
}
console.log(`executed ${executed} scenarios`)
process.exit(failed ? 1 : 0)
