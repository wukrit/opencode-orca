import { MenuItem, Panel, Plugin, Style, type PanelTab } from "@opencode/plugin/gui"
import { RunPanel } from "./gui/panel.tsx"
import panelCSS from "./gui/panel.css?inline"

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Run",
      "menu.open": "Open run",
      "empty.title": "No runs yet",
      "empty.body": "Dispatch work and its orders, evidence and decisions appear here.",
      orders: "Orders",
      "orders.empty": "Dispatch work to add the first order.",
      "noOrders": "No orders yet",
      runs: "Runs",
      attention: "Needs attention",
      decision: "Decision",
      recommendation: "Recommendation",
      fail: "Fail",
      pass: "Pass",
      incomplete: "Incomplete",
      "staleDetail": "Tree changed since verification",
      "moreChecks.one": "{{count}} more check in the order below",
      "moreChecks.other": "{{count}} more checks in the order below",
      "files.one": "{{count}} file",
      "files.other": "{{count}} files",
      "checks.one": "{{count}} check",
      "checks.other": "{{count}} checks",
      "status.loading": "Loading run",
      "status.refreshing": "Refreshing",
      retry: "Retry",
      updated: "Updated",
      verdict: "Verdict",
      details: "Details and diagnostics",
      "diagnostics.hint": "Troubleshooting for this session.",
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
