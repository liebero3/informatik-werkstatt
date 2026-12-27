/**
 * Decides which start values of fields may be set before the program starts. Java runs the
 * static initializers of a class when it is first used (JLS §12.4.1). That makes no difference
 * for values like `0`, so only the other classes need the check at every use.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import {
  isStringType,
  makeNodeKey,
  type ClassSymbol,
  type FieldSymbol,
  type ResolvedSymbol,
  type SemanticModel,
} from "../semantics/index.js";
import { SyntaxKind, SyntaxNode, TokenKind } from "../syntax/index.js";

export class StartValueRules {
  private readonly model: SemanticModel;
  private readonly constants = new Map<FieldSymbol, boolean>();

  constructor(model: SemanticModel) {
    this.model = model;
  }

  /** `cls` has static initializers whose effect depends on when they run. */
  needInitializer(cls: ClassSymbol): boolean {
    return (
      (cls.enumConstants ?? []).length > 0 ||
      cls.initializers.some(
        ({ isStatic, code }) =>
          isStatic && (code.kind === "block" || !this.isIndependent(code.field.uri, code.valueNode)),
      )
    );
  }

  /**
   * Static fields with a start value: first the constants, each behind those it is made of, then
   * the others.
   */
  independentStaticFields(): { readonly constants: readonly FieldSymbol[]; readonly others: readonly FieldSymbol[] } {
    const constants = new Set<FieldSymbol>();
    const others: FieldSymbol[] = [];
    const addConstant = (field: FieldSymbol): void => {
      if (constants.has(field)) return;
      const visit = (node: SyntaxNode): void => {
        const symbol = this.symbolOf(field.uri, node.id);
        if (symbol?.kind === "field") addConstant(symbol.symbol);
        for (const child of node.children()) visit(child);
      };
      visit(field.initializerNode!);
      constants.add(field);
    };
    for (const cls of this.model.classes.values()) {
      for (const field of cls.fields.values()) {
        if (!field.isStatic || field.initializerNode === null) continue;
        if (this.isConstant(field)) addConstant(field);
        else others.push(field);
      }
    }
    return { constants: [...constants], others };
  }

  /** A `final` field with a value known while compiling, a constant variable in JLS §4.12.4. */
  isConstant(field: FieldSymbol): boolean {
    const known = this.constants.get(field);
    if (known !== undefined) return known;
    this.constants.set(field, false);
    const isConstant =
      field.isFinal &&
      field.initializerNode !== null &&
      (field.type.kind === "primitive" || isStringType(field.type)) &&
      this.isConstantExpression(field.uri, field.initializerNode);
    this.constants.set(field, isConstant);
    return isConstant;
  }

  private symbolOf(uri: FileUri, nodeId: number): ResolvedSymbol | undefined {
    return this.model.resolvedSymbols.get(makeNodeKey(uri, nodeId));
  }

  private isConstantExpression(uri: FileUri, node: SyntaxNode): boolean {
    const operator = node.tokens()[0]?.kind;
    switch (node.kind) {
      case SyntaxKind.LiteralExpr:
        return operator !== TokenKind.NullKeyword;

      case SyntaxKind.IdentifierExpr:
      case SyntaxKind.MemberAccessExpr: {
        const symbol = this.symbolOf(uri, node.id);
        if (symbol?.kind === "static_const") return true;
        if (symbol?.kind !== "field") return false;
        const isByName =
          node.kind === SyntaxKind.IdentifierExpr ||
          this.symbolOf(uri, node.children()[0]!.id)?.kind === "class_ref";
        return isByName && this.isConstant(symbol.symbol);
      }

      case SyntaxKind.UnaryExpr:
        if (operator === TokenKind.PlusPlus || operator === TokenKind.MinusMinus) return false;
        break;

      case SyntaxKind.BinaryExpr:
        // An `int` division can fail, and then it must do so at the right moment.
        if ((operator === TokenKind.Slash || operator === TokenKind.Percent) && !this.isNonZero(uri, node.children()[1]!)) {
          return false;
        }
        break;

      case SyntaxKind.CastExpr: {
        const type = this.model.exprTypes.get(makeNodeKey(uri, node.id));
        if (type?.kind !== "primitive" && !(type !== undefined && isStringType(type))) return false;
        return this.isConstantExpression(uri, node.children().at(-1)!);
      }

      case SyntaxKind.ParenthesizedExpr:
      case SyntaxKind.TernaryExpr:
        break;

      default:
        return false;
    }
    return node.children().every((c) => this.isConstantExpression(uri, c));
  }

  private isNonZero(uri: FileUri, divisor: SyntaxNode): boolean {
    const type = this.model.exprTypes.get(makeNodeKey(uri, divisor.id));
    if (type?.kind === "primitive" && type.name === "double") return true;
    return divisor.kind === SyntaxKind.LiteralExpr && /[1-9a-f]/i.test(divisor.tokens()[0]!.text.replace(/^0[xb]/i, ""));
  }

  /** Computing the value takes no memory, cannot fail and changes nothing else. */
  private isIndependent(uri: FileUri, node: SyntaxNode): boolean {
    return node.kind === SyntaxKind.LiteralExpr || this.isConstantExpression(uri, node);
  }
}
