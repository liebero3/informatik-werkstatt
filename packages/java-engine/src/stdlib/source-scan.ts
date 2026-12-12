/**
 * Lexer-backed Java type-declaration & compilation-mode detection (`@oide/java-engine/stdlib`).
 *
 * Uses `@oide/java-engine/syntax`'s `lexJava` so comments (`// class List`) and string
 * literals (`"class Assertions"`) NEVER produce false positives.
 */

import type { CompilationUnitMode } from "../contracts/index.js";
import type { SourceFileInput } from "../semantics/index.js";
import { lexJava, TokenKind } from "../syntax/index.js";

/**
 * Extracts all declared class, interface, enum, and record names from Java source files
 * using the clean-room lexer (immune to comments and string literals).
 */
export function extractDeclaredTypeNames(files: readonly SourceFileInput[]): Set<string> {
  const declared = new Set<string>();
  for (const file of files) {
    const tokens = lexJava(file.source, { uri: file.uri }).tokens;
    for (let i = 0; i + 1 < tokens.length; i++) {
      const tok = tokens[i]!;
      const prev = i > 0 ? tokens[i - 1]! : null;
      const next = tokens[i + 1]!;

      if (
        (tok.kind === TokenKind.ClassKeyword ||
          tok.kind === TokenKind.InterfaceKeyword ||
          tok.kind === TokenKind.EnumKeyword) &&
        prev?.kind !== TokenKind.Dot &&
        next.kind === TokenKind.Identifier
      ) {
        declared.add(next.text);
        continue;
      }

      // Contextual `record Name(...)` / `record Name<T>(...)`
      if (
        tok.kind === TokenKind.Identifier &&
        tok.text === "record" &&
        prev?.kind !== TokenKind.Dot &&
        next.kind === TokenKind.Identifier
      ) {
        const after = i + 2 < tokens.length ? tokens[i + 2]! : null;
        if (after !== null && (after.kind === TokenKind.LParen || after.kind === TokenKind.Lt)) {
          declared.add(next.text);
        }
      }
    }
  }
  return declared;
}

/**
 * Returns `true` if `source` declares any class, interface, enum, or record
 * (ignoring comments and string literals).
 */
export function hasDeclaredTypeInSource(source: string): boolean {
  return extractDeclaredTypeNames([{ uri: "ws:///Scan.java", source }]).size > 0;
}

/**
 * Detects whether a Java source file should be compiled as `"standard"` or JEP-512
 * `"compact_source"` using the clean-room lexer (immune to comments and string literals).
 */
export function detectJavaCompilationMode(source: string): CompilationUnitMode {
  return hasDeclaredTypeInSource(source) ? "standard" : "compact_source";
}
