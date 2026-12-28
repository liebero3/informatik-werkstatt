import {
  PythonSyntaxError,
  tokenizePython,
  type PythonToken,
  type PythonTokenKind,
} from "./lexer.js";

/**
 * Clean-Room Python 3 recursive-descent parser (100% isomorphic: 0 DOM, 0 Preact, 0 node:*).
 * Enforces hard DoS caps (`MAX_DEPTH = 64`, `MAX_AST_NODES = 4096`).
 */

export const MAX_DEPTH = 64;
export const MAX_AST_NODES = 4096;

export interface PySourcePos {
  readonly line: number;
  readonly col: number;
}

export interface PyProgram extends PySourcePos {
  readonly kind: "Program";
  readonly body: readonly PyStmt[];
}

export type PyAssignTarget =
  | { readonly kind: "NameTarget"; readonly name: string; readonly line: number; readonly col: number }
  | { readonly kind: "AttrTarget"; readonly object: PyExpr; readonly attr: string; readonly line: number; readonly col: number }
  | { readonly kind: "SubscriptTarget"; readonly object: PyExpr; readonly index: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "TupleTarget"; readonly elements: readonly PyAssignTarget[]; readonly line: number; readonly col: number };

export interface PyParam {
  readonly name: string;
  readonly defaultValue?: PyExpr;
  readonly line: number;
  readonly col: number;
}

export interface PyImportAlias {
  readonly name: string;
  readonly alias: string;
}

export type PyAugOp = "+=" | "-=" | "*=" | "/=" | "//=" | "%=";

export type PyStmt =
  | { readonly kind: "ExprStmt"; readonly expr: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "AssignStmt"; readonly targets: readonly PyAssignTarget[]; readonly value: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "AugAssignStmt"; readonly target: PyAssignTarget; readonly op: PyAugOp; readonly value: PyExpr; readonly line: number; readonly col: number }
  | {
      readonly kind: "IfStmt";
      readonly test: PyExpr;
      readonly body: readonly PyStmt[];
      readonly elifs: readonly { readonly test: PyExpr; readonly body: readonly PyStmt[]; readonly line: number; readonly col: number }[];
      readonly elseBody: readonly PyStmt[];
      readonly line: number;
      readonly col: number;
    }
  | { readonly kind: "WhileStmt"; readonly test: PyExpr; readonly body: readonly PyStmt[]; readonly line: number; readonly col: number }
  | { readonly kind: "ForStmt"; readonly target: PyAssignTarget; readonly iter: PyExpr; readonly body: readonly PyStmt[]; readonly line: number; readonly col: number }
  | { readonly kind: "DefStmt"; readonly name: string; readonly params: readonly PyParam[]; readonly body: readonly PyStmt[]; readonly globalNames: ReadonlySet<string>; readonly line: number; readonly col: number }
  | { readonly kind: "ClassStmt"; readonly name: string; readonly body: readonly PyStmt[]; readonly globalNames: ReadonlySet<string>; readonly line: number; readonly col: number }
  | { readonly kind: "ReturnStmt"; readonly value: PyExpr | null; readonly line: number; readonly col: number }
  | { readonly kind: "BreakStmt"; readonly line: number; readonly col: number }
  | { readonly kind: "ContinueStmt"; readonly line: number; readonly col: number }
  | { readonly kind: "PassStmt"; readonly line: number; readonly col: number }
  | { readonly kind: "GlobalStmt"; readonly names: readonly string[]; readonly line: number; readonly col: number }
  | { readonly kind: "ImportStmt"; readonly names: readonly PyImportAlias[]; readonly line: number; readonly col: number }
  | { readonly kind: "FromImportStmt"; readonly module: string; readonly names: readonly PyImportAlias[]; readonly line: number; readonly col: number }
  | { readonly kind: "WithStmt"; readonly context: PyExpr; readonly alias: string | null; readonly body: readonly PyStmt[]; readonly line: number; readonly col: number };

export type PyCompareOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not in"
  | "is"
  | "is not";

export interface PyCallArg {
  readonly keyword?: string;
  readonly value: PyExpr;
}

export type PyFStringSegment =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "expr"; readonly expr: PyExpr; readonly formatSpec?: string };

export type PyExpr =
  | { readonly kind: "NumberLit"; readonly value: number; readonly isFloat: boolean; readonly line: number; readonly col: number }
  | { readonly kind: "StringLit"; readonly value: string; readonly line: number; readonly col: number }
  | { readonly kind: "FStringExpr"; readonly segments: readonly PyFStringSegment[]; readonly line: number; readonly col: number }
  | { readonly kind: "BoolLit"; readonly value: boolean; readonly line: number; readonly col: number }
  | { readonly kind: "NoneLit"; readonly line: number; readonly col: number }
  | { readonly kind: "NameExpr"; readonly name: string; readonly line: number; readonly col: number }
  | { readonly kind: "ListExpr"; readonly elements: readonly PyExpr[]; readonly line: number; readonly col: number }
  | {
      readonly kind: "ListCompExpr";
      readonly element: PyExpr;
      readonly target: PyAssignTarget;
      readonly iter: PyExpr;
      readonly condition: PyExpr | null;
      readonly line: number;
      readonly col: number;
    }
  | { readonly kind: "TupleExpr"; readonly elements: readonly PyExpr[]; readonly line: number; readonly col: number }
  | { readonly kind: "DictExpr"; readonly entries: readonly { readonly key: PyExpr; readonly value: PyExpr }[]; readonly line: number; readonly col: number }
  | { readonly kind: "UnaryExpr"; readonly op: "-" | "+" | "not"; readonly operand: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "BinaryExpr"; readonly op: "+" | "-" | "*" | "/" | "//" | "%" | "**"; readonly left: PyExpr; readonly right: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "BoolOpExpr"; readonly op: "and" | "or"; readonly values: readonly PyExpr[]; readonly line: number; readonly col: number }
  | { readonly kind: "CompareExpr"; readonly left: PyExpr; readonly ops: readonly PyCompareOp[]; readonly comparators: readonly PyExpr[]; readonly line: number; readonly col: number }
  | { readonly kind: "IfExpr"; readonly test: PyExpr; readonly body: PyExpr; readonly orelse: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "LambdaExpr"; readonly params: readonly PyParam[]; readonly body: PyExpr; readonly line: number; readonly col: number }
  | { readonly kind: "CallExpr"; readonly callee: PyExpr; readonly args: readonly PyCallArg[]; readonly line: number; readonly col: number }
  | { readonly kind: "AttrExpr"; readonly object: PyExpr; readonly attr: string; readonly line: number; readonly col: number }
  | { readonly kind: "SubscriptExpr"; readonly object: PyExpr; readonly index: PyExpr; readonly line: number; readonly col: number }
  | {
      readonly kind: "SliceExpr";
      readonly object: PyExpr;
      readonly start: PyExpr | null;
      readonly stop: PyExpr | null;
      readonly step: PyExpr | null;
      readonly line: number;
      readonly col: number;
    };

const AUG_OPS = new Set<PythonTokenKind>(["+=", "-=", "*=", "/=", "//=", "%="]);

function unexpectedInExpression(tok: PythonToken): string {
  return tok.kind === "NEWLINE"
    ? "Unerwartetes Zeilenende im Ausdruck."
    : `Unerwartetes Token '${tok.value || tok.kind}' im Ausdruck.`;
}

class PythonParser {
  private readonly tokens: readonly PythonToken[];
  private pos = 0;
  private depth = 0;
  private nodeCount: { count: number };
  /** Names declared `global` in the function or class currently being parsed (`null` at module level). */
  private globalNames: Set<string> | null = null;

  constructor(tokens: readonly PythonToken[], initialDepth = 0, sharedNodeCount = { count: 0 }) {
    this.tokens = tokens;
    this.depth = initialDepth;
    this.nodeCount = sharedNodeCount;
  }

  private bumpNode(tok: PythonToken): void {
    this.nodeCount.count += 1;
    if (this.nodeCount.count > MAX_AST_NODES) {
      throw new PythonSyntaxError(
        `Programm ist zu groß (Limit: ${MAX_AST_NODES} AST-Knoten).`,
        tok.line,
        tok.col,
      );
    }
  }

  private enterDepth(tok: PythonToken): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      throw new PythonSyntaxError(
        `Maximale Verschachtelungstiefe (${MAX_DEPTH}) überschritten.`,
        tok.line,
        tok.col,
      );
    }
  }

  private leaveDepth(): void {
    this.depth -= 1;
  }

  private withDepth<T>(tok: PythonToken, fn: () => T): T {
    this.enterDepth(tok);
    try {
      return fn();
    } finally {
      this.leaveDepth();
    }
  }

  private peek(offset = 0): PythonToken {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx]!;
  }

  private advance(): PythonToken {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos += 1;
    }
    return tok;
  }

  private match(kind: PythonTokenKind): boolean {
    if (this.peek().kind === kind) {
      this.advance();
      return true;
    }
    return false;
  }

  private expect(kind: PythonTokenKind, expectedDesc: string): PythonToken {
    const tok = this.peek();
    if (tok.kind !== kind) {
      throw new PythonSyntaxError(
        `Erwartet: ${expectedDesc}, gefunden: ${
          tok.kind === "NEWLINE" ? "Zeilenende" : `'${tok.value || tok.kind}'`
        }.`,
        tok.line,
        tok.col,
      );
    }
    return this.advance();
  }

  private skipNewlines(): void {
    while (this.peek().kind === "NEWLINE") {
      this.advance();
    }
  }

  parseProgram(): PyProgram {
    const body: PyStmt[] = [];
    this.skipNewlines();
    while (this.peek().kind !== "EOF") {
      body.push(...this.parseStmt());
      this.skipNewlines();
    }
    return { kind: "Program", body, line: 1, col: 1 };
  }

  parseSingleExpression(): PyExpr {
    const expr = this.parseExpression();
    this.skipNewlines();
    if (this.peek().kind !== "EOF") {
      const tok = this.peek();
      throw new PythonSyntaxError(
        unexpectedInExpression(tok),
        tok.line,
        tok.col,
      );
    }
    return expr;
  }

  private parseSuite(): readonly PyStmt[] {
    this.expect(":", "':'");
    if (this.peek().kind !== "NEWLINE") {
      // Single-line suite: `if x: return 1`
      return this.parseSimpleStmts();
    }
    this.skipNewlines();
    this.expect("INDENT", "eingerückter Block");
    const stmts: PyStmt[] = [];
    this.skipNewlines();
    while (this.peek().kind !== "DEDENT" && this.peek().kind !== "EOF") {
      stmts.push(...this.parseStmt());
      this.skipNewlines();
    }
    this.expect("DEDENT", "Blockende (Ausrückung)");
    return stmts;
  }

  private parseStmt(): readonly PyStmt[] {
    const tok = this.peek();
    this.enterDepth(tok);
    try {
      switch (tok.kind) {
        case "if":
          return [this.parseIfStmt()];
        case "while":
          return [this.parseWhileStmt()];
        case "for":
          return [this.parseForStmt()];
        case "def":
          return [this.parseDefStmt()];
        case "class":
          return [this.parseClassStmt()];
        case "with":
          return [this.parseWithStmt()];
        default:
          return this.parseSimpleStmts();
      }
    } finally {
      this.leaveDepth();
    }
  }

  private parseSimpleStmts(): readonly PyStmt[] {
    const stmts: PyStmt[] = [];
    stmts.push(this.parseSimpleStmt());
    while (this.match(";")) {
      if (this.peek().kind === "NEWLINE" || this.peek().kind === "EOF" || this.peek().kind === "DEDENT") {
        break;
      }
      stmts.push(this.parseSimpleStmt());
    }
    if (this.peek().kind === "NEWLINE") {
      this.advance();
    } else if (this.peek().kind !== "EOF" && this.peek().kind !== "DEDENT") {
      const tok = this.peek();
      throw new PythonSyntaxError(
        `Unerwartetes Token '${tok.value || tok.kind}' am Ende der Anweisung.`,
        tok.line,
        tok.col,
      );
    }
    return stmts;
  }

  private parseSimpleStmt(): PyStmt {
    const tok = this.peek();
    this.bumpNode(tok);

    if (tok.kind === "pass") {
      this.advance();
      return { kind: "PassStmt", line: tok.line, col: tok.col };
    }
    if (tok.kind === "break") {
      this.advance();
      return { kind: "BreakStmt", line: tok.line, col: tok.col };
    }
    if (tok.kind === "continue") {
      this.advance();
      return { kind: "ContinueStmt", line: tok.line, col: tok.col };
    }
    if (tok.kind === "return") {
      this.advance();
      if (
        this.peek().kind === "NEWLINE" ||
        this.peek().kind === ";" ||
        this.peek().kind === "EOF" ||
        this.peek().kind === "DEDENT"
      ) {
        return { kind: "ReturnStmt", value: null, line: tok.line, col: tok.col };
      }
      const value = this.parseTupleOrExpr();
      return { kind: "ReturnStmt", value, line: tok.line, col: tok.col };
    }
    if (tok.kind === "global") {
      this.advance();
      const names: string[] = [];
      do {
        const name = this.expect("IDENT", "Variablenname nach 'global'").value;
        names.push(name);
        this.globalNames?.add(name);
      } while (this.match(","));
      return { kind: "GlobalStmt", names, line: tok.line, col: tok.col };
    }
    if (tok.kind === "import") {
      return this.parseImportStmt();
    }
    if (tok.kind === "from") {
      return this.parseFromImportStmt();
    }

    const first = this.parseTupleOrExpr();

    if (AUG_OPS.has(this.peek().kind)) {
      const opTok = this.advance();
      const target = this.exprToTarget(first);
      const value = this.parseTupleOrExpr();
      return {
        kind: "AugAssignStmt",
        target,
        op: opTok.kind as PyAugOp,
        value,
        line: tok.line,
        col: tok.col,
      };
    }

    if (this.peek().kind === "=") {
      const targets: PyAssignTarget[] = [this.exprToTarget(first)];
      while (this.match("=")) {
        const nextExpr = this.parseTupleOrExpr();
        if (this.peek().kind === "=") {
          targets.push(this.exprToTarget(nextExpr));
        } else {
          return {
            kind: "AssignStmt",
            targets,
            value: nextExpr,
            line: tok.line,
            col: tok.col,
          };
        }
      }
    }

    return { kind: "ExprStmt", expr: first, line: tok.line, col: tok.col };
  }

  private parseImportStmt(): PyStmt {
    const tok = this.expect("import", "'import'");
    const names: PyImportAlias[] = [];
    do {
      const modName = this.parseDottedName();
      let alias = modName.split(".")[0]!;
      if (this.match("as")) {
        alias = this.expect("IDENT", "Bezeichner nach 'as'").value;
      }
      names.push({ name: modName, alias });
    } while (this.match(","));
    return { kind: "ImportStmt", names, line: tok.line, col: tok.col };
  }

  private parseFromImportStmt(): PyStmt {
    const tok = this.expect("from", "'from'");
    const modName = this.parseDottedName();
    this.expect("import", "'import'");
    const names: PyImportAlias[] = [];
    const hasParens = this.match("(");
    if (this.match("*")) {
      names.push({ name: "*", alias: "*" });
    } else {
      do {
        if (hasParens && this.peek().kind === ")") break;
        const ident = this.expect("IDENT", "Import-Name").value;
        let alias = ident;
        if (this.match("as")) {
          alias = this.expect("IDENT", "Bezeichner nach 'as'").value;
        }
        names.push({ name: ident, alias });
      } while (this.match(","));
    }
    if (hasParens) {
      this.expect(")", "')'");
    }
    return { kind: "FromImportStmt", module: modName, names, line: tok.line, col: tok.col };
  }

  private parseDottedName(): string {
    let name = this.expect("IDENT", "Modulname").value;
    while (this.match(".")) {
      name += `.${this.expect("IDENT", "Modulname nach '.'").value}`;
    }
    return name;
  }

  private parseIfStmt(): PyStmt {
    const tok = this.expect("if", "'if'");
    this.bumpNode(tok);
    const test = this.parseExpression();
    const body = this.parseSuite();
    const elifs: { readonly test: PyExpr; readonly body: readonly PyStmt[]; readonly line: number; readonly col: number }[] = [];
    while (this.peek().kind === "elif") {
      const eTok = this.advance();
      const eTest = this.parseExpression();
      const eBody = this.parseSuite();
      elifs.push({ test: eTest, body: eBody, line: eTok.line, col: eTok.col });
    }
    let elseBody: readonly PyStmt[] = [];
    if (this.match("else")) {
      elseBody = this.parseSuite();
    }
    return { kind: "IfStmt", test, body, elifs, elseBody, line: tok.line, col: tok.col };
  }

  private parseWhileStmt(): PyStmt {
    const tok = this.expect("while", "'while'");
    this.bumpNode(tok);
    const test = this.parseExpression();
    const body = this.parseSuite();
    return { kind: "WhileStmt", test, body, line: tok.line, col: tok.col };
  }

  private parseForStmt(): PyStmt {
    const tok = this.expect("for", "'for'");
    this.bumpNode(tok);
    const target = this.parseForTarget();
    this.expect("in", "'in'");
    const iter = this.parseTupleOrExpr();
    const body = this.parseSuite();
    return { kind: "ForStmt", target, iter, body, line: tok.line, col: tok.col };
  }

  private parseForTarget(): PyAssignTarget {
    return this.withDepth(this.peek(), () => {
      const first = this.parseSingleForTarget();
      if (this.peek().kind !== ",") {
        return first;
      }
      const elements: PyAssignTarget[] = [first];
      while (this.match(",")) {
        if (this.peek().kind === "in") break;
        elements.push(this.parseSingleForTarget());
      }
      return { kind: "TupleTarget", elements, line: first.line, col: first.col };
    });
  }

  private parseSingleForTarget(): PyAssignTarget {
    const tok = this.peek();
    if (this.match("(")) {
      return this.withDepth(tok, () => {
        const inner = this.parseForTarget();
        this.expect(")", "')'");
        return inner;
      });
    }
    const nameTok = this.expect("IDENT", "Schleifenvariable");
    return { kind: "NameTarget", name: nameTok.value, line: nameTok.line, col: nameTok.col };
  }

  private parseDefStmt(): PyStmt {
    const tok = this.expect("def", "'def'");
    this.bumpNode(tok);
    const name = this.expect("IDENT", "Funktionsname").value;
    this.expect("(", "'('");
    const params = this.parseParamList(")");
    this.expect(")", "')'");
    const { body, globalNames } = this.parseScopeBody();
    const clash = params.find((p) => globalNames.has(p.name));
    if (clash !== undefined) {
      throw new PythonSyntaxError(
        `'${clash.name}' kann nicht zugleich Parameter und 'global' sein.`,
        clash.line,
        clash.col,
      );
    }
    return { kind: "DefStmt", name, params, body, globalNames, line: tok.line, col: tok.col };
  }

  /** Body of a function or class. `global` applies to all of it, but not to the scope around it. */
  private parseScopeBody(): { readonly body: readonly PyStmt[]; readonly globalNames: ReadonlySet<string> } {
    const enclosingGlobalNames = this.globalNames;
    const globalNames = new Set<string>();
    this.globalNames = globalNames;
    const body = this.parseSuite();
    this.globalNames = enclosingGlobalNames;
    return { body, globalNames };
  }

  private parseClassStmt(): PyStmt {
    const tok = this.expect("class", "'class'");
    this.bumpNode(tok);
    const name = this.expect("IDENT", "Klassenname").value;
    if (this.match("(")) {
      // Optional base list (ignored for simple Diffkurs classes, skipped cleanly)
      while (this.peek().kind !== ")" && this.peek().kind !== "EOF") {
        this.parseExpression();
        if (!this.match(",")) break;
      }
      this.expect(")", "')'");
    }
    const { body, globalNames } = this.parseScopeBody();
    return { kind: "ClassStmt", name, body, globalNames, line: tok.line, col: tok.col };
  }

  private parseWithStmt(): PyStmt {
    const tok = this.expect("with", "'with'");
    this.bumpNode(tok);
    const context = this.parseExpression();
    let alias: string | null = null;
    if (this.match("as")) {
      alias = this.expect("IDENT", "Bezeichner nach 'as'").value;
    }
    const body = this.parseSuite();
    return { kind: "WithStmt", context, alias, body, line: tok.line, col: tok.col };
  }

  private parseParamList(endKind: PythonTokenKind): readonly PyParam[] {
    const params: PyParam[] = [];
    let seenDefault = false;
    while (this.peek().kind !== endKind && this.peek().kind !== "EOF") {
      const pTok = this.expect("IDENT", "Parametername");
      let defaultValue: PyExpr | undefined;
      if (this.match("=")) {
        seenDefault = true;
        defaultValue = this.parseExpression();
      } else if (seenDefault) {
        throw new PythonSyntaxError(
          "Parameter ohne Standardwert darf nicht nach einem Parameter mit Standardwert stehen.",
          pTok.line,
          pTok.col,
        );
      }
      params.push({
        name: pTok.value,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        line: pTok.line,
        col: pTok.col,
      });
      if (!this.match(",")) break;
    }
    return params;
  }

  private exprToTarget(expr: PyExpr): PyAssignTarget {
    if (expr.kind === "NameExpr") {
      return { kind: "NameTarget", name: expr.name, line: expr.line, col: expr.col };
    }
    if (expr.kind === "AttrExpr") {
      return { kind: "AttrTarget", object: expr.object, attr: expr.attr, line: expr.line, col: expr.col };
    }
    if (expr.kind === "SubscriptExpr") {
      return { kind: "SubscriptTarget", object: expr.object, index: expr.index, line: expr.line, col: expr.col };
    }
    if (expr.kind === "TupleExpr" || expr.kind === "ListExpr") {
      return {
        kind: "TupleTarget",
        elements: expr.elements.map((e) => this.exprToTarget(e)),
        line: expr.line,
        col: expr.col,
      };
    }
    throw new PythonSyntaxError(
      "Ungültiges Zuweisungsziel (erwartet Variable, Attribut oder Index).",
      expr.line,
      expr.col,
    );
  }

  private parseTupleOrExpr(): PyExpr {
    const first = this.parseExpression();
    if (this.peek().kind !== ",") {
      return first;
    }
    const elements: PyExpr[] = [first];
    while (this.match(",")) {
      const k = this.peek().kind;
      if (k === "NEWLINE" || k === "=" || k === ";" || k === ")" || k === "]" || k === ":" || k === "EOF") {
        break;
      }
      elements.push(this.parseExpression());
    }
    return { kind: "TupleExpr", elements, line: first.line, col: first.col };
  }

  private parseExpression(): PyExpr {
    const tok = this.peek();
    this.enterDepth(tok);
    try {
      if (tok.kind === "lambda") {
        return this.parseLambda();
      }
      const expr = this.parseOr();
      if (this.match("if")) {
        const test = this.parseOr();
        this.expect("else", "'else'");
        const orelse = this.parseExpression();
        this.bumpNode(tok);
        return { kind: "IfExpr", test, body: expr, orelse, line: tok.line, col: tok.col };
      }
      return expr;
    } finally {
      this.leaveDepth();
    }
  }

  private parseLambda(): PyExpr {
    const tok = this.expect("lambda", "'lambda'");
    this.bumpNode(tok);
    const params = this.parseParamList(":");
    this.expect(":", "':'");
    const body = this.parseExpression();
    return { kind: "LambdaExpr", params, body, line: tok.line, col: tok.col };
  }

  private parseOr(): PyExpr {
    const first = this.parseAnd();
    if (this.peek().kind !== "or") return first;
    const values: PyExpr[] = [first];
    while (this.match("or")) {
      values.push(this.parseAnd());
    }
    this.bumpNode(this.peek());
    return { kind: "BoolOpExpr", op: "or", values, line: first.line, col: first.col };
  }

  private parseAnd(): PyExpr {
    const first = this.parseNot();
    if (this.peek().kind !== "and") return first;
    const values: PyExpr[] = [first];
    while (this.match("and")) {
      values.push(this.parseNot());
    }
    this.bumpNode(this.peek());
    return { kind: "BoolOpExpr", op: "and", values, line: first.line, col: first.col };
  }

  private parseNot(): PyExpr {
    if (this.peek().kind === "not") {
      const tok = this.advance();
      this.bumpNode(tok);
      return this.withDepth(tok, () => {
        const operand = this.parseNot();
        return { kind: "UnaryExpr", op: "not", operand, line: tok.line, col: tok.col };
      });
    }
    return this.parseComparison();
  }

  private parseComparison(): PyExpr {
    const left = this.parseAddSub();
    const ops: PyCompareOp[] = [];
    const comparators: PyExpr[] = [];

    while (true) {
      const tok = this.peek();
      let op: PyCompareOp | null = null;
      if (tok.kind === "==" || tok.kind === "!=" || tok.kind === "<" || tok.kind === "<=" || tok.kind === ">" || tok.kind === ">=" || tok.kind === "in") {
        op = tok.kind;
        this.advance();
      } else if (tok.kind === "not" && this.peek(1).kind === "in") {
        op = "not in";
        this.advance();
        this.advance();
      } else if (tok.kind === "is") {
        this.advance();
        if (this.match("not")) {
          op = "is not";
        } else {
          op = "is";
        }
      }

      if (op === null) break;
      ops.push(op);
      comparators.push(this.parseAddSub());
    }

    if (ops.length === 0) return left;
    this.bumpNode(this.peek());
    return { kind: "CompareExpr", left, ops, comparators, line: left.line, col: left.col };
  }

  private parseAddSub(): PyExpr {
    let left = this.parseMulDiv();
    while (this.peek().kind === "+" || this.peek().kind === "-") {
      const opTok = this.advance();
      this.bumpNode(opTok);
      const right = this.parseMulDiv();
      left = {
        kind: "BinaryExpr",
        op: opTok.kind as "+" | "-",
        left,
        right,
        line: opTok.line,
        col: opTok.col,
      };
    }
    return left;
  }

  private parseMulDiv(): PyExpr {
    let left = this.parseUnary();
    while (
      this.peek().kind === "*" ||
      this.peek().kind === "/" ||
      this.peek().kind === "//" ||
      this.peek().kind === "%"
    ) {
      const opTok = this.advance();
      this.bumpNode(opTok);
      const right = this.parseUnary();
      left = {
        kind: "BinaryExpr",
        op: opTok.kind as "*" | "/" | "//" | "%",
        left,
        right,
        line: opTok.line,
        col: opTok.col,
      };
    }
    return left;
  }

  private parseUnary(): PyExpr {
    if (this.peek().kind === "-" || this.peek().kind === "+") {
      const opTok = this.advance();
      this.bumpNode(opTok);
      return this.withDepth(opTok, () => {
        const operand = this.parseUnary();
        return {
          kind: "UnaryExpr",
          op: opTok.kind as "-" | "+",
          operand,
          line: opTok.line,
          col: opTok.col,
        };
      });
    }
    return this.parsePower();
  }

  private parsePower(): PyExpr {
    const base = this.parsePostfix();
    if (this.peek().kind === "**") {
      const opTok = this.advance();
      this.bumpNode(opTok);
      // Right-associative & binds tighter than unary on the right (2 ** -1, 2 ** 3 ** 2)
      return this.withDepth(opTok, () => {
        const exponent = this.parseUnary();
        return {
          kind: "BinaryExpr",
          op: "**",
          left: base,
          right: exponent,
          line: opTok.line,
          col: opTok.col,
        };
      });
    }
    return base;
  }

  private parsePostfix(): PyExpr {
    let expr = this.parsePrimary();
    while (true) {
      if (this.match(".")) {
        const attrTok = this.expect("IDENT", "Attributname nach '.'");
        this.bumpNode(attrTok);
        expr = { kind: "AttrExpr", object: expr, attr: attrTok.value, line: attrTok.line, col: attrTok.col };
        continue;
      }
      if (this.peek().kind === "(") {
        const openTok = this.advance();
        this.bumpNode(openTok);
        const args: PyCallArg[] = [];
        let seenKwarg = false;
        while (this.peek().kind !== ")" && this.peek().kind !== "EOF") {
          if (this.peek().kind === "IDENT" && this.peek(1).kind === "=") {
            const kwTok = this.advance();
            this.advance(); // '='
            if (args.some((arg) => arg.keyword === kwTok.value)) {
              throw new PythonSyntaxError(
                `Das Argument '${kwTok.value}' steht doppelt im Aufruf.`,
                kwTok.line,
                kwTok.col,
              );
            }
            const val = this.parseExpression();
            seenKwarg = true;
            args.push({ keyword: kwTok.value, value: val });
          } else {
            if (seenKwarg) {
              throw new PythonSyntaxError(
                "Positionsargument darf nicht nach einem Schlüsselwortargument stehen.",
                this.peek().line,
                this.peek().col,
              );
            }
            const val = this.parseExpression();
            args.push({ value: val });
          }
          if (!this.match(",")) break;
        }
        this.expect(")", "')'");
        expr = { kind: "CallExpr", callee: expr, args, line: openTok.line, col: openTok.col };
        continue;
      }
      if (this.peek().kind === "[") {
        const openTok = this.advance();
        this.bumpNode(openTok);
        expr = this.parseSubscriptOrSlice(expr, openTok);
        continue;
      }
      break;
    }
    return expr;
  }

  private parseSubscriptOrSlice(object: PyExpr, openTok: PythonToken): PyExpr {
    let start: PyExpr | null = null;
    if (this.peek().kind !== ":") {
      start = this.parseExpression();
    }

    if (this.match(":")) {
      // Slice: obj[start:stop:step]
      let stop: PyExpr | null = null;
      let step: PyExpr | null = null;
      if (this.peek().kind !== ":" && this.peek().kind !== "]") {
        stop = this.parseExpression();
      }
      if (this.match(":")) {
        if (this.peek().kind !== "]") {
          step = this.parseExpression();
        }
      }
      this.expect("]", "']'");
      return { kind: "SliceExpr", object, start, stop, step, line: openTok.line, col: openTok.col };
    }

    if (start === null) {
      throw new PythonSyntaxError("Leerer Index '[]' ist nicht erlaubt.", openTok.line, openTok.col);
    }

    // Multi-index subscript: img[x, y] -> TupleExpr index
    if (this.peek().kind === ",") {
      const elements: PyExpr[] = [start];
      while (this.match(",")) {
        if (this.peek().kind === "]") break;
        elements.push(this.parseExpression());
      }
      this.expect("]", "']'");
      return {
        kind: "SubscriptExpr",
        object,
        index: { kind: "TupleExpr", elements, line: start.line, col: start.col },
        line: openTok.line,
        col: openTok.col,
      };
    }

    this.expect("]", "']'");
    return { kind: "SubscriptExpr", object, index: start, line: openTok.line, col: openTok.col };
  }

  private parsePrimary(): PyExpr {
    const tok = this.peek();
    return this.withDepth(tok, () => {
      this.bumpNode(tok);

    if (tok.kind === "NUMBER") {
      this.advance();
      return {
        kind: "NumberLit",
        value: tok.numValue ?? 0,
        isFloat: tok.isFloat ?? false,
        line: tok.line,
        col: tok.col,
      };
    }
    if (tok.kind === "STRING") {
      this.advance();
      return { kind: "StringLit", value: tok.value, line: tok.line, col: tok.col };
    }
    if (tok.kind === "FSTRING") {
      this.advance();
      const segments: PyFStringSegment[] = [];
      for (const part of tok.fstringParts ?? []) {
        if (part.kind === "text") {
          segments.push({ kind: "text", value: part.value });
        } else {
          const subTokens = tokenizePython(part.source, part.line, part.col);
          const subParser = new PythonParser(subTokens, this.depth + 1, this.nodeCount);
          const expr = subParser.parseSingleExpression();
          segments.push({
            kind: "expr",
            expr,
            ...(part.formatSpec !== undefined ? { formatSpec: part.formatSpec } : {}),
          });
        }
      }
      return { kind: "FStringExpr", segments, line: tok.line, col: tok.col };
    }
    if (tok.kind === "True") {
      this.advance();
      return { kind: "BoolLit", value: true, line: tok.line, col: tok.col };
    }
    if (tok.kind === "False") {
      this.advance();
      return { kind: "BoolLit", value: false, line: tok.line, col: tok.col };
    }
    if (tok.kind === "None") {
      this.advance();
      return { kind: "NoneLit", line: tok.line, col: tok.col };
    }
    if (tok.kind === "IDENT") {
      this.advance();
      return { kind: "NameExpr", name: tok.value, line: tok.line, col: tok.col };
    }
    if (tok.kind === "(") {
      this.advance();
      if (this.match(")")) {
        return { kind: "TupleExpr", elements: [], line: tok.line, col: tok.col };
      }
      const first = this.parseExpression();
      if (this.match(",")) {
        const elements: PyExpr[] = [first];
        while (this.peek().kind !== ")" && this.peek().kind !== "EOF") {
          elements.push(this.parseExpression());
          if (!this.match(",")) break;
        }
        this.expect(")", "')'");
        return { kind: "TupleExpr", elements, line: tok.line, col: tok.col };
      }
      this.expect(")", "')'");
      return first;
    }
    if (tok.kind === "[") {
      this.advance();
      if (this.match("]")) {
        return { kind: "ListExpr", elements: [], line: tok.line, col: tok.col };
      }
      const first = this.parseExpression();
      // List comprehension: [expr for x in iter (if cond)?]
      if (this.match("for")) {
        const target = this.parseForTarget();
        this.expect("in", "'in'");
        const iter = this.parseOr();
        let condition: PyExpr | null = null;
        if (this.match("if")) {
          condition = this.parseExpression();
        }
        this.expect("]", "']'");
        return { kind: "ListCompExpr", element: first, target, iter, condition, line: tok.line, col: tok.col };
      }
      const elements: PyExpr[] = [first];
      while (this.match(",")) {
        if (this.peek().kind === "]") break;
        elements.push(this.parseExpression());
      }
      this.expect("]", "']'");
      return { kind: "ListExpr", elements, line: tok.line, col: tok.col };
    }
    if (tok.kind === "{") {
      this.advance();
      const entries: { readonly key: PyExpr; readonly value: PyExpr }[] = [];
      while (this.peek().kind !== "}" && this.peek().kind !== "EOF") {
        const key = this.parseExpression();
        this.expect(":", "':' im Wörterbuch");
        const value = this.parseExpression();
        entries.push({ key, value });
        if (!this.match(",")) break;
      }
      this.expect("}", "'}'");
      return { kind: "DictExpr", entries, line: tok.line, col: tok.col };
    }

    throw new PythonSyntaxError(
      unexpectedInExpression(tok),
      tok.line,
      tok.col,
    );
    });
  }
}

export function parsePython(source: string): PyProgram {
  const tokens = tokenizePython(source);
  const parser = new PythonParser(tokens);
  return parser.parseProgram();
}
