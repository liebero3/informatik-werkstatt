/**
 * Pure Zone-3 embed helpers.
 * Strictly decoupled from Zone-1 grader, auth, cockpit, and exam code.
 */

export const EMBED_STAGE_DEMO_PARAMS = [
  "turtle",
  "grid",
  "sprite",
  "plot",
] as const;

export type EmbedStageDemoParam = (typeof EMBED_STAGE_DEMO_PARAMS)[number];

export type EmbedStageDemoId = "koch" | "grid-maze" | "sprite-2d" | "plot-demo";

const EMBED_STAGE_DEMO_MAP: Readonly<Record<EmbedStageDemoParam, EmbedStageDemoId>> = {
  turtle: "koch",
  grid: "grid-maze",
  sprite: "sprite-2d",
  plot: "plot-demo",
};

/**
 * Validates the `/e/stage?demo=...` query parameter against the strict allowlist
 * (`turtle`, `grid`, `sprite`, `plot`) and maps it to a `<StageViewport>` demo ID.
 * Falls back safely to `"koch"` (Turtle) for missing or unrecognized values.
 */
export function resolveEmbedStageDemo(
  rawDemo: string | null | undefined,
): EmbedStageDemoId {
  const normalized = (rawDemo ?? "").trim().toLowerCase();
  if (
    normalized === "turtle" ||
    normalized === "grid" ||
    normalized === "sprite" ||
    normalized === "plot"
  ) {
    return EMBED_STAGE_DEMO_MAP[normalized];
  }
  return "koch";
}
