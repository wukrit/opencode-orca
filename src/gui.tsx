// Disabled: the ./gui-experimental export was removed. Re-enable by restoring that export in package.json and running bun run build:gui.
import { MenuItem, Panel, Plugin, Style, type PanelTab } from "@opencode/plugin/gui"
import { RunPanel } from "./gui/panel.tsx"
import panelCSS from "./gui/panel.css?inline"

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Orca Run",
      "menu.open": "Orca Run",
      "empty.title": "No subagents yet",
      "empty.body": "Dispatch work and each subagent appears here.",
      "subagents.one": "{{count}} subagent",
      "subagents.other": "{{count}} subagents",
      needsInput: "Needs input",
      running: "Running",
      "running.empty": "No subagents running.",
      recent: "Recent",
      "recent.empty": "No recent subagents.",
      "queued.one": "{{count}} queued",
      "queued.other": "{{count}} queued",
      "status.loading": "Loading subagents",
      retry: "Retry",
      details: "Details",
      "diagnostics.hint": "Troubleshooting for this session.",
      openChild: "Open child session",
      childUnavailable: "Child session unavailable",
      modelUnknown: "Model unknown",
      tokensUnknown: "Tokens unknown",
      tokensDefinition:
        "Total tokens for this child session: input, output, reasoning, cache reads and cache writes.",
      doctor: "Run doctor",
      copyDiagnostics: "Copy diagnostics",
      doctorOk: "All doctor checks passed.",
      doctorUnhealthy: "Doctor found problems.",
      doctorError: "Doctor check failed.",
      diagnosticsCopied: "Diagnostics copied.",
      diagnosticsDisabled: "Diagnostics are disabled.",
      diagnosticsExportError: "Could not export diagnostics.",
      diagnosticsCopyError: "Could not copy diagnostics.",
    },
  },
  setup(ctx) {
    // The panel's CSS is inlined into the single CJS bundle by vite and added while the plugin runs.
    ctx.add(Style, panelCSS)
    // One stable tab object: the host caches the trigger from it across sessions.
    const runTab: PanelTab = {
      id: "run",
      get title() {
        return ctx.t("panel.title")
      },
      closable: "compact",
    }

    ctx.add(Panel, {
      id: "run",
      region: "side",
      width: "narrow",
      mobile: {
        get title() {
          return ctx.t("panel.title")
        },
        order: 40,
        kind: "tab",
        icon: "sessions-stack",
      },
      list: (input) => (input.open.includes("run") ? [runTab] : []),
      render: (props) => <RunPanel session={props.session} />,
    })

    ctx.add(MenuItem, {
      menu: "session.panel",
      id: "run",
      get title() {
        return ctx.t("menu.open")
      },
      icon: "sessions-stack",
      run() {
        const session = ctx.sessions.current()
        if (!session) return
        ctx.layout.open("orca:run", session)
      },
    })
  },
})
