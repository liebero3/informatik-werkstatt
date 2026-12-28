/**
 * Decides which start values of fields may be set before the program starts. Java runs the
 * static initializers of a class when it is first used (JLS §12.4.1). That makes no difference
 * for values like `0`, so only the other classes need the check at every use.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { ClassSymbol, SemanticModel } from "../semantics/index.js";
import { SyntaxKind } from "../syntax/index.js";

/** `cls` has static initializers whose effect depends on when they run. */
export function needsInitializer(cls: ClassSymbol, model: SemanticModel): boolean {
  return (
    (cls.enumConstants ?? []).length > 0 ||
    cls.initializers.some(({ isStatic, code }) => {
      if (!isStatic) return false;
      if (code.kind === "block") return true;
      const isKnown = code.valueNode.kind === SyntaxKind.LiteralExpr || model.constantOf(code.field.uri, code.valueNode) !== null;
      return !isKnown;
    })
  );
}
