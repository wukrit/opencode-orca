/**
 * The mission timeline contract the Orca RPC returns for one main session.
 *
 * These are the backend's own exported types, re-exported type-only so the GUI
 * bundle never imports the mission reader, the ledger or any other server
 * module. Optional means unknown: a missing key is never rendered as a zero.
 */

export type {
  MissionTimeline,
  MissionsOutput,
  TimelineDecision,
  TimelineNotice,
  TimelineOrder,
  TimelineRun,
  TimelineStage,
  TimelineTotals,
  TimelineUsage,
} from "../orca/timeline.ts"
