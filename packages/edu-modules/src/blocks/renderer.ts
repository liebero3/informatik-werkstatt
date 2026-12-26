/**
 * Read-only view of a block program (`@oide/edu-modules/blocks/renderer`), e.g. for the
 * classroom beamer. Contains no editor and never runs a program. Needs
 * `@oide/edu-modules/blocks/blocks.css`.
 */
export { BlockTreeView, type BlockTreeViewProps } from "./BlockTreeView.js";
export { openBlockProgram, type OpenedBlockProgram } from "./program-source.js";
