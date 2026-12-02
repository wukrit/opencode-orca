import { MenuItem, Panel, Plugin, type PanelTab } from "@opencode/plugin/gui"
import { RunPanel } from "./gui/panel.tsx"

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Run",
      "menu.open": "Open run",
      empty: "No Orca run for this session.",
      orders: "Orders",
      decisions: "Needs input",
      unattributed: "Unattributed changes",
      evidence: "Evidence",
      baseline: "Baseline",
      returnedAt: "Returned at",
      openChild: "Open child",
      changedFiles: "Changed files",
      diff: "Open diff",
      reviewUnavailable: "Review is not available for this session.",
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
