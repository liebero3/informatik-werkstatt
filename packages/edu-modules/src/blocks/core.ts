/**
 * Headless part of the blocks workshop (`@oide/edu-modules/blocks/core`): runs in plain Node.
 * The grader worker imports it, so nothing in here may touch CSS, the DOM or Preact.
 */
export * from "./ast.js";
export * from "./vm.js";
export * from "./xray.js";
export * from "./examples.js";
export * from "./selection.js";
export * from "./operations.js";
export * from "./block-registry.js";
export * from "./palette-items.js";
export * from "./program-source.js";
export * from "./syntax-labels.js";
export * from "./to-parsons.js";
export * from "./to-python-handoff.js";
