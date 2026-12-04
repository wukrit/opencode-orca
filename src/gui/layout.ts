/**
 * One place for the Orca Run panel's vertical layout rules.
 *
 * The panel never scrolls as a whole. Its regions are: title, missions list,
 * selected-mission header, worker details and timeline. The missions list fits
 * its content but never exceeds 30% of the panel; the timeline always gets all
 * remaining height and at least 50% of the panel at comfortable heights.
 *
 * The CSS uses container query units (`cqh`) so the browser applies the same
 * rule without a resize observer. These constants and functions mirror it for
 * tests and for the small-height documentation.
 */

/** At and above this height the 30% / 50% rule holds exactly. */
export const COMFORTABLE_HEIGHT_PX = 480
/** Below this height the goal clamps to one line and the budgets tighten. */
export const COMPACT_HEIGHT_PX = 384
/** Below this height the timeline relaxes to a fixed 112px floor. */
export const TIGHT_HEIGHT_PX = 330

/** Missions list cap: "25 to 33%" asked, 30% implemented. */
export const MISSIONS_MAX_FRACTION = 0.3
/** Timeline floor at comfortable heights. */
export const TIMELINE_MIN_FRACTION = 0.5

/** Heading plus two two-line mission rows; the comfortable minimum. */
export const MISSIONS_MIN_PX = 108
/** Tight-height minimum: heading plus two one-line rows (the goal clamps to one line). */
export const MISSIONS_TIGHT_MIN_PX = 80
/** With worker details expanded the list must shrink; heading plus the selected row stays. */
export const MISSIONS_DETAILS_MIN_PX = 64
/** Last-resort minimum below 330px: heading only. */
export const MISSIONS_FLOOR_MIN_PX = 40

/** Fixed height the timeline may fall back to on very short panels. */
export const TIMELINE_FLOOR_PX = 140
export const TIMELINE_TIGHT_FLOOR_PX = 112

/** Expanded worker details cap: keeps title+missions+header+details within 50%. */
export const DETAILS_SHARE_FRACTION = 0.2
export const DETAILS_INSET_PX = 70
export const DETAILS_MAX_PX = 100
export const DETAILS_MIN_PX = 22

/** Distance from the end of the timeline that still counts as "near the end". */
export const SCROLL_END_SLOP_PX = 24

/**
 * Height budget assumed for everything that is not the mission list or the
 * timeline: title, selected-mission header, the collapsed worker-details
 * summary, gaps and padding. The CSS uses the same numbers through
 * `LAYOUT_CSS_VARIABLES`; measurements in the headless harness keep it honest.
 */
export function chromeBudgetPx(height: number): number {
  if (height >= COMPACT_HEIGHT_PX) return 145
  if (height >= TIGHT_HEIGHT_PX) return 156
  return 135
}

/** Minimum missions-list height for a panel of this height. */
export function missionsMinPx(height: number): number {
  if (height >= COMPACT_HEIGHT_PX) return MISSIONS_MIN_PX
  if (height >= TIGHT_HEIGHT_PX) return MISSIONS_TIGHT_MIN_PX
  return MISSIONS_FLOOR_MIN_PX
}

/**
 * The timeline's guaranteed minimum. It is 50% at comfortable heights, then
 * relaxes through 40% / a 140px floor / a 112px floor so the regions above it
 * stay reachable instead of overlapping on very short panels.
 */
export function timelineMinPx(height: number): number {
  if (height >= COMFORTABLE_HEIGHT_PX) return height * TIMELINE_MIN_FRACTION
  if (height >= COMPACT_HEIGHT_PX) return Math.max(150, height * 0.4)
  if (height >= TIGHT_HEIGHT_PX) return TIMELINE_FLOOR_PX
  return TIMELINE_TIGHT_FLOOR_PX
}

/**
 * Missions-list cap: content-sized up to 30% of the panel, shrunk so the fixed
 * chrome and the timeline minimum still fit, but never below its own minimum.
 * The detail head above the timeline shrinks and scrolls, so this budget no
 * longer has to reserve room for expanded details or a long goal.
 */
export function missionsCapPx(height: number): number {
  const available = height - timelineMinPx(height) - chromeBudgetPx(height)
  return Math.max(
    missionsMinPx(height),
    Math.min(height * MISSIONS_MAX_FRACTION, available),
  )
}

/** The expanded worker-details list cap for a panel of this height. */
export function workerDetailsCapPx(height: number): number {
  return Math.max(
    DETAILS_MIN_PX,
    Math.min(DETAILS_MAX_PX, height * DETAILS_SHARE_FRACTION - DETAILS_INSET_PX),
  )
}

/**
 * CSS custom properties for the panel root. The `cqh` expressions mirror the
 * functions above; keeping them here means a change is a one-file change.
 */
export const LAYOUT_CSS_VARIABLES: Readonly<Record<string, string>> = {
  "--orca-missions-min": `${MISSIONS_MIN_PX}px`,
  "--orca-missions-max": "max(108px, min(30cqh, calc(100cqh - 50cqh - 145px)))",
  "--orca-timeline-min": "50cqh",
  "--orca-details-max": "max(22px, min(100px, calc(20cqh - 70px)))",
  "--orca-scroll-slop": `${SCROLL_END_SLOP_PX}px`,
}
