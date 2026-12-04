/**
 * The mission timeline contract the Orca RPC returns for one main session.
 *
 * These are the backend's own exported types, re-exported type-only so the GUI
 * bundle never imports the mission reader, the ledger or any other server
 * module. Optional means unknown: a missing key is never rendered as a zero.
 */

export type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
  MissionsOutput,
  TimelineCoordinator,
  TimelineDecision,
  TimelineNotice,
  TimelineOrder,
  TimelineRun,
  TimelineStage,
  TimelineTotal,
  TimelineTotals,
  TimelineUsage,
  TimelineWorktree,
} from "../orca/timeline.ts"
