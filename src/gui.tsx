import { MenuItem, Panel, Plugin, Style, type PanelTab } from "@opencode/plugin/gui"
import { RunPanel } from "./gui/panel.tsx"
import panelCSS from "./gui/panel.css?inline"

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Orca Run",
      "menu.open": "Orca Run",
      "status.loading": "Loading missions",
      retry: "Retry",
      "empty.title": "No missions yet",
      "empty.body": "Delegate a mission and its main, coordinator and worker lanes appear here.",
      "missions.title": "Missions",
      "missions.truncated": "Older missions are not shown.",
      "mission.aria": "Mission timeline: {{goal}}",
      "lanes.aria": "Lanes: main session, coordinator and workers",
      "timeline.aria": "Mission timeline",
      "lane.main": "Main",
      "lane.coordinator": "Coordinator",
      "lane.workers": "Workers",
      "model.unknown": "unknown",
      "model.mixed": "mixed",
      "model.someUnknown": "some unknown",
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
      "event.wakesMain": "wakes main session",
      "verdict.verified": "verified",
      "verdict.unverified": "unverified",
      "verdict.failed": "failed",
      "verdict.reviewed": "reviewed",
      "verdict.unknown": "no verdict",
      "worktree.aria": "Worktree {{branch}} at {{path}}",
      "worktree.ahead.one": "{{count}} ahead",
      "worktree.ahead.other": "{{count}} ahead",
      "worktree.uncommitted": "uncommitted",
      "cost.coordinator": "Coordinator",
      "cost.estimatedLong": "estimated",
      "cost.listPrice": "estimated (list price)",
      "cost.unknownValue": "unknown",
      "cost.workersOnly": "workers only",
      "cost.inclCoordinator": "incl. coordinator",
      "cost.partial": "partial",
      "role.builder": "builder",
      "role.reviewer": "reviewer",
      "role.general": "general",
      "role.worker": "worker",
      "role.researcher": "researcher",
      "dispatch.role.one": "{{count}} {{role}} dispatched",
      "dispatch.role.other": "{{count}} {{role}}s dispatched",
      "dispatch.mixed.one": "{{count}} worker dispatched",
      "dispatch.mixed.other": "{{count}} workers dispatched",
      "openCoordinator": "Open coordinator session",
      "openChild": "Open child session",
      "session.unavailable": "Session unavailable",
      "worker.agent": "Agent",
      "worker.status": "Status",
      "workers.one": "{{count}} worker",
      "workers.other": "{{count}} workers",
      "workers.detail": "details",
      "workers.overflowHint.one": "{{count}} more worker shares the overflow column.",
      "workers.overflowHint.other": "{{count}} more workers share the overflow column.",
      "tokens.in": "in",
      "tokens.out": "out",
      "tokens.reasoning": "reasoning",
      "tokens.cached": "cached",
      "tokens.cacheWrite": "cache write",
      "tokens.unknown": "tokens unknown",
      "cost.unknown": "cost unknown",
      "cost.someUnknown": "some unknown",
      "cost.approx": "~{{value}}",
      "cost.estimated": "est.",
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
