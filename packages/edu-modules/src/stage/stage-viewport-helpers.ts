/**
 * Pure responsive layout helpers for `<StageViewport>` (#130).
 */

export const COMPACT_STAGE_MAX_WIDTH_PX = 520;

/**
 * Returns `true` when the stage container is narrow enough (e.g. 360px embed)
 * that secondary stage tools should collapse into an accessible toggle menu
 * so neither tools nor the time-travel step counter overflow horizontally.
 */
export function isCompactStageWidth(widthPx: number): boolean {
  return Number.isFinite(widthPx) && widthPx > 0 && widthPx <= COMPACT_STAGE_MAX_WIDTH_PX;
}
