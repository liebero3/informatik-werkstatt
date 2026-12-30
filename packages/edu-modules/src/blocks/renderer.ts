/**
 * Lightweight, strictly read-only blocks renderer (`@oide/edu-modules/blocks/renderer`).
 * Safe for Zone 2 (`/beamer`, Cockpit preview, SpeedGrader): zero VM, zero editor chrome,
 * zero `@oide/stage` engine imports, zero code execution.
 */
export {
  BlocksReadOnlyRenderer,
  type BlocksReadOnlyRendererProps,
  type BlocksRendererFontScale,
} from "./BlocksRenderer.js";
