import type { ModuleKind } from "@oide/contracts";

/** Modules in which several people can type at once. In the others, helpers watch instead. */
export const COLLAB_SUPPORTED_MODULES: ReadonlySet<ModuleKind> = new Set([
  "java",
  "python",
  "sql",
]);
