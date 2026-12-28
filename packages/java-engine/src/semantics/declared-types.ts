/**
 * Which classes, interfaces, enums and records a Java file declares. This is the only source for
 * that: the analyzer finds the learner's classes here, and the library makes room for them.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import { SyntaxKind, TokenKind, type SyntaxNode, type SyntaxToken } from "../syntax/index.js";

export interface DeclaredType {
  readonly name: string;
  /** Names of the types around it, outermost first. */
  readonly enclosing: readonly string[];
  readonly typeParamCount: number;
  /** Its objects belong to an object of the class around it: a nested class without `static`. */
  readonly isInner: boolean;
}

const TYPE_DECLARATIONS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.ClassDecl,
  SyntaxKind.InterfaceDecl,
  SyntaxKind.RecordDecl,
  SyntaxKind.EnumDecl,
]);

export function findDeclaredTypeName(node: SyntaxNode): SyntaxToken | null {
  const idents = node.tokens().filter((t) => t.kind === TokenKind.Identifier);
  // `record` is an ordinary identifier for the lexer.
  const isRecordWord =
    node.kind === SyntaxKind.RecordDecl && idents.length >= 2 && idents[0]!.text === "record";
  return idents[isRecordWord ? 1 : 0] ?? null;
}

/**
 * All types of the file that other code can name. Those inside a method or a class without a name
 * are missing: the workshop does not support them.
 */
export function findDeclaredTypes(node: SyntaxNode, enclosing: readonly string[] = []): readonly DeclaredType[] {
  return node.children().flatMap((child) => {
    if (child.kind === SyntaxKind.ClassBody || child.kind === SyntaxKind.EnumBody) return findDeclaredTypes(child, enclosing);
    const name = TYPE_DECLARATIONS.has(child.kind) ? findDeclaredTypeName(child)?.text : undefined;
    if (name === undefined) return [];
    const part = (kind: SyntaxKind): SyntaxNode | undefined => child.children().find((c) => c.kind === kind);
    const isStatic =
      child.kind !== SyntaxKind.ClassDecl ||
      node.parent?.kind === SyntaxKind.InterfaceDecl ||
      part(SyntaxKind.ModifierList)?.tokens().some((t) => t.kind === TokenKind.StaticKeyword) === true;
    const type: DeclaredType = {
      name,
      enclosing,
      typeParamCount: part(SyntaxKind.TypeParameterList)?.children().length ?? 0,
      isInner: enclosing.length > 0 && !isStatic,
    };
    return [type, ...findDeclaredTypes(child, [...enclosing, name])];
  });
}
