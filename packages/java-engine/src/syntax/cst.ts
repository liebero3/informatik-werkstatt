/**
 * Lossless Roslyn/Rowan-style Green/Red Concrete Syntax Tree (CST) for Java 21.
 *
 * - Green nodes/tokens are immutable, position-independent, and lossless.
 * - Red `SyntaxNode` / `SyntaxToken` wrappers are lazy, ephemeral facades
 *   carrying deterministic pre-order IDs and exact UTF-16 `span` / `fullSpan`.
 */

import type { TextSpan } from "../contracts/index.js";
import type { GreenToken } from "./lexer.js";
import { GreenFlags, type GreenFlagBits, type TokenKind } from "./token-kind.js";

export const SyntaxKind = {
  // Root & Declarations
  CompilationUnit: 1,
  PackageDecl: 2,
  ImportDecl: 3,
  QualifiedName: 4,
  ClassDecl: 5,
  InterfaceDecl: 6,
  EnumDecl: 7,
  RecordDecl: 8,
  RecordHeader: 9,
  RecordComponent: 10,
  EnumBody: 11,
  EnumConstant: 12,
  ClassBody: 13,
  FieldDecl: 14,
  VariableDeclarator: 15,
  MethodDecl: 16,
  ConstructorDecl: 17,
  InitializerBlock: 18,
  ParameterList: 19,
  Parameter: 20,
  ThrowsClause: 21,
  ModifierList: 22,
  Annotation: 23,
  AnnotationArgumentList: 24,

  // Types & Generics
  TypeParameterList: 25,
  TypeParameter: 26,
  TypeArgumentList: 27,
  TypeReference: 28,
  WildcardType: 29,
  ArrayType: 30,
  PrimitiveType: 31,

  // Statements
  Block: 32,
  LocalVarDeclStmt: 33,
  IfStmt: 34,
  WhileStmt: 35,
  DoWhileStmt: 36,
  ForStmt: 37,
  EnhancedForStmt: 38,
  SwitchStmt: 39,
  SwitchBlock: 40,
  SwitchRule: 41,
  SwitchLabel: 42,
  TryStmt: 43,
  ResourceList: 44,
  Resource: 45,
  CatchClause: 46,
  FinallyClause: 47,
  ReturnStmt: 48,
  ThrowStmt: 49,
  BreakStmt: 50,
  ContinueStmt: 51,
  AssertStmt: 52,
  SynchronizedStmt: 53,
  LabeledStmt: 54,
  ExprStmt: 55,
  EmptyStmt: 56,
  YieldStmt: 57,

  // Expressions
  BinaryExpr: 58,
  AssignmentExpr: 59,
  TernaryExpr: 60,
  UnaryExpr: 61,
  PostfixExpr: 62,
  CastExpr: 63,
  InstanceofExpr: 64,
  TypePattern: 65,
  ParenthesizedExpr: 66,
  CallExpr: 67,
  ArgumentList: 68,
  MemberAccessExpr: 69,
  ArrayAccessExpr: 70,
  NewExpr: 71,
  ArrayCreationExpr: 72,
  ArrayInitializer: 73,
  LambdaExpr: 74,
  MethodRefExpr: 75,
  SwitchExpr: 76,
  LiteralExpr: 77,
  IdentifierExpr: 78,
  ThisExpr: 79,
  SuperExpr: 80,
  ClassLiteralExpr: 81,

  // Error recovery
  ErrorNode: 82,
} as const;

export type SyntaxKind = (typeof SyntaxKind)[keyof typeof SyntaxKind];

const SYNTAX_KIND_NAMES: readonly string[] = (() => {
  const names: string[] = [];
  for (const [key, value] of Object.entries(SyntaxKind)) {
    names[value] = key;
  }
  return names;
})();

export function syntaxKindName(kind: SyntaxKind): string {
  return SYNTAX_KIND_NAMES[kind] ?? `Syntax(${kind})`;
}

/** `x` for `((x))`. Java treats both alike, also on the left of an assignment (JLS §15.8.5). */
export function withoutParentheses(node: SyntaxNode): SyntaxNode {
  const inner = node.kind === SyntaxKind.ParenthesizedExpr ? node.children()[0] : undefined;
  return inner === undefined ? node : withoutParentheses(inner);
}

export type GreenChild = GreenNode | GreenToken;

export interface GreenNode {
  readonly kind: SyntaxKind;
  readonly children: readonly GreenChild[];
  readonly fullWidth: number;
  readonly flags: GreenFlagBits;
  /** Number of `GreenNode`s in this subtree (including self), used for O(1) pre-order IDs. */
  readonly subtreeNodeCount: number;
}

export function isGreenNode(child: GreenChild): child is GreenNode {
  return "children" in child;
}

export function isGreenToken(child: GreenChild): child is GreenToken {
  return !("children" in child);
}

export function createGreenNode(
  kind: SyntaxKind,
  children: readonly GreenChild[],
  extraFlags: GreenFlagBits = GreenFlags.None,
): GreenNode {
  let fullWidth = 0;
  let flags: GreenFlagBits = extraFlags;
  let subtreeNodeCount = 1;

  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    fullWidth += child.fullWidth;
    flags |= child.flags;
    if (isGreenNode(child)) {
      subtreeNodeCount += child.subtreeNodeCount;
    }
  }

  return {
    kind,
    children,
    fullWidth,
    flags,
    subtreeNodeCount,
  };
}

function leadingTriviaWidth(child: GreenChild): number {
  let current: GreenChild | undefined = child;
  while (current !== undefined) {
    if (isGreenToken(current)) {
      let width = 0;
      for (let i = 0; i < current.leadingTrivia.length; i++) {
        width += current.leadingTrivia[i]!.text.length;
      }
      return width;
    }
    let firstNonEmpty: GreenChild | undefined;
    for (let i = 0; i < current.children.length; i++) {
      const c = current.children[i]!;
      if (c.fullWidth > 0) {
        firstNonEmpty = c;
        break;
      }
    }
    current = firstNonEmpty;
  }
  return 0;
}

function trailingTriviaWidth(child: GreenChild): number {
  let current: GreenChild | undefined = child;
  while (current !== undefined) {
    if (isGreenToken(current)) {
      let width = 0;
      for (let i = 0; i < current.trailingTrivia.length; i++) {
        width += current.trailingTrivia[i]!.text.length;
      }
      return width;
    }
    let lastNonEmpty: GreenChild | undefined;
    for (let i = current.children.length - 1; i >= 0; i--) {
      const c = current.children[i]!;
      if (c.fullWidth > 0) {
        lastNonEmpty = c;
        break;
      }
    }
    current = lastNonEmpty;
  }
  return 0;
}

/** Red-Tree token facade. */
export class SyntaxToken {
  readonly green: GreenToken;
  readonly parent: SyntaxNode;
  readonly fullSpan: TextSpan;
  readonly span: TextSpan;

  constructor(green: GreenToken, parent: SyntaxNode, offset: number) {
    this.green = green;
    this.parent = parent;
    this.fullSpan = { from: offset, to: offset + green.fullWidth };
    const lead = leadingTriviaWidth(green);
    const from = offset + lead;
    this.span = { from, to: from + green.text.length };
  }

  get kind(): TokenKind {
    return this.green.kind;
  }

  get text(): string {
    return this.green.text;
  }

  get hasError(): boolean {
    return (this.green.flags & GreenFlags.HasError) !== 0;
  }

  fullText(): string {
    let out = "";
    for (let i = 0; i < this.green.leadingTrivia.length; i++) {
      out += this.green.leadingTrivia[i]!.text;
    }
    out += this.green.text;
    for (let i = 0; i < this.green.trailingTrivia.length; i++) {
      out += this.green.trailingTrivia[i]!.text;
    }
    return out;
  }
}

/** Lazy ephemeral Red-Tree node facade with deterministic pre-order `id`. */
export class SyntaxNode {
  readonly id: number;
  readonly green: GreenNode;
  readonly parent: SyntaxNode | null;
  readonly fullSpan: TextSpan;
  private cachedSpan: TextSpan | null = null;
  private cachedElements: readonly (SyntaxNode | SyntaxToken)[] | null = null;
  private cachedChildren: readonly SyntaxNode[] | null = null;
  private cachedTokens: readonly SyntaxToken[] | null = null;

  constructor(green: GreenNode, parent: SyntaxNode | null, offset: number, id: number) {
    this.green = green;
    this.parent = parent;
    this.fullSpan = { from: offset, to: offset + green.fullWidth };
    this.id = id;
  }

  get kind(): SyntaxKind {
    return this.green.kind;
  }

  get hasError(): boolean {
    return (this.green.flags & GreenFlags.HasError) !== 0;
  }

  /** Span trimmed of leading trivia of the first token and trailing trivia of the last token. */
  get span(): TextSpan {
    if (this.cachedSpan !== null) return this.cachedSpan;
    const lead = leadingTriviaWidth(this.green);
    const trail = trailingTriviaWidth(this.green);
    const from = this.fullSpan.from + lead;
    const to = Math.max(from, this.fullSpan.to - trail);
    this.cachedSpan = { from, to };
    return this.cachedSpan;
  }

  private ensureElements(): readonly (SyntaxNode | SyntaxToken)[] {
    if (this.cachedElements !== null) return this.cachedElements;
    const elements: (SyntaxNode | SyntaxToken)[] = [];
    const childNodes: SyntaxNode[] = [];
    const childTokens: SyntaxToken[] = [];

    let offset = this.fullSpan.from;
    let nextId = this.id + 1;
    const greenChildren = this.green.children;

    for (let i = 0; i < greenChildren.length; i++) {
      const child = greenChildren[i]!;
      if (isGreenNode(child)) {
        const node = new SyntaxNode(child, this, offset, nextId);
        elements.push(node);
        childNodes.push(node);
        nextId += child.subtreeNodeCount;
      } else {
        const tok = new SyntaxToken(child, this, offset);
        elements.push(tok);
        childTokens.push(tok);
      }
      offset += child.fullWidth;
    }

    this.cachedElements = elements;
    this.cachedChildren = childNodes;
    this.cachedTokens = childTokens;
    return elements;
  }

  /** Direct child `SyntaxNode`s (lazy, cached). */
  children(): readonly SyntaxNode[] {
    this.ensureElements();
    return this.cachedChildren!;
  }

  /** Direct child `SyntaxToken`s (lazy, cached). */
  tokens(): readonly SyntaxToken[] {
    this.ensureElements();
    return this.cachedTokens!;
  }

  /** All direct child nodes and tokens in source order. */
  allElements(): readonly (SyntaxNode | SyntaxToken)[] {
    return this.ensureElements();
  }

  /** Exact lossless source text covered by this node (including trivia). */
  reconstructText(): string {
    return reconstructGreenText(this.green);
  }

  /** Source text of this node trimmed of outer leading/trailing trivia. */
  text(): string {
    const full = this.reconstructText();
    const lead = this.span.from - this.fullSpan.from;
    const length = this.span.to - this.span.from;
    return full.slice(lead, lead + length);
  }
}

/** Create the root Red-Tree `SyntaxNode` (`id = 0`, `offset = 0`) from a `GreenNode`. */
export function createRedRoot(greenRoot: GreenNode): SyntaxNode {
  return new SyntaxNode(greenRoot, null, 0, 0);
}

/** Reconstruct the exact original source text from any `GreenNode` or `SyntaxNode`. */
export function reconstructText(node: SyntaxNode | GreenNode): string {
  return node instanceof SyntaxNode
    ? reconstructGreenText(node.green)
    : reconstructGreenText(node);
}

function reconstructGreenText(green: GreenNode): string {
  const parts: string[] = [];
  const stack: GreenChild[] = [green];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isGreenToken(current)) {
      for (let i = 0; i < current.leadingTrivia.length; i++) {
        parts.push(current.leadingTrivia[i]!.text);
      }
      if (current.text.length > 0) {
        parts.push(current.text);
      }
      for (let i = 0; i < current.trailingTrivia.length; i++) {
        parts.push(current.trailingTrivia[i]!.text);
      }
    } else {
      const children = current.children;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]!);
      }
    }
  }

  return parts.join("");
}
