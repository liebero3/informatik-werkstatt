/**
 * Decides which start values of fields may be set before the program starts. Java runs the
 * static initializers of a class when it is first used (JLS §12.4.1). That makes no difference
 * for values like `0` or `new int[10]`, so only the other classes need the check at every use.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import {
  isStringType,
  makeNodeKey,
  type ClassSymbol,
  type ConstructorSymbol,
  type FieldSymbol,
  type ResolvedSymbol,
  type SemanticModel,
} from "../semantics/index.js";
import { parseIntLiteral, SyntaxKind, SyntaxNode, TokenKind, withoutParentheses } from "../syntax/index.js";

/** Library classes whose constructor without arguments only creates an empty object. */
const LIBRARY_URIS = ["stdlib:///q2/", "stdlib:///nrw/"];

/** Largest array that is created before the program starts even if nobody uses it. */
const MAX_INDEPENDENT_CELLS = 1_000_000;

export class StartValueRules {
  private readonly model: SemanticModel;
  private readonly constants = new Map<FieldSymbol, boolean>();

  constructor(model: SemanticModel) {
    this.model = model;
  }

  /** `cls` has static initializers whose effect depends on when they run. */
  needInitializer(cls: ClassSymbol): boolean {
    const enumConstants = cls.enumConstants ?? [];
    return (
      enumConstants.some((ec) => {
        const args = ec.argListNode?.children() ?? [];
        const symbol = this.symbolOf(cls.uri, ec.nodeId);
        const ctor = symbol?.kind === "constructor" ? symbol.symbol : null;
        return !args.every((a) => this.isIndependent(cls.uri, a)) || (ctor !== null && !this.onlySetsFields(cls, ctor));
      }) ||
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
        if (symbol?.kind === "static_const") return symbol.type.kind === "primitive";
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

  /** The value is the same whenever it is computed, and computing it changes nothing else. */
  private isIndependent(uri: FileUri, node: SyntaxNode): boolean {
    if (this.isConstantExpression(uri, node)) return true;
    switch (node.kind) {
      case SyntaxKind.LiteralExpr:
        return true;
      case SyntaxKind.ArrayInitializer:
        return node.children().every((c) => this.isIndependent(uri, c));
      case SyntaxKind.ArrayCreationExpr: {
        const [, ...parts] = node.children();
        let cells = 1;
        for (const part of parts) {
          if (part.kind === SyntaxKind.ArrayInitializer) return this.isIndependent(uri, part);
          const token = part.kind === SyntaxKind.LiteralExpr ? part.tokens()[0] : undefined;
          const size = token?.kind === TokenKind.IntLiteral ? parseIntLiteral(token.text) : -1;
          // A negative or huge array can fail, and then it must do so at the right moment.
          if (size < 0) return false;
          cells *= Math.max(size, 1);
        }
        return cells <= MAX_INDEPENDENT_CELLS;
      }
      case SyntaxKind.NewExpr: {
        const symbol = this.symbolOf(uri, node.id);
        if (symbol?.kind !== "constructor" || symbol.symbol.params.length > 0) return false;
        const classUri = symbol.symbol.uri;
        return LIBRARY_URIS.some((prefix) => classUri.startsWith(prefix));
      }
      default:
        return false;
    }
  }

  /** The constructor of an enum does nothing but store values, mostly its parameters. */
  private onlySetsFields(cls: ClassSymbol, ctor: ConstructorSymbol): boolean {
    const fieldsAreIndependent = cls.initializers.every(
      ({ isStatic, code }) => isStatic || (code.kind === "field" && this.isIndependent(cls.uri, code.valueNode)),
    );
    const isStore = (stmt: SyntaxNode): boolean => {
      const expr = stmt.kind === SyntaxKind.ExprStmt ? stmt.children()[0] : undefined;
      if (expr?.kind !== SyntaxKind.AssignmentExpr || expr.tokens()[0]?.kind !== TokenKind.Assign) return false;
      const [target, value] = expr.children().map(withoutParentheses) as [SyntaxNode, SyntaxNode];
      const field = this.symbolOf(cls.uri, target.id);
      const isOwn = target.kind === SyntaxKind.IdentifierExpr || target.children()[0]!.kind === SyntaxKind.ThisExpr;
      return (
        isOwn &&
        field?.kind === "field" &&
        !field.symbol.isStatic &&
        (this.symbolOf(cls.uri, value.id)?.kind === "local" || this.isIndependent(cls.uri, value))
      );
    };
    return fieldsAreIndependent && (ctor.bodyNode?.children() ?? []).every(isStore);
  }
}
