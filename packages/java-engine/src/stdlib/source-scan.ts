/**
 * Type declarations & compilation mode of Java source files (`@oide/java-engine/stdlib`).
 *
 * Asks the parser, so comments (`// class List`) and string literals (`"class Assertions"`) NEVER
 * produce false positives and the answer is the one the analyzer works with.
 */

import type { CompilationUnitMode } from "../contracts/index.js";
import { findDeclaredTypes, type SourceFileInput } from "../semantics/index.js";
import { parseJava } from "../syntax/index.js";

/** Names of all classes, interfaces, enums, and records the files declare, also nested ones. */
export function extractDeclaredTypeNames(
  files: readonly SourceFileInput[],
  compilationMode: CompilationUnitMode = "standard",
): ReadonlySet<string> {
  return new Set(
    files.flatMap(({ uri, source }) =>
      findDeclaredTypes(parseJava(source, { uri, compilationMode }).root).map(({ name }) => name),
    ),
  );
}

/** Returns `true` if `source` declares any class, interface, enum, or record outside of methods. */
export function hasDeclaredTypeInSource(source: string): boolean {
  return extractDeclaredTypeNames([{ uri: "ws:///Scan.java", source }], "compact_source").size > 0;
}

/** Detects whether a Java source file should be compiled as `"standard"` or JEP-512 `"compact_source"`. */
export function detectJavaCompilationMode(source: string): CompilationUnitMode {
  return hasDeclaredTypeInSource(source) ? "standard" : "compact_source";
}
