/**
 * Assert the built GUI bundle is the one the host loads.
 *
 * `vite build` writes one CommonJS file with the panel stylesheet inlined and
 * every dynamic import flattened. This check fails the build when the bundle is
 * missing, empty, split into extra chunks, missing its CSS, or when importing
 * the contract dragged server modules (ledger, missions, pricing) into the GUI.
 */

import { existsSync, readFileSync, statSync } from "node:fs"
import { basename } from "node:path"

const BUNDLE = "dist/gui-experimental.cjs"

function fail(message: string): never {
  console.error(`gui bundle check failed: ${message}`)
  process.exit(1)
}

if (!existsSync(BUNDLE)) {
  fail(`${BUNDLE} is missing; run \`bun run build:gui\` first`)
}
if (!statSync(BUNDLE).isFile()) {
  fail(`${BUNDLE} is not a regular file`)
}

const source = readFileSync(BUNDLE, "utf8")
if (source.trim().length === 0) {
  fail(`${BUNDLE} is empty`)
}

// The panel is mounted with a Style object; its selectors must travel inline.
for (const marker of [
  ".orca-run",
  ".orca-mission",
  ".orca-missions-scroll",
  ".orca-all-region",
  ".orca-crash-retry",
  "--orca-text",
  "--orca-timeline-min",
]) {
  if (!source.includes(marker)) {
    fail(`panel CSS is not inlined (${marker} missing)`)
  }
}

// The panel reads the cheap summary list and one selected detail; the old
// whole-session `missions` call must not come back as the panel's data path.
for (const marker of ["missionList", "missionDetail"]) {
  if (!source.includes(marker)) {
    fail(`panel does not call ${marker}`)
  }
}

// One CommonJS file: no ESM syntax and no relative chunk imports.
if (/^\s*(?:import|export)\s/m.test(source)) {
  fail("bundle still contains ESM syntax")
}
if (/require\(\s*["']\.{1,2}\//.test(source)) {
  fail("bundle imports a relative chunk instead of being one file")
}
if (!/(?:module\.exports|Object\.defineProperties\(exports|exports\.)/.test(source)) {
  fail("bundle is not CommonJS")
}

// The app provides these modules; anything else (or a bundled Solid runtime)
// would load a second instance in the window and can render nothing.
const required = [...source.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(
  (match) => match[1]!,
)
const provided = new Set([
  "@opencode/plugin/gui",
  "solid-js",
  "solid-js/store",
  "solid-js/web",
])
for (const name of required) {
  if (!provided.has(name) && !name.startsWith("node:") && name !== "electron") {
    fail(`bundle requires a module the window does not provide (${name})`)
  }
}
if (source.includes("solid-proxy") || source.includes("createRoot")) {
  fail("bundle contains a second Solid runtime instead of the app's instance")
}

// The GUI suffers types only from the backend. Catch a value import that would
// ship the mission reader, ledger, pricing or RPC instrumentation to the window.
const serverMarkers = [
  "orca/mission/rec/",
  "orca/run/",
  "orca/active/",
  "readMissionsTimeline",
  "MissionStore",
  "resolveCost",
  "loadRates",
  "registerMissions",
]
for (const marker of serverMarkers) {
  if (source.includes(marker)) {
    fail(`server module leaked into the GUI bundle (${marker})`)
  }
}

console.log(`gui bundle ok: ${basename(BUNDLE)} (${source.length} bytes, CSS inlined)`)
