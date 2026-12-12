/**
 * CST-based Java identifier anonymizer for post-exam bug-report declassification.
 *
 * Strips all comments while preserving whitespace/layout and Java keywords,
 * and deterministically renames user identifiers to `C0`/`C1` (types),
 * `m0`/`m1` (methods), and `v0`/`v1` (variables/fields/other identifiers).
 */

import {
  isGreenNode,
  SyntaxKind,
  type GreenNode,
} from "./cst.js";
import type { GreenToken, TriviaPiece } from "./lexer.js";
import { parseJava, type ParseOptions } from "./parser.js";
import { TokenKind } from "./token-kind.js";

function isCommentTrivia(kind: TokenKind): boolean {
  return (
    kind === TokenKind.LineComment ||
    kind === TokenKind.BlockComment ||
    kind === TokenKind.JavadocComment
  );
}

function formatNonCommentTrivia(trivia: readonly TriviaPiece[]): string {
  let out = "";
  for (let i = 0; i < trivia.length; i++) {
    const piece = trivia[i]!;
    if (!isCommentTrivia(piece.kind)) {
      out += piece.text;
    }
  }
  return out;
}

interface AnonymizerState {
  readonly mapping: Map<string, string>;
  readonly contextualKeywordTokens: Set<GreenToken>;
  classCounter: number;
  methodCounter: number;
  varCounter: number;
}

function registerName(
  state: AnonymizerState,
  original: string,
  prefix: "C" | "m" | "v",
): string {
  const existing = state.mapping.get(original);
  if (existing !== undefined) return existing;

  let renamed: string;
  if (prefix === "C") {
    renamed = `C${state.classCounter++}`;
  } else if (prefix === "m") {
    renamed = `m${state.methodCounter++}`;
  } else {
    renamed = `v${state.varCounter++}`;
  }
  state.mapping.set(original, renamed);
  return renamed;
}

/** First pass: collect declared type/method names and mark contextual keyword tokens. */
function collectDeclarations(node: GreenNode, state: AnonymizerState): void {
  const children = node.children;

  switch (node.kind) {
    case SyntaxKind.ClassDecl:
    case SyntaxKind.InterfaceDecl:
    case SyntaxKind.EnumDecl: {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (!isGreenNode(child)) {
          if (child.kind === TokenKind.Identifier) {
            if (child.text === "permits") {
              state.contextualKeywordTokens.add(child);
            } else {
              registerName(state, child.text, "C");
            }
          }
        }
      }
      break;
    }

    case SyntaxKind.RecordDecl: {
      let seenRecordKw = false;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (!isGreenNode(child) && child.kind === TokenKind.Identifier) {
          if (!seenRecordKw && child.text === "record") {
            seenRecordKw = true;
            state.contextualKeywordTokens.add(child);
          } else {
            registerName(state, child.text, "C");
          }
        }
      }
      break;
    }

    case SyntaxKind.ModifierList: {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (
          !isGreenNode(child) &&
          child.kind === TokenKind.Identifier &&
          (child.text === "sealed" || child.text === "non")
        ) {
          state.contextualKeywordTokens.add(child);
        }
      }
      break;
    }

    case SyntaxKind.YieldStmt: {
      const first = children[0];
      if (first !== undefined && !isGreenNode(first) && first.text === "yield") {
        state.contextualKeywordTokens.add(first);
      }
      break;
    }

    case SyntaxKind.SwitchLabel: {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (!isGreenNode(child) && child.kind === TokenKind.Identifier && child.text === "when") {
          state.contextualKeywordTokens.add(child);
        }
      }
      break;
    }

    case SyntaxKind.TypeReference: {
      // Preserve `var` in local variable / enhanced-for / lambda parameter type position
      if (children.length === 1) {
        const only = children[0]!;
        if (!isGreenNode(only) && only.kind === TokenKind.Identifier && only.text === "var") {
          state.contextualKeywordTokens.add(only);
        }
      }
      break;
    }

    case SyntaxKind.MethodDecl: {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (!isGreenNode(child) && child.kind === TokenKind.Identifier) {
          registerName(state, child.text, "m");
          break;
        }
      }
      break;
    }

    case SyntaxKind.TypeParameter: {
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (!isGreenNode(child) && child.kind === TokenKind.Identifier) {
          registerName(state, child.text, "C");
          break;
        }
      }
      break;
    }

    default:
      break;
  }

  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (isGreenNode(child)) {
      collectDeclarations(child, state);
    }
  }
}

function emitAnonymized(node: GreenNode, state: AnonymizerState, parts: string[]): void {
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (isGreenNode(child)) {
      emitAnonymized(child, state, parts);
    } else {
      parts.push(formatNonCommentTrivia(child.leadingTrivia));
      if (child.kind === TokenKind.Identifier && !state.contextualKeywordTokens.has(child)) {
        parts.push(registerName(state, child.text, "v"));
      } else if (child.text.length > 0) {
        parts.push(child.text);
      }
      parts.push(formatNonCommentTrivia(child.trailingTrivia));
    }
  }
}

/**
 * Anonymize a Java source string via its lossless CST:
 * - Strips all comments (`//`, `/* ... *\/`, `/** ... *\/`).
 * - Preserves Java keywords, contextual keywords in keyword positions, operators, and layout.
 * - Deterministically renames user identifiers to `C0`.. (types), `m0`.. (methods), `v0`.. (variables).
 */
export function anonymizeCstSource(source: string, options?: ParseOptions): string {
  const parsed = parseJava(source, options);
  const state: AnonymizerState = {
    mapping: new Map(),
    contextualKeywordTokens: new Set(),
    classCounter: 0,
    methodCounter: 0,
    varCounter: 0,
  };

  collectDeclarations(parsed.greenRoot, state);
  const parts: string[] = [];
  emitAnonymized(parsed.greenRoot, state, parts);
  return parts.join("");
}
