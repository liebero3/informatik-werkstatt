/**
 * What can be read off a lambda expression or method reference without knowing any types
 * (JLS §15.27, §15.13).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import type { FileUri, LineIndex } from "../contracts/index.js";
import { parseJava, SyntaxKind, SyntaxNode, TokenKind, type SyntaxToken } from "../syntax/index.js";

export interface LambdaParameter {
  readonly nameToken: SyntaxToken;
  /** The `Parameter`, or the whole lambda expression in `x -> ...`. */
  readonly node: SyntaxNode;
  /** `null` without a type or with `var`. */
  readonly typeNode: SyntaxNode | null;
  readonly isVar: boolean;
}

const TYPE_NODES: readonly SyntaxKind[] = [SyntaxKind.PrimitiveType, SyntaxKind.TypeReference, SyntaxKind.ArrayType];

export function lambdaParameters(lambda: SyntaxNode): readonly LambdaParameter[] {
  const list = lambda.children().find((c) => c.kind === SyntaxKind.ParameterList);
  if (list === undefined) {
    const nameToken = lambda.tokens().find((t) => t.kind === TokenKind.Identifier);
    return nameToken === undefined ? [] : [{ nameToken, node: lambda, typeNode: null, isVar: false }];
  }
  return list.children().flatMap((node) => {
    const nameToken = node.tokens().find((t) => t.kind === TokenKind.Identifier);
    if (node.kind !== SyntaxKind.Parameter || nameToken === undefined) return [];
    const typeNode = node.children().find((c) => TYPE_NODES.includes(c.kind)) ?? null;
    const isVar = typeNode?.kind === SyntaxKind.TypeReference && typeNode.text().trim() === "var";
    return [{ nameToken, node, typeNode: isVar ? null : typeNode, isVar }];
  });
}

/** The block or expression behind `->`. */
export function lambdaBody(lambda: SyntaxNode): SyntaxNode | null {
  const elements = lambda.allElements();
  const arrow = elements.findIndex((e) => !(e instanceof SyntaxNode) && e.kind === TokenKind.Arrow);
  const body = elements[arrow + 1];
  return arrow >= 0 && body instanceof SyntaxNode ? body : null;
}

/** The `return` statements that belong to a function with this body. */
export function returnStatements(body: SyntaxNode): readonly SyntaxNode[] {
  if (body.kind === SyntaxKind.ReturnStmt) return [body];
  if (body.kind === SyntaxKind.LambdaExpr) return [];
  return body.children().flatMap(returnStatements);
}

/** Whether the expression can also stand alone as a statement, so that its value may be left unused. */
export function isStatementExpression(node: SyntaxNode): boolean {
  switch (node.kind) {
    case SyntaxKind.AssignmentExpr:
    case SyntaxKind.CallExpr:
    case SyntaxKind.NewExpr:
    case SyntaxKind.PostfixExpr:
      return true;
    case SyntaxKind.UnaryExpr: {
      const operator = node.tokens()[0]?.kind;
      return operator === TokenKind.PlusPlus || operator === TokenKind.MinusMinus;
    }
    default:
      return false;
  }
}

/** A piece of Java that stands for a method reference; learners never see it. */
export interface GeneratedCode {
  readonly uri: FileUri;
  readonly lineIndex: LineIndex;
  readonly node: SyntaxNode;
}

function parseMember(uri: FileUri, member: string, kind: SyntaxKind): GeneratedCode | null {
  const { root, lineIndex, diagnostics } = parseJava(`class $Generated { ${member} }`, { uri, compilationMode: "standard" });
  if (diagnostics.length > 0) return null;
  const find = (node: SyntaxNode): SyntaxNode | undefined =>
    node.kind === kind ? node : node.children().map(find).find((found) => found !== undefined);
  const found = find(root);
  return found === undefined ? null : { uri, lineIndex, node: found };
}

/** The expression `source` as part of its own file `uri`. */
export function parseGeneratedExpression(uri: FileUri, source: string): GeneratedCode | null {
  const found = parseMember(uri, `Object $f() { return ${source}; }`, SyntaxKind.ReturnStmt);
  const node = found?.node.children()[0];
  return found === null || node === undefined ? null : { ...found, node };
}

export function parseGeneratedType(uri: FileUri, source: string): GeneratedCode | null {
  const found = parseMember(uri, `${source} $f;`, SyntaxKind.FieldDecl);
  const node = found?.node.children().find((c) => TYPE_NODES.includes(c.kind));
  return found === null || node === undefined ? null : { ...found, node };
}
