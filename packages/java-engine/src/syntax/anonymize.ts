/**
 * CST-based Java identifier & literal anonymizer for post-exam bug-report declassification.
 *
 * - Fully iterative (explicit stacks, zero JS recursion) so 15,000+ deep chains never overflow.
 * - Strips all comments while preserving whitespace/layout and preventing accidental token merging
 *   when block comments separate word-like tokens (`class/*x*\/Foo` -> `class C0`).
 * - Recognizes contextual keywords by parent-node/child-slot position (never flyweight identity).
 * - Deterministically renames user identifiers to `C0`.. (types), `m0`.. (methods), `v0`.. (variables),
 *   scrubs `StringLiteral` / `TextBlockLiteral` contents (`"s0"`, `"""\ns0\n"""`) to prevent PII leaks,
 *   and preserves standard library `package`/`import` paths (`java.*`, `javax.*`, `nrw.*`, `org.*`, `oide.*`).
 */

import {
  isGreenNode,
  SyntaxKind,
  type GreenChild,
  type GreenNode,
} from "./cst.js";
import type { GreenToken, TriviaPiece } from "./lexer.js";
import { parseJava, type ParseOptions } from "./parser.js";
import { TokenKind } from "./token-kind.js";

const PRESERVED_PACKAGE_ROOTS = new Set<string>(["java", "javax", "nrw", "org", "oide"]);

function isCommentTrivia(kind: TokenKind): boolean {
  return (
    kind === TokenKind.LineComment ||
    kind === TokenKind.BlockComment ||
    kind === TokenKind.JavadocComment
  );
}

function isWordLikeCharCode(ch: number): boolean {
  return (
    (ch >= 0x41 && ch <= 0x5a) || // A-Z
    (ch >= 0x61 && ch <= 0x7a) || // a-z
    (ch >= 0x30 && ch <= 0x39) || // 0-9
    ch === 0x5f || // _
    ch === 0x24 || // $
    ch >= 0x80
  );
}

function appendNonCommentTrivia(
  trivia: readonly TriviaPiece[],
  parts: string[],
): { emittedAny: boolean; strippedComment: boolean } {
  let emittedAny = false;
  let strippedComment = false;
  for (let i = 0; i < trivia.length; i++) {
    const piece = trivia[i]!;
    if (isCommentTrivia(piece.kind)) {
      strippedComment = true;
    } else if (piece.text.length > 0) {
      parts.push(piece.text);
      emittedAny = true;
    }
  }
  return { emittedAny, strippedComment };
}

interface AnonymizerState {
  readonly mapping: Map<string, string>;
  readonly stringMapping: Map<string, string>;
  readonly textBlockMapping: Map<string, string>;
  classCounter: number;
  methodCounter: number;
  varCounter: number;
  stringCounter: number;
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

function scrubStringLiteral(state: AnonymizerState, original: string): string {
  const existing = state.stringMapping.get(original);
  if (existing !== undefined) return existing;
  const scrubbed = `"s${state.stringCounter++}"`;
  state.stringMapping.set(original, scrubbed);
  return scrubbed;
}

function scrubTextBlockLiteral(state: AnonymizerState, original: string): string {
  const existing = state.textBlockMapping.get(original);
  if (existing !== undefined) return existing;
  const scrubbed = `"""\ns${state.stringCounter++}\n"""`;
  state.textBlockMapping.set(original, scrubbed);
  return scrubbed;
}

function isPreservedQualifiedName(node: GreenNode): boolean {
  if (node.kind !== SyntaxKind.QualifiedName) return false;
  const first = node.children[0];
  return (
    first !== undefined &&
    !isGreenNode(first) &&
    first.kind === TokenKind.Identifier &&
    PRESERVED_PACKAGE_ROOTS.has(first.text)
  );
}

/** First pass (iterative): collect declared type and method names. */
function collectDeclarations(root: GreenNode, state: AnonymizerState): void {
  const stack: GreenNode[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const children = node.children;

    switch (node.kind) {
      case SyntaxKind.ClassDecl:
      case SyntaxKind.InterfaceDecl:
      case SyntaxKind.EnumDecl: {
        for (let i = 0; i < children.length; i++) {
          const child = children[i]!;
          if (!isGreenNode(child) && child.kind === TokenKind.Identifier && child.text !== "permits") {
            registerName(state, child.text, "C");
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
            } else {
              registerName(state, child.text, "C");
            }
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

    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (isGreenNode(child)) {
        stack.push(child);
      }
    }
  }
}

interface EmitFrame {
  readonly child: GreenChild;
  readonly preserveIdentifier: boolean;
}

/** Determine whether token `tok` at `index` inside `parent` is a contextual keyword or preserved stdlib path. */
function shouldPreserveTokenInParent(
  parent: GreenNode,
  tok: GreenToken,
  index: number,
  parentPreserveIdentifiers: boolean,
): boolean {
  if (parentPreserveIdentifiers) return true;
  if (tok.kind !== TokenKind.Identifier) return false;

  switch (parent.kind) {
    case SyntaxKind.ClassDecl:
    case SyntaxKind.InterfaceDecl:
    case SyntaxKind.EnumDecl:
      return tok.text === "permits";

    case SyntaxKind.RecordDecl: {
      if (tok.text !== "record") return false;
      // Only the first `Identifier("record")` before the record name is the contextual keyword
      for (let j = 0; j < index; j++) {
        const prev = parent.children[j]!;
        if (!isGreenNode(prev) && prev.kind === TokenKind.Identifier && prev.text === "record") {
          return false;
        }
      }
      return true;
    }

    case SyntaxKind.ModifierList:
      return tok.text === "sealed" || tok.text === "non";

    case SyntaxKind.YieldStmt:
      return index === 0 && tok.text === "yield";

    case SyntaxKind.SwitchLabel:
      return tok.text === "when";

    case SyntaxKind.TypeReference:
      return parent.children.length === 1 && index === 0 && tok.text === "var";

    default:
      return false;
  }
}

/** Second pass (iterative): emit anonymized tokens, scrub strings, preserve layout & prevent token merging. */
function emitAnonymized(root: GreenNode, state: AnonymizerState, parts: string[]): void {
  const stack: EmitFrame[] = [{ child: root, preserveIdentifier: false }];
  let lastTokenEndWordLike = false;
  let hadWhitespaceGap = true;
  let hadStrippedComment = false;

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const current = frame.child;

    if (isGreenNode(current)) {
      const preserveInside =
        frame.preserveIdentifier ||
        ((current.kind === SyntaxKind.PackageDecl || current.kind === SyntaxKind.ImportDecl) &&
          current.children.some((c) => isGreenNode(c) && isPreservedQualifiedName(c)));

      const children = current.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const c = children[i]!;
        if (isGreenNode(c)) {
          stack.push({ child: c, preserveIdentifier: preserveInside });
        } else {
          stack.push({
            child: c,
            preserveIdentifier: shouldPreserveTokenInParent(current, c, i, preserveInside),
          });
        }
      }
      continue;
    }

    // Leading trivia
    const leadInfo = appendNonCommentTrivia(current.leadingTrivia, parts);
    if (leadInfo.emittedAny) {
      hadWhitespaceGap = true;
      hadStrippedComment = false;
    } else if (leadInfo.strippedComment) {
      hadStrippedComment = true;
    }

    // Token body
    let emittedText = current.text;
    if (current.kind === TokenKind.Identifier && !frame.preserveIdentifier) {
      emittedText = registerName(state, current.text, "v");
    } else if (current.kind === TokenKind.StringLiteral) {
      emittedText = scrubStringLiteral(state, current.text);
    } else if (current.kind === TokenKind.TextBlockLiteral) {
      emittedText = scrubTextBlockLiteral(state, current.text);
    }

    if (emittedText.length > 0) {
      const startsWordLike = isWordLikeCharCode(emittedText.charCodeAt(0));
      if (!hadWhitespaceGap && hadStrippedComment && lastTokenEndWordLike && startsWordLike) {
        parts.push(" ");
      }
      parts.push(emittedText);
      lastTokenEndWordLike = isWordLikeCharCode(emittedText.charCodeAt(emittedText.length - 1));
      hadWhitespaceGap = false;
      hadStrippedComment = false;
    }

    // Trailing trivia
    const trailInfo = appendNonCommentTrivia(current.trailingTrivia, parts);
    if (trailInfo.emittedAny) {
      hadWhitespaceGap = true;
      hadStrippedComment = false;
    } else if (trailInfo.strippedComment) {
      hadStrippedComment = true;
    }
  }
}

/**
 * Anonymize a Java source string via its lossless CST:
 * - Strips all comments (`//`, `/* ... *\/`, `/** ... *\/`) without merging adjacent word tokens.
 * - Preserves Java keywords, contextual keywords in keyword positions, standard library imports, and layout.
 * - Deterministically renames user identifiers (`C0`.., `m0`.., `v0`..) and scrubs string/text-block literals.
 */
export function anonymizeCstSource(source: string, options?: ParseOptions): string {
  const parsed = parseJava(source, options);
  const state: AnonymizerState = {
    mapping: new Map(),
    stringMapping: new Map(),
    textBlockMapping: new Map(),
    classCounter: 0,
    methodCounter: 0,
    varCounter: 0,
    stringCounter: 0,
  };

  collectDeclarations(parsed.greenRoot, state);
  const parts: string[] = [];
  emitAnonymized(parsed.greenRoot, state, parts);
  return parts.join("");
}
