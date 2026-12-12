/**
 * Clean-Room Java 21 CST + SemanticModel -> 32-Bit Register Bytecode Compiler
 * (`@oide/java-engine/compiler`).
 *
 * Emits verified bytecode directly targeting `RegisterVm` (`../vm`).
 * Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import {
  FieldKind,
  FunctionBuilder,
  OpCode,
  ProgramBuilder,
  verifyProgram,
  type CompiledProgram,
  type FieldKindValue,
} from "../bytecode/isa.js";
import type { Diagnostic, FileUri } from "../contracts/index.js";
import {
  binaryNumericPromotion,
  isAssignable,
  isBooleanType,
  isIntegerType,
  isIntegralType,
  isNumericType,
  isStringType,
  isVoidType,
  makeNodeKey,
  substituteTypeParams,
  TYPE_BOOLEAN,
  TYPE_CHAR,
  TYPE_DOUBLE,
  TYPE_INT,
  TYPE_LONG,
  TYPE_OBJECT,
  TYPE_STRING,
  TYPE_VOID,
  typeToString,
  unaryNumericPromotion,
  type ClassSymbol,
  type ConstructorSymbol,
  type FieldSymbol,
  type JavaType,
  type MethodSymbol,
  type ResolvedSymbol,
  type SemanticModel,
} from "../semantics/index.js";
import {
  SyntaxKind,
  SyntaxNode,
  SyntaxToken,
  TokenKind,
} from "../syntax/index.js";
import {
  HostId,
  INTEGER_CLASS_ID,
  STATICS_CLASS_ID,
  STRING_CLASS_ID,
  type HostIdValue,
} from "./host-runtime.js";

export interface LocalSlotDebugInfo {
  readonly name: string;
  readonly reg: number;
}

export interface CompiledJavaArtifact {
  readonly program: CompiledProgram;
  readonly stringLiterals: readonly string[];
  readonly classNamesById: readonly string[];
  readonly classFieldNamesById: readonly (readonly string[])[];
  readonly functionLocalSlotsById: Readonly<Record<number, readonly LocalSlotDebugInfo[]>>;
  readonly entryClassName: string;
  readonly mainMethodId: string;
  readonly diagnostics: readonly Diagnostic[];
}

interface ClassLayoutInfo {
  readonly classId: number;
  readonly classSym: ClassSymbol;
  readonly fieldIndices: Map<string, number>;
  readonly fieldKinds: FieldKindValue[];
}

interface LoopTarget {
  readonly breakLabel: number;
  readonly continueLabel: number | null;
}

class RegAllocator {
  private top: number;
  private readonly fb: FunctionBuilder;
  private readonly scopes: Map<string, number>[] = [new Map()];
  private readonly scopeWatermarks: number[] = [];
  readonly debugLocals: LocalSlotDebugInfo[] = [];

  constructor(fb: FunctionBuilder, initialRegCount: number) {
    this.fb = fb;
    this.top = initialRegCount;
    fb.ensureRegs(Math.max(1, initialRegCount));
  }

  get currentTop(): number {
    return this.top;
  }

  pushScope(): void {
    this.scopeWatermarks.push(this.top);
    this.scopes.push(new Map());
  }

  popScope(): void {
    if (this.scopes.length > 1) {
      this.scopes.pop();
      const wm = this.scopeWatermarks.pop();
      if (wm !== undefined) {
        this.top = wm;
      }
    }
  }

  bindLocal(name: string, reg?: number): number {
    const r = reg ?? this.allocTemp();
    this.scopes[this.scopes.length - 1]!.set(name, r);
    this.debugLocals.push({ name, reg: r });
    return r;
  }

  lookupLocal(name: string): number {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const r = this.scopes[i]!.get(name);
      if (r !== undefined) return r;
    }
    throw new Error(`Compiler error: unbound local '${name}'`);
  }

  tryLookupLocal(name: string): number | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const r = this.scopes[i]!.get(name);
      if (r !== undefined) return r;
    }
    return undefined;
  }

  allocTemp(): number {
    const r = this.top++;
    if (r >= 255) {
      throw new Error("Compiler error: function exceeded 255 register limit");
    }
    this.fb.ensureRegs(this.top);
    return r;
  }

  allocWindow(size: number): number {
    const count = Math.max(1, size);
    const base = this.top;
    this.top += count;
    if (this.top > 255) {
      throw new Error("Compiler error: function exceeded 255 register limit");
    }
    this.fb.ensureRegs(this.top);
    return base;
  }

  restoreTop(saved: number): void {
    this.top = saved;
  }
}

function javaTypeToFieldKind(t: JavaType): FieldKindValue {
  if (t.kind === "primitive") {
    if (t.name === "long") return FieldKind.LONG;
    if (t.name === "double") return FieldKind.DOUBLE;
    return FieldKind.INT;
  }
  return FieldKind.REF;
}

function findDirectToken(node: SyntaxNode, kind: TokenKind): SyntaxToken | null {
  for (const tok of node.tokens()) {
    if (tok.kind === kind) return tok;
  }
  return null;
}

function findDirectChild(node: SyntaxNode, kind: SyntaxKind): SyntaxNode | null {
  for (const child of node.children()) {
    if (child.kind === kind) return child;
  }
  return null;
}

function isStatementKind(kind: SyntaxKind): boolean {
  return (
    kind === SyntaxKind.Block ||
    kind === SyntaxKind.LocalVarDeclStmt ||
    kind === SyntaxKind.IfStmt ||
    kind === SyntaxKind.WhileStmt ||
    kind === SyntaxKind.DoWhileStmt ||
    kind === SyntaxKind.ForStmt ||
    kind === SyntaxKind.EnhancedForStmt ||
    kind === SyntaxKind.SwitchStmt ||
    kind === SyntaxKind.TryStmt ||
    kind === SyntaxKind.ReturnStmt ||
    kind === SyntaxKind.ThrowStmt ||
    kind === SyntaxKind.BreakStmt ||
    kind === SyntaxKind.ContinueStmt ||
    kind === SyntaxKind.ExprStmt ||
    kind === SyntaxKind.EmptyStmt ||
    kind === SyntaxKind.YieldStmt
  );
}

// ---------------------------------------------------------------------------
// Literal Parsing Helpers
// ---------------------------------------------------------------------------

function parseIntLiteral(raw: string): number {
  const clean = raw.replace(/_/g, "");
  const neg = clean.startsWith("-");
  const mag = neg ? clean.slice(1) : clean;
  let val: bigint;
  if (mag.startsWith("0x") || mag.startsWith("0X")) {
    val = BigInt(mag);
  } else if (mag.startsWith("0b") || mag.startsWith("0B")) {
    val = BigInt(mag);
  } else if (mag.length > 1 && mag.startsWith("0") && /^[0-7]+$/.test(mag)) {
    val = BigInt(`0o${mag.slice(1)}`);
  } else {
    val = BigInt(mag);
  }
  if (neg) val = -val;
  return Number(BigInt.asIntN(32, val));
}

function parseLongLiteral(raw: string): bigint {
  const clean = raw.replace(/_/g, "").replace(/[lL]$/, "");
  const neg = clean.startsWith("-");
  const mag = neg ? clean.slice(1) : clean;
  let val: bigint;
  if (mag.startsWith("0x") || mag.startsWith("0X")) {
    val = BigInt(mag);
  } else if (mag.startsWith("0b") || mag.startsWith("0B")) {
    val = BigInt(mag);
  } else if (mag.length > 1 && mag.startsWith("0") && /^[0-7]+$/.test(mag)) {
    val = BigInt(`0o${mag.slice(1)}`);
  } else {
    val = BigInt(mag);
  }
  if (neg) val = -val;
  return BigInt.asIntN(64, val);
}

function parseDoubleLiteral(raw: string): number {
  const clean = raw.replace(/_/g, "").replace(/[dDfF]$/, "");
  return Number(clean);
}

function unescapeJavaString(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[++i]!;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "\\":
          out += "\\";
          break;
        case '"':
          out += '"';
          break;
        case "'":
          out += "'";
          break;
        case "0":
          out += "\0";
          break;
        case "u": {
          const hex = inner.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
          } else {
            out += "\\u";
          }
          break;
        }
        default:
          out += next;
          break;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseStringLiteral(raw: string): string {
  if (raw.startsWith('"""') && raw.endsWith('"""') && raw.length >= 6) {
    let body = raw.slice(3, -3);
    if (body.startsWith("\r\n")) body = body.slice(2);
    else if (body.startsWith("\n")) body = body.slice(1);
    return unescapeJavaString(body);
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return unescapeJavaString(raw.slice(1, -1));
  }
  return raw;
}

function parseCharLiteral(raw: string): number {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    const unescaped = unescapeJavaString(raw.slice(1, -1));
    return unescaped.length > 0 ? unescaped.charCodeAt(0) : 0;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Compiler Class
// ---------------------------------------------------------------------------

class JavaBytecodeCompiler {
  private readonly model: SemanticModel;
  private readonly pb = new ProgramBuilder();
  private readonly stringLiterals: string[] = [];
  private readonly stringLiteralMap = new Map<string, number>();
  private readonly classNamesById: string[] = [];
  private readonly classFieldNamesById: string[][] = [];
  private readonly functionLocalSlotsById: Record<number, readonly LocalSlotDebugInfo[]> = {};
  private readonly classLayouts = new Map<string, ClassLayoutInfo>();
  private readonly staticFieldIndex = new Map<string, number>();
  private readonly staticFieldsOrdered: FieldSymbol[] = [];

  private readonly methodFnIds = new Map<string, number>();
  private readonly ctorFnIds = new Map<string, number>();
  private readonly vdispatchFnIds = new Map<string, number>();
  private readonly pendingVdispatch: {
    readonly key: string;
    readonly baseClass: string;
    readonly methodSym: MethodSymbol;
    readonly fb: FunctionBuilder;
  }[] = [];
  private readonly pendingObjectVdispatch: {
    readonly kind: "equals" | "toString" | "hashCode";
    readonly fb: FunctionBuilder;
  }[] = [];

  private readonly intConstCache = new Map<number, number>();
  private readonly longConstCache = new Map<bigint, number>();
  private readonly doubleConstCache = new Map<number, number>();

  // Per-function compilation state
  private currentUri: FileUri = "";
  private currentClass: ClassSymbol | null = null;
  private currentReturnType: JavaType = TYPE_VOID;
  private loopStack: LoopTarget[] = [];
  private yieldTargets: { readonly dst: number; readonly exprType: JavaType; readonly endLabel: number }[] = [];

  constructor(model: SemanticModel) {
    this.model = model;
  }

  compile(): CompiledJavaArtifact {
    this.pb.setHostFunctionCount(HostId.HOST_COUNT);

    // 1. Register built-in class 0 (String) and class 1 (Statics)
    const strId = this.pb.addClass("String", [FieldKind.INT]);
    if (strId !== STRING_CLASS_ID) {
      throw new Error("Expected String classId 0");
    }
    this.classNamesById.push("String");
    this.classFieldNamesById.push(["$strIdx"]);

    // Collect all static fields across all classes
    const staticFieldKinds: FieldKindValue[] = [];
    for (const cls of this.model.classes.values()) {
      for (const field of cls.fields.values()) {
        if (field.isStatic) {
          const idx = staticFieldKinds.length;
          staticFieldKinds.push(javaTypeToFieldKind(field.type));
          this.staticFieldIndex.set(`${cls.name}.${field.name}`, idx);
          this.staticFieldsOrdered.push(field);
        }
      }
    }
    const staticsId = this.pb.addClass("$Statics", staticFieldKinds);
    if (staticsId !== STATICS_CLASS_ID) {
      throw new Error("Expected Statics classId 1");
    }
    this.classNamesById.push("$Statics");
    this.classFieldNamesById.push(
      this.staticFieldsOrdered.map((f) => `${f.className}.${f.name}`),
    );

    const intId = this.pb.addClass("Integer", [FieldKind.INT]);
    if (intId !== INTEGER_CLASS_ID) {
      throw new Error("Expected Integer classId 2");
    }
    this.classNamesById.push("Integer");
    this.classFieldNamesById.push(["value"]);

    // 2. Register user classes in topological inheritance order (superclass before subclass)
    const orderedClasses = this.topologicalSortClasses();
    for (const cls of orderedClasses) {
      const fieldIndices = new Map<string, number>();
      const fieldKinds: FieldKindValue[] = [];

      // Copy superclass field prefix first
      if (cls.superClassName !== null) {
        const superLayout = this.classLayouts.get(cls.superClassName);
        if (superLayout) {
          for (const [fName, fIdx] of superLayout.fieldIndices.entries()) {
            fieldIndices.set(fName, fIdx);
          }
          for (const fk of superLayout.fieldKinds) {
            fieldKinds.push(fk);
          }
        }
      }

      // Append this class's own instance fields
      for (const field of cls.fields.values()) {
        if (field.isStatic) continue;
        const idx = fieldKinds.length;
        fieldIndices.set(field.name, idx);
        fieldKinds.push(javaTypeToFieldKind(field.type));
      }

      const classId = this.pb.addClass(cls.name, fieldKinds);
      this.classNamesById.push(cls.name);
      const orderedFieldNames = new Array<string>(fieldKinds.length);
      for (const [fName, fIdx] of fieldIndices.entries()) {
        orderedFieldNames[fIdx] = fName;
      }
      this.classFieldNamesById.push(orderedFieldNames);
      this.classLayouts.set(cls.name, {
        classId,
        classSym: cls,
        fieldIndices,
        fieldKinds,
      });
    }

    // 3. Find entry `main` method
    const entryMain = this.findMainMethod();

    // 4. Reserve FunctionBuilder IDs: function 0 = $entry, then all constructors & methods
    const entryFb = this.pb.addFunction("$entry", 0, 8);
    this.pb.setEntryFunction(0);

    const ctorBuilders = new Map<string, FunctionBuilder>();
    const methodBuilders = new Map<string, FunctionBuilder>();

    for (const cls of orderedClasses) {
      for (const ctor of cls.constructors) {
        const paramCount = 1 + ctor.params.length; // r0 = this
        const fb = this.pb.addFunction(ctor.id, paramCount, Math.max(paramCount, 4));
        const fnId = this.getNextFnIdFromBuilder(ctorBuilders.size + methodBuilders.size + 1);
        this.ctorFnIds.set(ctor.id, fnId);
        ctorBuilders.set(ctor.id, fb);
      }
      for (const method of cls.methods) {
        const paramCount = (method.isStatic ? 0 : 1) + method.params.length;
        const fb = this.pb.addFunction(method.id, paramCount, Math.max(paramCount, 4));
        const fnId = this.getNextFnIdFromBuilder(ctorBuilders.size + methodBuilders.size + 1);
        this.methodFnIds.set(method.id, fnId);
        methodBuilders.set(method.id, fb);
      }
    }

    // 5. Compile $entry
    this.compileEntry(entryFb, entryMain);

    // 6. Compile all constructors & methods
    for (const cls of orderedClasses) {
      this.currentClass = cls;
      this.currentUri = cls.uri;
      for (const ctor of cls.constructors) {
        this.compileConstructor(ctorBuilders.get(ctor.id)!, cls, ctor);
      }
      for (const method of cls.methods) {
        this.compileMethod(methodBuilders.get(method.id)!, cls, method);
      }
    }

    // 7. Compile all generated virtual dispatch stubs
    while (this.pendingVdispatch.length > 0) {
      const job = this.pendingVdispatch.shift()!;
      this.compileVirtualDispatchStub(job.fb, job.baseClass, job.methodSym);
    }
    while (this.pendingObjectVdispatch.length > 0) {
      const job = this.pendingObjectVdispatch.shift()!;
      this.compileObjectVirtualDispatchStub(job.fb, job.kind);
    }

    const program = this.pb.build();
    const verification = verifyProgram(program);
    if (!verification.ok) {
      const first = verification.errors[0];
      throw new Error(
        `Internal compiler error: generated invalid bytecode: ${first?.message ?? "unknown"}`,
      );
    }

    return {
      program,
      stringLiterals: this.stringLiterals,
      classNamesById: this.classNamesById,
      classFieldNamesById: this.classFieldNamesById,
      functionLocalSlotsById: this.functionLocalSlotsById,
      entryClassName: entryMain.className,
      mainMethodId: entryMain.id,
      diagnostics: this.model.diagnostics,
    };
  }

  private getNextFnIdFromBuilder(id: number): number {
    return id;
  }

  private topologicalSortClasses(): ClassSymbol[] {
    const result: ClassSymbol[] = [];
    const visited = new Set<string>();
    const visit = (cls: ClassSymbol): void => {
      if (visited.has(cls.name)) return;
      visited.add(cls.name);
      if (cls.superClassName !== null) {
        const sup = this.model.classes.get(cls.superClassName);
        if (sup) visit(sup);
      }
      result.push(cls);
    };
    for (const cls of this.model.classes.values()) {
      visit(cls);
    }
    return result;
  }

  private findMainMethod(): MethodSymbol {
    // Prefer `Main.main` or `$CompactMain.main` or any class with `main`
    const preferred = [
      this.model.classes.get("$CompactMain"),
      this.model.classes.get("Main"),
      ...this.model.classes.values(),
    ];
    for (const cls of preferred) {
      if (!cls) continue;
      for (const m of cls.methods) {
        if (m.name === "main" && isVoidType(m.returnType)) {
          if (m.params.length === 0 || m.params.length === 1) {
            return m;
          }
        }
      }
    }
    throw new Error("Keine Einstiegsmethode 'main' gefunden.");
  }

  // -------------------------------------------------------------------------
  // Constant Pool Helpers
  // -------------------------------------------------------------------------

  private addStringLiteral(text: string): number {
    const existing = this.stringLiteralMap.get(text);
    if (existing !== undefined) return existing;
    const idx = this.stringLiterals.length;
    this.stringLiterals.push(text);
    this.stringLiteralMap.set(text, idx);
    return idx;
  }

  private emitLoadInt(fb: FunctionBuilder, dst: number, value: number): void {
    const v = value | 0;
    if (v >= -32768 && v <= 32767) {
      fb.emitAsBx(OpCode.LOAD_INT_IMM, dst, v);
      return;
    }
    let idx = this.intConstCache.get(v);
    if (idx === undefined) {
      idx = this.pb.addIntConst(v);
      this.intConstCache.set(v, idx);
    }
    fb.emitABx(OpCode.LOAD_CONST, dst, idx);
  }

  private emitLoadLong(fb: FunctionBuilder, dst: number, value: bigint): void {
    const v = BigInt.asIntN(64, value);
    let idx = this.longConstCache.get(v);
    if (idx === undefined) {
      idx = this.pb.addLongConst(v);
      this.longConstCache.set(v, idx);
    }
    fb.emitABx(OpCode.LOAD_CONST, dst, idx);
  }

  private emitLoadDouble(fb: FunctionBuilder, dst: number, value: number): void {
    let idx = this.doubleConstCache.get(value);
    if (idx === undefined) {
      idx = this.pb.addDoubleConst(value);
      this.doubleConstCache.set(value, idx);
    }
    fb.emitABx(OpCode.LOAD_CONST, dst, idx);
  }

  private emitLoadStringLiteral(fb: FunctionBuilder, regs: RegAllocator, dst: number, text: string): void {
    const strIdx = this.addStringLiteral(text);
    const saved = regs.currentTop;
    const win = regs.allocWindow(1);
    this.emitLoadInt(fb, win, strIdx);
    fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.STR_CONST);
    fb.emitABC(OpCode.MOV, dst, win, 0);
    regs.restoreTop(saved);
  }

  // -------------------------------------------------------------------------
  // Entry Function, Constructors & Methods
  // -------------------------------------------------------------------------

  private compileEntry(fb: FunctionBuilder, mainMethod: MethodSymbol): void {
    const regs = new RegAllocator(fb, 1);
    // Keep $Statics object alive in r0 for the entire program lifetime (GC root!)
    fb.emitABx(OpCode.NEW_OBJ, 0, STATICS_CLASS_ID);
    const saved = regs.currentTop;
    const win = regs.allocWindow(1);
    fb.emitABC(OpCode.MOV, win, 0, 0);
    fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.SET_STATICS_OBJ);
    regs.restoreTop(saved);

    // Initialize enum constant singletons in declaration order before static field initializers
    for (const cls of this.model.classes.values()) {
      if (!cls.isEnum || !cls.enumConstants || cls.enumConstants.length === 0) continue;
      const layout = this.classLayouts.get(cls.name);
      if (!layout) continue;
      const nameFieldIdx = layout.fieldIndices.get("$name")!;
      const ordinalFieldIdx = layout.fieldIndices.get("$ordinal")!;
      this.currentUri = cls.uri;
      this.currentClass = cls;

      for (const ec of cls.enumConstants) {
        const eSaved = regs.currentTop;
        const instReg = regs.allocTemp();
        fb.emitABx(OpCode.NEW_OBJ, instReg, layout.classId);

        const nameReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, nameReg, ec.name);
        fb.emitABC(OpCode.SET_FIELD, instReg, nameFieldIdx, nameReg);

        const ordReg = regs.allocTemp();
        this.emitLoadInt(fb, ordReg, ec.ordinal);
        fb.emitABC(OpCode.SET_FIELD, instReg, ordinalFieldIdx, ordReg);

        const resolved = this.model.resolvedSymbols.get(makeNodeKey(cls.uri, ec.nodeId));
        const ctor =
          resolved?.kind === "constructor"
            ? resolved.symbol
            : cls.constructors.find((c) => c.params.length === 0) ?? null;

        if (ctor !== null) {
          const argNodes = ec.argListNode ? ec.argListNode.children() : [];
          const argTemps: number[] = [];
          for (let i = 0; i < argNodes.length; i++) {
            const tmp = regs.allocTemp();
            const actualType = this.compileExpression(fb, regs, argNodes[i]!, tmp);
            const paramType = ctor.params[i]?.type ?? actualType;
            this.emitConvert(fb, regs, tmp, tmp, actualType, paramType);
            argTemps.push(tmp);
          }
          const win = regs.allocWindow(1 + argTemps.length);
          fb.emitABC(OpCode.MOV, win, instReg, 0);
          for (let i = 0; i < argTemps.length; i++) {
            fb.emitABC(OpCode.MOV, win + 1 + i, argTemps[i]!, 0);
          }
          fb.emitABx(OpCode.CALL, win, this.ctorFnIds.get(ctor.id)!);
        }

        const staticIdx = this.staticFieldIndex.get(`${cls.name}.${ec.name}`)!;
        fb.emitABC(OpCode.SET_FIELD, 0, staticIdx, instReg);
        regs.restoreTop(eSaved);
      }
    }

    // Run all static field initializers
    for (const field of this.staticFieldsOrdered) {
      if (field.initializerNode === null) continue;
      this.currentUri = field.uri;
      this.currentClass = this.model.classes.get(field.className) ?? null;
      const fSaved = regs.currentTop;
      const valReg = regs.allocTemp();
      const initType = this.compileInitializer(fb, regs, field.initializerNode, field.type, valReg);
      this.emitConvert(fb, regs, valReg, valReg, initType, field.type);
      const fieldIdx = this.staticFieldIndex.get(`${field.className}.${field.name}`)!;
      fb.emitABC(OpCode.SET_FIELD, 0, fieldIdx, valReg);
      regs.restoreTop(fSaved);
    }

    // Invoke `main`
    const mainFnId = this.methodFnIds.get(mainMethod.id)!;
    const argCount = (mainMethod.isStatic ? 0 : 1) + mainMethod.params.length;
    const callWin = regs.allocWindow(Math.max(1, argCount));
    let slot = callWin;
    if (!mainMethod.isStatic) {
      // Compact source instance `void main()` -> allocate receiver and call its default ctor
      const clsLayout = this.classLayouts.get(mainMethod.className)!;
      fb.emitABx(OpCode.NEW_OBJ, slot, clsLayout.classId);
      const ctor = clsLayout.classSym.constructors.find((c) => c.params.length === 0);
      if (ctor) {
        const cSaved = regs.currentTop;
        const cWin = regs.allocWindow(1);
        fb.emitABC(OpCode.MOV, cWin, slot, 0);
        fb.emitABx(OpCode.CALL, cWin, this.ctorFnIds.get(ctor.id)!);
        regs.restoreTop(cSaved);
      }
      slot++;
    }
    if (mainMethod.params.length === 1) {
      // `String[] args` -> empty array
      const lenReg = regs.allocTemp();
      this.emitLoadInt(fb, lenReg, 0);
      fb.emitABC(OpCode.NEW_REF_ARRAY, slot, lenReg, 0);
    }
    fb.emitABx(OpCode.CALL, callWin, mainFnId);
    fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
  }

  private compileConstructor(
    fb: FunctionBuilder,
    cls: ClassSymbol,
    ctor: ConstructorSymbol,
  ): void {
    this.currentUri = ctor.uri;
    this.currentClass = cls;
    this.currentReturnType = TYPE_VOID;
    this.loopStack = [];

    const paramCount = 1 + ctor.params.length;
    const regs = new RegAllocator(fb, paramCount);
    regs.debugLocals.push({ name: "this", reg: 0 });
    for (let i = 0; i < ctor.params.length; i++) {
      regs.bindLocal(ctor.params[i]!.name, i + 1);
    }

    if (ctor.isSyntheticRecordCtor && cls.recordComponents !== undefined) {
      const layout = this.classLayouts.get(cls.name)!;
      for (let i = 0; i < cls.recordComponents.length; i++) {
        const comp = cls.recordComponents[i]!;
        const idx = layout.fieldIndices.get(comp.name)!;
        fb.emitABC(OpCode.SET_FIELD, 0, idx, i + 1);
      }
      fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
      const ctorFnId = this.ctorFnIds.get(ctor.id);
      if (ctorFnId !== undefined) {
        this.functionLocalSlotsById[ctorFnId] = regs.debugLocals;
      }
      return;
    }

    const stmts = ctor.bodyNode ? ctor.bodyNode.children() : [];
    let startIdx = 0;
    let delegatingThis = false;
    let explicitSuper = false;

    if (stmts.length > 0 && stmts[0]!.kind === SyntaxKind.ExprStmt) {
      const expr = stmts[0]!.children()[0];
      if (expr && expr.kind === SyntaxKind.CallExpr) {
        const sym = this.model.resolvedSymbols.get(makeNodeKey(this.currentUri, expr.id));
        if (sym?.kind === "ctor_chain") {
          startIdx = 1;
          if (sym.kindName === "this") {
            delegatingThis = true;
            if (sym.symbol) {
              this.emitConstructorCallArgs(fb, regs, expr, 0, sym.symbol);
            }
          } else {
            explicitSuper = true;
            if (sym.symbol) {
              this.emitConstructorCallArgs(fb, regs, expr, 0, sym.symbol);
            }
          }
        }
      }
    }

    if (!delegatingThis) {
      if (!explicitSuper && cls.superClassName !== null) {
        const superCls = this.model.classes.get(cls.superClassName);
        const superCtor = superCls?.constructors.find((c) => c.params.length === 0);
        if (superCtor) {
          const saved = regs.currentTop;
          const win = regs.allocWindow(1);
          fb.emitABC(OpCode.MOV, win, 0, 0);
          fb.emitABx(OpCode.CALL, win, this.ctorFnIds.get(superCtor.id)!);
          regs.restoreTop(saved);
        }
      }

      // Initialize this class's instance fields
      const layout = this.classLayouts.get(cls.name)!;
      for (const field of cls.fields.values()) {
        if (field.isStatic || field.initializerNode === null) continue;
        const saved = regs.currentTop;
        const valReg = regs.allocTemp();
        const initType = this.compileInitializer(fb, regs, field.initializerNode, field.type, valReg);
        this.emitConvert(fb, regs, valReg, valReg, initType, field.type);
        const idx = layout.fieldIndices.get(field.name)!;
        fb.emitABC(OpCode.SET_FIELD, 0, idx, valReg);
        regs.restoreTop(saved);
      }
    }

    for (let i = startIdx; i < stmts.length; i++) {
      this.compileStatement(fb, regs, stmts[i]!);
    }

    if (ctor.isCompactRecordCtor && cls.recordComponents !== undefined) {
      const layout = this.classLayouts.get(cls.name)!;
      for (const comp of cls.recordComponents) {
        const idx = layout.fieldIndices.get(comp.name)!;
        const paramReg = regs.lookupLocal(comp.name);
        fb.emitABC(OpCode.SET_FIELD, 0, idx, paramReg);
      }
    }

    fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
    const ctorFnId = this.ctorFnIds.get(ctor.id);
    if (ctorFnId !== undefined) {
      this.functionLocalSlotsById[ctorFnId] = regs.debugLocals;
    }
  }

  private emitConstructorCallArgs(
    fb: FunctionBuilder,
    regs: RegAllocator,
    callNode: SyntaxNode,
    thisReg: number,
    ctor: ConstructorSymbol,
  ): void {
    const argList = findDirectChild(callNode, SyntaxKind.ArgumentList);
    const argNodes = argList ? argList.children() : [];
    const saved = regs.currentTop;
    const argTemps: number[] = [];
    for (let i = 0; i < argNodes.length; i++) {
      const tmp = regs.allocTemp();
      const actualType = this.compileExpression(fb, regs, argNodes[i]!, tmp);
      const paramType = ctor.params[i]?.type ?? actualType;
      this.emitConvert(fb, regs, tmp, tmp, actualType, paramType);
      argTemps.push(tmp);
    }
    const win = regs.allocWindow(1 + argTemps.length);
    fb.emitABC(OpCode.MOV, win, thisReg, 0);
    for (let i = 0; i < argTemps.length; i++) {
      fb.emitABC(OpCode.MOV, win + 1 + i, argTemps[i]!, 0);
    }
    fb.emitABx(OpCode.CALL, win, this.ctorFnIds.get(ctor.id)!);
    regs.restoreTop(saved);
  }

  private compileSyntheticMethod(
    fb: FunctionBuilder,
    cls: ClassSymbol,
    method: MethodSymbol,
  ): void {
    const sk = method.syntheticKind!;
    const layout = this.classLayouts.get(cls.name)!;
    const paramBase = method.isStatic ? 0 : 1;
    const paramCount = paramBase + method.params.length;
    const regs = new RegAllocator(fb, Math.max(1, paramCount));

    switch (sk.kind) {
      case "record_accessor": {
        const dst = regs.allocTemp();
        const idx = layout.fieldIndices.get(sk.componentName)!;
        fb.emitABC(OpCode.GET_FIELD, dst, 0, idx);
        fb.emitABC(OpCode.RET, dst, 0, 0);
        return;
      }

      case "record_equals": {
        // r0 = this, r1 = other
        const retTrue = fb.createLabel();
        const retFalse = fb.createLabel();
        const dst = regs.allocTemp();

        // Same reference -> true
        fb.emitCondJmp(OpCode.JMP_IEQ, 0, 1, retTrue);
        // other == null -> false
        fb.emitJmpIfZero(1, retFalse);

        // Exact runtime class check via GET_HEAP_TAG
        const tagReg = regs.allocTemp();
        const expTagReg = regs.allocTemp();
        const diffReg = regs.allocTemp();
        fb.emitABC(OpCode.GET_HEAP_TAG, tagReg, 1, 0);
        this.emitLoadInt(fb, expTagReg, 1000 + layout.classId);
        fb.emitABC(OpCode.ISUB, diffReg, tagReg, expTagReg);
        fb.emitJmpIfNz(diffReg, retFalse);

        const components = cls.recordComponents ?? [];
        for (const comp of components) {
          const cSaved = regs.currentTop;
          const fIdx = layout.fieldIndices.get(comp.name)!;
          const aReg = regs.allocTemp();
          const bReg = regs.allocTemp();
          fb.emitABC(OpCode.GET_FIELD, aReg, 0, fIdx);
          fb.emitABC(OpCode.GET_FIELD, bReg, 1, fIdx);

          if (comp.type.kind === "primitive") {
            if (comp.type.name === "long") {
              const cmpReg = regs.allocTemp();
              fb.emitABC(OpCode.LCMP, cmpReg, aReg, bReg);
              fb.emitJmpIfNz(cmpReg, retFalse);
            } else if (comp.type.name === "double") {
              const win = regs.allocWindow(2);
              fb.emitABC(OpCode.MOV, win, aReg, 0);
              fb.emitABC(OpCode.MOV, win + 1, bReg, 0);
              fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.DOUBLE_EQUALS_BITS);
              fb.emitJmpIfZero(win, retFalse);
            } else {
              fb.emitCondJmp(OpCode.JMP_INE, aReg, bReg, retFalse);
            }
          } else {
            // Reference component: Objects.equals(a, b)
            const nextComp = fb.createLabel();
            fb.emitCondJmp(OpCode.JMP_IEQ, aReg, bReg, nextComp);
            fb.emitJmpIfZero(aReg, retFalse);
            const eqFnId = this.getOrCreateObjectVirtualDispatch("equals");
            const win = regs.allocWindow(2);
            fb.emitABC(OpCode.MOV, win, aReg, 0);
            fb.emitABC(OpCode.MOV, win + 1, bReg, 0);
            fb.emitABx(OpCode.CALL, win, eqFnId);
            fb.emitJmpIfZero(win, retFalse);
            fb.bindLabel(nextComp);
          }
          regs.restoreTop(cSaved);
        }

        fb.bindLabel(retTrue);
        this.emitLoadInt(fb, dst, 1);
        fb.emitABC(OpCode.RET, dst, 0, 0);

        fb.bindLabel(retFalse);
        this.emitLoadInt(fb, dst, 0);
        fb.emitABC(OpCode.RET, dst, 0, 0);
        return;
      }

      case "record_hashCode": {
        const hReg = regs.allocTemp();
        const c31Reg = regs.allocTemp();
        this.emitLoadInt(fb, hReg, 0);
        this.emitLoadInt(fb, c31Reg, 31);

        const components = cls.recordComponents ?? [];
        for (const comp of components) {
          const cSaved = regs.currentTop;
          const fIdx = layout.fieldIndices.get(comp.name)!;
          const valReg = regs.allocTemp();
          const compHashReg = regs.allocTemp();
          fb.emitABC(OpCode.GET_FIELD, valReg, 0, fIdx);

          if (comp.type.kind === "primitive") {
            if (comp.type.name === "boolean") {
              const falseLbl = fb.createLabel();
              const endLbl = fb.createLabel();
              fb.emitJmpIfZero(valReg, falseLbl);
              this.emitLoadInt(fb, compHashReg, 1231);
              fb.emitJmp(endLbl);
              fb.bindLabel(falseLbl);
              this.emitLoadInt(fb, compHashReg, 1237);
              fb.bindLabel(endLbl);
            } else if (comp.type.name === "long") {
              const shiftReg = regs.allocTemp();
              const hiReg = regs.allocTemp();
              const xorReg = regs.allocTemp();
              this.emitLoadInt(fb, shiftReg, 32);
              fb.emitABC(OpCode.LUSHR, hiReg, valReg, shiftReg);
              fb.emitABC(OpCode.LXOR, xorReg, valReg, hiReg);
              fb.emitABC(OpCode.L2I, compHashReg, xorReg, 0);
            } else if (comp.type.name === "double") {
              const win = regs.allocWindow(1);
              fb.emitABC(OpCode.MOV, win, valReg, 0);
              fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.DOUBLE_HASH_CODE);
              fb.emitABC(OpCode.MOV, compHashReg, win, 0);
            } else {
              fb.emitABC(OpCode.MOV, compHashReg, valReg, 0);
            }
          } else {
            const nullLbl = fb.createLabel();
            const endLbl = fb.createLabel();
            fb.emitJmpIfZero(valReg, nullLbl);
            const hashFnId = this.getOrCreateObjectVirtualDispatch("hashCode");
            const win = regs.allocWindow(1);
            fb.emitABC(OpCode.MOV, win, valReg, 0);
            fb.emitABx(OpCode.CALL, win, hashFnId);
            fb.emitABC(OpCode.MOV, compHashReg, win, 0);
            fb.emitJmp(endLbl);
            fb.bindLabel(nullLbl);
            this.emitLoadInt(fb, compHashReg, 0);
            fb.bindLabel(endLbl);
          }

          fb.emitABC(OpCode.IMUL, hReg, hReg, c31Reg);
          fb.emitABC(OpCode.IADD, hReg, hReg, compHashReg);
          regs.restoreTop(cSaved);
        }

        fb.emitABC(OpCode.RET, hReg, 0, 0);
        return;
      }

      case "record_toString": {
        const accReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, accReg, `${cls.name}[`);

        const components = cls.recordComponents ?? [];
        for (let i = 0; i < components.length; i++) {
          const comp = components[i]!;
          const cSaved = regs.currentTop;
          const prefixReg = regs.allocTemp();
          this.emitLoadStringLiteral(
            fb,
            regs,
            prefixReg,
            i === 0 ? `${comp.name}=` : `, ${comp.name}=`,
          );
          const win1 = regs.allocWindow(2);
          fb.emitABC(OpCode.MOV, win1, accReg, 0);
          fb.emitABC(OpCode.MOV, win1 + 1, prefixReg, 0);
          fb.emitABC(OpCode.CALL_HOST, win1, 2, HostId.STR_CONCAT);
          fb.emitABC(OpCode.MOV, accReg, win1, 0);

          const fIdx = layout.fieldIndices.get(comp.name)!;
          const valReg = regs.allocTemp();
          const valStrReg = regs.allocTemp();
          fb.emitABC(OpCode.GET_FIELD, valReg, 0, fIdx);
          this.emitToString(fb, regs, valStrReg, valReg, comp.type);

          const win2 = regs.allocWindow(2);
          fb.emitABC(OpCode.MOV, win2, accReg, 0);
          fb.emitABC(OpCode.MOV, win2 + 1, valStrReg, 0);
          fb.emitABC(OpCode.CALL_HOST, win2, 2, HostId.STR_CONCAT);
          fb.emitABC(OpCode.MOV, accReg, win2, 0);
          regs.restoreTop(cSaved);
        }

        const closeReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, closeReg, "]");
        const winEnd = regs.allocWindow(2);
        fb.emitABC(OpCode.MOV, winEnd, accReg, 0);
        fb.emitABC(OpCode.MOV, winEnd + 1, closeReg, 0);
        fb.emitABC(OpCode.CALL_HOST, winEnd, 2, HostId.STR_CONCAT);
        fb.emitABC(OpCode.RET, winEnd, 0, 0);
        return;
      }

      case "enum_name":
      case "enum_toString": {
        const dst = regs.allocTemp();
        const idx = layout.fieldIndices.get("$name")!;
        fb.emitABC(OpCode.GET_FIELD, dst, 0, idx);
        fb.emitABC(OpCode.RET, dst, 0, 0);
        return;
      }

      case "enum_ordinal": {
        const dst = regs.allocTemp();
        const idx = layout.fieldIndices.get("$ordinal")!;
        fb.emitABC(OpCode.GET_FIELD, dst, 0, idx);
        fb.emitABC(OpCode.RET, dst, 0, 0);
        return;
      }

      case "enum_values": {
        const constants = cls.enumConstants ?? [];
        const lenReg = regs.allocTemp();
        const arrReg = regs.allocTemp();
        this.emitLoadInt(fb, lenReg, constants.length);
        fb.emitABC(OpCode.NEW_REF_ARRAY, arrReg, lenReg, 0);

        const staticsReg = regs.allocTemp();
        const sWin = regs.allocWindow(1);
        fb.emitABC(OpCode.CALL_HOST, sWin, 0, HostId.GET_STATICS_OBJ);
        fb.emitABC(OpCode.MOV, staticsReg, sWin, 0);

        const idxReg = regs.allocTemp();
        const elemReg = regs.allocTemp();
        for (let i = 0; i < constants.length; i++) {
          const ec = constants[i]!;
          const staticIdx = this.staticFieldIndex.get(`${cls.name}.${ec.name}`)!;
          fb.emitABC(OpCode.GET_FIELD, elemReg, staticsReg, staticIdx);
          this.emitLoadInt(fb, idxReg, i);
          fb.emitABC(OpCode.AASTORE, arrReg, idxReg, elemReg);
        }
        fb.emitABC(OpCode.RET, arrReg, 0, 0);
        return;
      }

      case "enum_valueOf": {
        // r0 = String name
        const notNullLabel = fb.createLabel();
        fb.emitJmpIfNz(0, notNullLabel);
        const npeMsgReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, npeMsgReg, "Name is null");
        const npeWin = regs.allocWindow(1);
        fb.emitABC(OpCode.MOV, npeWin, npeMsgReg, 0);
        fb.emitABC(OpCode.CALL_HOST, npeWin, 1, HostId.TRAP_NULL_POINTER);

        fb.bindLabel(notNullLabel);
        const staticsReg = regs.allocTemp();
        const sWin = regs.allocWindow(1);
        fb.emitABC(OpCode.CALL_HOST, sWin, 0, HostId.GET_STATICS_OBJ);
        fb.emitABC(OpCode.MOV, staticsReg, sWin, 0);

        const constants = cls.enumConstants ?? [];
        for (const ec of constants) {
          const nextLbl = fb.createLabel();
          const cSaved = regs.currentTop;
          const constNameReg = regs.allocTemp();
          this.emitLoadStringLiteral(fb, regs, constNameReg, ec.name);
          const eqWin = regs.allocWindow(2);
          fb.emitABC(OpCode.MOV, eqWin, 0, 0);
          fb.emitABC(OpCode.MOV, eqWin + 1, constNameReg, 0);
          fb.emitABC(OpCode.CALL_HOST, eqWin, 2, HostId.STR_EQUALS);
          fb.emitJmpIfZero(eqWin, nextLbl);

          const resReg = regs.allocTemp();
          const staticIdx = this.staticFieldIndex.get(`${cls.name}.${ec.name}`)!;
          fb.emitABC(OpCode.GET_FIELD, resReg, staticsReg, staticIdx);
          fb.emitABC(OpCode.RET, resReg, 0, 0);

          fb.bindLabel(nextLbl);
          regs.restoreTop(cSaved);
        }

        const prefixReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, prefixReg, `No enum constant ${cls.name}.`);
        const msgWin = regs.allocWindow(2);
        fb.emitABC(OpCode.MOV, msgWin, prefixReg, 0);
        fb.emitABC(OpCode.MOV, msgWin + 1, 0, 0);
        fb.emitABC(OpCode.CALL_HOST, msgWin, 2, HostId.STR_CONCAT);
        const trapWin = regs.allocWindow(1);
        fb.emitABC(OpCode.MOV, trapWin, msgWin, 0);
        fb.emitABC(OpCode.CALL_HOST, trapWin, 1, HostId.TRAP_ILLEGAL_ARGUMENT);
        fb.emitABC(OpCode.RET, 0, 0, 0);
        return;
      }
    }
  }

  private compileMethod(
    fb: FunctionBuilder,
    cls: ClassSymbol,
    method: MethodSymbol,
  ): void {
    this.currentUri = method.uri;
    this.currentClass = cls;
    this.currentReturnType = method.returnType;
    this.loopStack = [];

    if (method.syntheticKind !== undefined) {
      this.compileSyntheticMethod(fb, cls, method);
      return;
    }

    const paramBase = method.isStatic ? 0 : 1;
    const paramCount = paramBase + method.params.length;
    const regs = new RegAllocator(fb, paramCount);
    if (!method.isStatic) {
      regs.debugLocals.push({ name: "this", reg: 0 });
    }
    for (let i = 0; i < method.params.length; i++) {
      regs.bindLocal(method.params[i]!.name, paramBase + i);
    }

    if (method.bodyNode) {
      this.compileBlock(fb, regs, method.bodyNode);
    }

    const methodFnId = this.methodFnIds.get(method.id);
    if (methodFnId !== undefined) {
      this.functionLocalSlotsById[methodFnId] = regs.debugLocals;
    }

    if (isVoidType(method.returnType)) {
      fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
    } else {
      // Defensive terminator for verifier (unreachable if semantic CFG passed)
      const r = regs.allocTemp();
      this.emitDefaultValue(fb, r, method.returnType);
      fb.emitABC(OpCode.RET, r, 0, 0);
    }
  }

  private emitDefaultValue(fb: FunctionBuilder, dst: number, t: JavaType): void {
    if (t.kind === "primitive") {
      if (t.name === "long") this.emitLoadLong(fb, dst, 0n);
      else if (t.name === "double") this.emitLoadDouble(fb, dst, 0.0);
      else this.emitLoadInt(fb, dst, 0);
    } else {
      fb.emitABC(OpCode.LOAD_NULL, dst, 0, 0);
    }
  }

  // -------------------------------------------------------------------------
  // Virtual Dispatch Stubs
  // -------------------------------------------------------------------------

  private getOrCreateVirtualDispatch(
    baseClass: string,
    methodSym: MethodSymbol,
  ): { readonly fnId: number; readonly isMonomorphic: boolean } {
    const impls = this.collectConcreteImplementations(baseClass, methodSym);
    if (impls.length <= 1) {
      const target = impls[0]?.method ?? methodSym;
      return { fnId: this.methodFnIds.get(target.id)!, isMonomorphic: true };
    }

    const sig = `${methodSym.name}(${methodSym.params.map((p) => typeToString(p.type)).join(",")})`;
    const key = `${baseClass}::${sig}`;
    const existing = this.vdispatchFnIds.get(key);
    if (existing !== undefined) {
      return { fnId: existing, isMonomorphic: false };
    }

    const paramCount = 1 + methodSym.params.length;
    const fb = this.pb.addFunction(`$vdisp_${key}`, paramCount, paramCount + 4);
    const fnId =
      1 + this.ctorFnIds.size + this.methodFnIds.size + this.vdispatchFnIds.size;
    this.vdispatchFnIds.set(key, fnId);
    this.pendingVdispatch.push({ key, baseClass, methodSym, fb });
    return { fnId, isMonomorphic: false };
  }

  private collectConcreteImplementations(
    baseClass: string,
    methodSym: MethodSymbol,
  ): { readonly classId: number; readonly method: MethodSymbol }[] {
    const sig = `${methodSym.name}(${methodSym.params.map((p) => typeToString(p.type)).join(",")})`;
    const out: { readonly classId: number; readonly method: MethodSymbol }[] = [];
    for (const [clsName, layout] of this.classLayouts.entries()) {
      if (layout.classSym.isInterface) continue;
      if (!this.model.isSubtype(clsName, baseClass)) continue;
      const resolved =
        this.resolveMethodInHierarchy(clsName, sig) ??
        this.resolveBridgeMethodInHierarchy(clsName, baseClass, methodSym);
      if (resolved && (resolved.bodyNode !== null || resolved.syntheticKind !== undefined)) {
        out.push({ classId: layout.classId, method: resolved });
      }
    }
    return out;
  }

  private resolveMethodInHierarchy(className: string, sig: string): MethodSymbol | null {
    let cur = this.model.classes.get(className);
    while (cur !== undefined) {
      for (const m of cur.methods) {
        const mSig = `${m.name}(${m.params.map((p) => typeToString(p.type)).join(",")})`;
        if (mSig === sig) return m;
      }
      cur = cur.superClassName ? this.model.classes.get(cur.superClassName) : undefined;
    }
    return null;
  }

  private findSuperTypeArgs(subClassName: string, targetBaseName: string): readonly JavaType[] | null {
    const visited = new Set<string>();
    const queue: string[] = [subClassName];
    while (queue.length > 0) {
      const curName = queue.shift()!;
      if (visited.has(curName)) continue;
      visited.add(curName);
      const cur = this.model.classes.get(curName);
      if (!cur) continue;
      const direct = cur.superTypeArgs.get(targetBaseName);
      if (direct !== undefined && direct.length > 0) {
        return direct;
      }
      if (cur.superClassName !== null) queue.push(cur.superClassName);
      for (const iface of cur.interfaceNames) queue.push(iface);
    }
    return null;
  }

  private resolveBridgeMethodInHierarchy(
    className: string,
    baseClass: string,
    baseMethod: MethodSymbol,
  ): MethodSymbol | null {
    const baseCls = this.model.classes.get(baseClass);
    const typeArgs = this.findSuperTypeArgs(className, baseClass);
    if (baseCls && baseCls.typeParams.length > 0 && typeArgs !== null && typeArgs.length > 0) {
      const subst = new Map<string, JavaType>();
      const count = Math.min(baseCls.typeParams.length, typeArgs.length);
      for (let i = 0; i < count; i++) {
        subst.set(baseCls.typeParams[i]!.name, typeArgs[i]!);
      }
      const substitutedSig = `${baseMethod.name}(${baseMethod.params
        .map((p) => typeToString(substituteTypeParams(p.type, subst)))
        .join(",")})`;
      return this.resolveMethodInHierarchy(className, substitutedSig);
    }

    // Raw unparameterized implements/extends fallback
    const isSub = (a: string, b: string): boolean => this.model.isSubtype(a, b);
    let cur = this.model.classes.get(className);
    while (cur !== undefined) {
      for (const m of cur.methods) {
        if (m.isStatic || m.name !== baseMethod.name || m.params.length !== baseMethod.params.length) {
          continue;
        }
        let allCompatible = true;
        for (let i = 0; i < m.params.length; i++) {
          if (!isAssignable(baseMethod.params[i]!.type, m.params[i]!.type, isSub)) {
            allCompatible = false;
            break;
          }
        }
        if (allCompatible) return m;
      }
      cur = cur.superClassName ? this.model.classes.get(cur.superClassName) : undefined;
    }
    return null;
  }

  private getOrCreateObjectVirtualDispatch(kind: "equals" | "toString" | "hashCode"): number {
    const key = `$Object::${kind}`;
    const existing = this.vdispatchFnIds.get(key);
    if (existing !== undefined) return existing;
    const paramCount = kind === "equals" ? 2 : 1;
    const fb = this.pb.addFunction(`$vdisp_${key}`, paramCount, paramCount + 4);
    const fnId =
      1 + this.ctorFnIds.size + this.methodFnIds.size + this.vdispatchFnIds.size;
    this.vdispatchFnIds.set(key, fnId);
    this.pendingObjectVdispatch.push({ kind, fb });
    return fnId;
  }

  private compileObjectVirtualDispatchStub(
    fb: FunctionBuilder,
    kind: "equals" | "toString" | "hashCode",
  ): void {
    const paramCount = kind === "equals" ? 2 : 1;
    const sig = kind === "equals" ? "equals(Object)" : kind === "toString" ? "toString()" : "hashCode()";
    const regs = new RegAllocator(fb, paramCount);
    const tagReg = regs.allocTemp();
    const expectedReg = regs.allocTemp();
    const diffReg = regs.allocTemp();
    const callWin = regs.allocWindow(paramCount);

    // Use GET_HEAP_TAG (0 = null, 1..4 = arrays, 1000 + classId = objects) so arrays
    // and null fall through cleanly to HostId.OBJ_EQUALS / HostId.OBJ_TO_STRING / HostId.OBJ_HASH_CODE.
    fb.emitABC(OpCode.GET_HEAP_TAG, tagReg, 0, 0);

    for (const [clsName, layout] of this.classLayouts.entries()) {
      if (layout.classSym.isInterface) continue;
      const resolved = this.resolveMethodInHierarchy(clsName, sig);
      if (resolved === null || resolved.isStatic || (resolved.bodyNode === null && resolved.syntheticKind === undefined)) continue;
      const nextLabel = fb.createLabel();
      this.emitLoadInt(fb, expectedReg, 1000 + layout.classId);
      fb.emitABC(OpCode.ISUB, diffReg, tagReg, expectedReg);
      fb.emitJmpIfNz(diffReg, nextLabel);

      for (let i = 0; i < paramCount; i++) {
        fb.emitABC(OpCode.MOV, callWin + i, i, 0);
      }
      fb.emitABx(OpCode.CALL, callWin, this.methodFnIds.get(resolved.id)!);
      fb.emitABC(OpCode.RET, callWin, 0, 0);

      fb.bindLabel(nextLabel);
    }

    // Fallback to leaf host intrinsic (null -> NPE; arrays & non-overridden objects -> ref equality / display string / hash)
    for (let i = 0; i < paramCount; i++) {
      fb.emitABC(OpCode.MOV, callWin + i, i, 0);
    }
    fb.emitABC(
      OpCode.CALL_HOST,
      callWin,
      paramCount,
      kind === "equals" ? HostId.OBJ_EQUALS : kind === "toString" ? HostId.OBJ_TO_STRING : HostId.OBJ_HASH_CODE,
    );
    fb.emitABC(OpCode.RET, callWin, 0, 0);
  }

  private compileVirtualDispatchStub(
    fb: FunctionBuilder,
    baseClass: string,
    methodSym: MethodSymbol,
  ): void {
    const paramCount = 1 + methodSym.params.length;
    const regs = new RegAllocator(fb, paramCount);
    const cidReg = regs.allocTemp();
    const expectedReg = regs.allocTemp();
    const diffReg = regs.allocTemp();
    const callWin = regs.allocWindow(paramCount);

    fb.emitABC(OpCode.GET_CLASS_ID, cidReg, 0, 0);

    const impls = this.collectConcreteImplementations(baseClass, methodSym);
    for (const impl of impls) {
      const nextLabel = fb.createLabel();
      this.emitLoadInt(fb, expectedReg, impl.classId);
      fb.emitABC(OpCode.ISUB, diffReg, cidReg, expectedReg);
      fb.emitJmpIfNz(diffReg, nextLabel);

      for (let i = 0; i < paramCount; i++) {
        fb.emitABC(OpCode.MOV, callWin + i, i, 0);
      }
      fb.emitABx(OpCode.CALL, callWin, this.methodFnIds.get(impl.method.id)!);
      if (isVoidType(methodSym.returnType)) {
        fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
      } else {
        fb.emitABC(OpCode.RET, callWin, 0, 0);
      }

      fb.bindLabel(nextLabel);
    }

    // Fallback to base method
    for (let i = 0; i < paramCount; i++) {
      fb.emitABC(OpCode.MOV, callWin + i, i, 0);
    }
    fb.emitABx(OpCode.CALL, callWin, this.methodFnIds.get(methodSym.id)!);
    if (isVoidType(methodSym.returnType)) {
      fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
    } else {
      fb.emitABC(OpCode.RET, callWin, 0, 0);
    }
  }

  // -------------------------------------------------------------------------
  // Statements
  // -------------------------------------------------------------------------

  private compileBlock(fb: FunctionBuilder, regs: RegAllocator, blockNode: SyntaxNode): void {
    regs.pushScope();
    for (const stmt of blockNode.children()) {
      this.compileStatement(fb, regs, stmt);
    }
    regs.popScope();
  }

  private compileStatement(fb: FunctionBuilder, regs: RegAllocator, stmt: SyntaxNode): void {
    switch (stmt.kind) {
      case SyntaxKind.Block:
        this.compileBlock(fb, regs, stmt);
        return;

      case SyntaxKind.EmptyStmt:
        return;

      case SyntaxKind.LocalVarDeclStmt:
        this.compileLocalVarDeclStmt(fb, regs, stmt);
        return;

      case SyntaxKind.ExprStmt: {
        const expr = stmt.children()[0];
        if (expr) {
          const saved = regs.currentTop;
          const tmp = regs.allocTemp();
          this.compileExpression(fb, regs, expr, tmp);
          regs.restoreTop(saved);
        }
        return;
      }

      case SyntaxKind.IfStmt: {
        const children = stmt.children();
        const cond = children[0]!;
        const thenBranch = children[1]!;
        const elseBranch = children[2] ?? null;

        const patVars = this.collectPatternVarNames(cond);
        const escapesToEnclosing =
          patVars.length > 0 &&
          ((elseBranch === null && this.cannotCompleteNormally(thenBranch)) ||
            (elseBranch !== null &&
              this.cannotCompleteNormally(thenBranch) !== this.cannotCompleteNormally(elseBranch)));

        if (patVars.length > 0 && !escapesToEnclosing) {
          regs.pushScope();
        }
        for (const pv of patVars) {
          if (regs.tryLookupLocal(pv) === undefined) {
            regs.bindLocal(pv);
          }
        }

        const saved = regs.currentTop;
        const condReg = regs.allocTemp();
        this.compileExpression(fb, regs, cond, condReg);

        const elseLabel = fb.createLabel();
        fb.emitJmpIfZero(condReg, elseLabel);
        regs.restoreTop(saved);

        if (thenBranch.kind !== SyntaxKind.Block) regs.pushScope();
        this.compileStatement(fb, regs, thenBranch);
        if (thenBranch.kind !== SyntaxKind.Block) regs.popScope();

        if (elseBranch !== null) {
          const endLabel = fb.createLabel();
          fb.emitJmp(endLabel);
          fb.bindLabel(elseLabel);
          if (elseBranch.kind !== SyntaxKind.Block) regs.pushScope();
          this.compileStatement(fb, regs, elseBranch);
          if (elseBranch.kind !== SyntaxKind.Block) regs.popScope();
          fb.bindLabel(endLabel);
        } else {
          fb.bindLabel(elseLabel);
        }

        if (patVars.length > 0 && !escapesToEnclosing) {
          regs.popScope();
        }
        return;
      }

      case SyntaxKind.WhileStmt: {
        const children = stmt.children();
        const cond = children[0]!;
        const body = children[1]!;

        const patVars = this.collectPatternVarNames(cond);
        if (patVars.length > 0) {
          regs.pushScope();
          for (const pv of patVars) {
            if (regs.tryLookupLocal(pv) === undefined) {
              regs.bindLocal(pv);
            }
          }
        }

        const startLabel = fb.createLabel();
        const endLabel = fb.createLabel();

        fb.bindLabel(startLabel);
        const saved = regs.currentTop;
        const condReg = regs.allocTemp();
        this.compileExpression(fb, regs, cond, condReg);
        fb.emitJmpIfZero(condReg, endLabel);
        regs.restoreTop(saved);

        this.loopStack.push({ breakLabel: endLabel, continueLabel: startLabel });
        if (body.kind !== SyntaxKind.Block) regs.pushScope();
        this.compileStatement(fb, regs, body);
        if (body.kind !== SyntaxKind.Block) regs.popScope();
        this.loopStack.pop();

        fb.emitJmp(startLabel);
        fb.bindLabel(endLabel);
        if (patVars.length > 0) {
          regs.popScope();
        }
        return;
      }

      case SyntaxKind.DoWhileStmt: {
        const children = stmt.children();
        const body = children[0]!;
        const cond = children[1]!;

        const bodyLabel = fb.createLabel();
        const condLabel = fb.createLabel();
        const endLabel = fb.createLabel();

        fb.bindLabel(bodyLabel);
        this.loopStack.push({ breakLabel: endLabel, continueLabel: condLabel });
        this.compileStatement(fb, regs, body);
        this.loopStack.pop();

        fb.bindLabel(condLabel);
        const saved = regs.currentTop;
        const condReg = regs.allocTemp();
        this.compileExpression(fb, regs, cond, condReg);
        fb.emitJmpIfNz(condReg, bodyLabel);
        regs.restoreTop(saved);

        fb.bindLabel(endLabel);
        return;
      }

      case SyntaxKind.ForStmt: {
        regs.pushScope();
        const elems = stmt.allElements();
        let semiCount = 0;
        let seenRParen = false;
        const inits: SyntaxNode[] = [];
        let condNode: SyntaxNode | null = null;
        const updates: SyntaxNode[] = [];
        let bodyNode: SyntaxNode | null = null;

        for (const el of elems) {
          if (el instanceof SyntaxToken) {
            if (el.kind === TokenKind.Semicolon) semiCount++;
            else if (el.kind === TokenKind.RParen) seenRParen = true;
          } else {
            if (seenRParen) bodyNode = el;
            else if (semiCount === 0) inits.push(el);
            else if (semiCount === 1) condNode = el;
            else updates.push(el);
          }
        }

        for (const init of inits) {
          if (init.kind === SyntaxKind.LocalVarDeclStmt) {
            this.compileLocalVarDeclStmt(fb, regs, init);
          } else {
            const s = regs.currentTop;
            const tmp = regs.allocTemp();
            this.compileExpression(fb, regs, init, tmp);
            regs.restoreTop(s);
          }
        }

        const condLabel = fb.createLabel();
        const updateLabel = fb.createLabel();
        const endLabel = fb.createLabel();

        fb.bindLabel(condLabel);
        if (condNode !== null) {
          const s = regs.currentTop;
          const condReg = regs.allocTemp();
          this.compileExpression(fb, regs, condNode, condReg);
          fb.emitJmpIfZero(condReg, endLabel);
          regs.restoreTop(s);
        }

        this.loopStack.push({ breakLabel: endLabel, continueLabel: updateLabel });
        if (bodyNode) this.compileStatement(fb, regs, bodyNode);
        this.loopStack.pop();

        fb.bindLabel(updateLabel);
        for (const upd of updates) {
          const s = regs.currentTop;
          const tmp = regs.allocTemp();
          this.compileExpression(fb, regs, upd, tmp);
          regs.restoreTop(s);
        }
        fb.emitJmp(condLabel);
        fb.bindLabel(endLabel);
        regs.popScope();
        return;
      }

      case SyntaxKind.EnhancedForStmt: {
        regs.pushScope();
        const varTok = findDirectToken(stmt, TokenKind.Identifier)!;
        const elems = stmt.allElements();
        let seenColon = false;
        let seenRParen = false;
        let iterableNode: SyntaxNode | null = null;
        let bodyNode: SyntaxNode | null = null;
        for (const el of elems) {
          if (el instanceof SyntaxToken) {
            if (el.kind === TokenKind.Colon) seenColon = true;
            else if (el.kind === TokenKind.RParen) seenRParen = true;
          } else {
            if (seenRParen) bodyNode = el;
            else if (seenColon && iterableNode === null) iterableNode = el;
          }
        }

        const arrReg = regs.allocTemp();
        const arrType = this.compileExpression(fb, regs, iterableNode!, arrReg);
        const elemType = arrType.kind === "array" ? arrType.element : TYPE_INT;
        const declaredType = this.model.exprTypes.get(makeNodeKey(this.currentUri, stmt.id)) ?? elemType;

        const lenReg = regs.allocTemp();
        fb.emitABC(OpCode.ARRAY_LEN, lenReg, arrReg, 0);
        const idxReg = regs.allocTemp();
        this.emitLoadInt(fb, idxReg, 0);
        const elemVarReg = regs.bindLocal(varTok.text);

        const condLabel = fb.createLabel();
        const stepLabel = fb.createLabel();
        const endLabel = fb.createLabel();

        fb.bindLabel(condLabel);
        const cmpSaved = regs.currentTop;
        const cmpReg = regs.allocTemp();
        this.emitIntComparison(fb, cmpReg, idxReg, lenReg, TokenKind.Lt);
        fb.emitJmpIfZero(cmpReg, endLabel);
        regs.restoreTop(cmpSaved);

        this.emitArrayLoad(fb, elemVarReg, arrReg, idxReg, elemType);
        this.emitConvert(fb, regs, elemVarReg, elemVarReg, elemType, declaredType);

        this.loopStack.push({ breakLabel: endLabel, continueLabel: stepLabel });
        if (bodyNode) this.compileStatement(fb, regs, bodyNode);
        this.loopStack.pop();

        fb.bindLabel(stepLabel);
        fb.emitAsBx(OpCode.IADD_IMM, idxReg, 1);
        fb.emitJmp(condLabel);
        fb.bindLabel(endLabel);
        regs.popScope();
        return;
      }

      case SyntaxKind.SwitchStmt: {
        this.compileSwitchStmt(fb, regs, stmt);
        return;
      }

      case SyntaxKind.ReturnStmt: {
        const expr = stmt.children()[0] ?? null;
        if (expr === null) {
          fb.emitABC(OpCode.RET_VOID, 0, 0, 0);
        } else {
          const saved = regs.currentTop;
          const valReg = regs.allocTemp();
          const actual = this.compileExpression(fb, regs, expr, valReg);
          this.emitConvert(fb, regs, valReg, valReg, actual, this.currentReturnType);
          fb.emitABC(OpCode.RET, valReg, 0, 0);
          regs.restoreTop(saved);
        }
        return;
      }

      case SyntaxKind.YieldStmt: {
        const target = this.yieldTargets[this.yieldTargets.length - 1];
        if (target) {
          const expr = stmt.children()[0];
          if (expr) {
            const actual = this.compileExpression(fb, regs, expr, target.dst);
            this.emitConvert(fb, regs, target.dst, target.dst, actual, target.exprType);
          }
          fb.emitJmp(target.endLabel);
        }
        return;
      }

      case SyntaxKind.BreakStmt: {
        const target = this.loopStack[this.loopStack.length - 1];
        if (target) {
          fb.emitJmp(target.breakLabel);
        }
        return;
      }

      case SyntaxKind.ContinueStmt: {
        for (let i = this.loopStack.length - 1; i >= 0; i--) {
          const target = this.loopStack[i]!;
          if (target.continueLabel !== null) {
            fb.emitJmp(target.continueLabel);
            return;
          }
        }
        return;
      }

      case SyntaxKind.TryStmt: {
        const tryBlock = findDirectChild(stmt, SyntaxKind.Block);
        const finClause = findDirectChild(stmt, SyntaxKind.FinallyClause);
        if (tryBlock) this.compileBlock(fb, regs, tryBlock);
        if (finClause) {
          const finBlock = findDirectChild(finClause, SyntaxKind.Block);
          if (finBlock) this.compileBlock(fb, regs, finBlock);
        }
        return;
      }

      case SyntaxKind.LabeledStmt: {
        const inner = stmt.children()[0];
        if (inner) this.compileStatement(fb, regs, inner);
        return;
      }

      default:
        return;
    }
  }

  private emitSwitchNullCheck(
    fb: FunctionBuilder,
    regs: RegAllocator,
    selReg: number,
    selType: JavaType,
  ): void {
    if (selType.kind !== "class" && selType.kind !== "array" && selType.kind !== "null") {
      return;
    }
    const notNullLbl = fb.createLabel();
    fb.emitJmpIfNz(selReg, notNullLbl);
    const saved = regs.currentTop;
    const msgReg = regs.allocTemp();
    this.emitLoadStringLiteral(fb, regs, msgReg, "Cannot switch on null reference");
    const win = regs.allocWindow(1);
    fb.emitABC(OpCode.MOV, win, msgReg, 0);
    fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.TRAP_NULL_POINTER);
    regs.restoreTop(saved);
    fb.bindLabel(notNullLbl);
  }

  private compileSwitchStmt(fb: FunctionBuilder, regs: RegAllocator, stmt: SyntaxNode): void {
    const selector = stmt.children()[0]!;
    const switchBlock = findDirectChild(stmt, SyntaxKind.SwitchBlock);
    if (!switchBlock) return;

    const switchSaved = regs.currentTop;
    const selReg = regs.allocTemp();
    const rawSelType = this.compileExpression(fb, regs, selector, selReg);
    let selType = rawSelType;
    if (isIntegerType(rawSelType)) {
      this.emitConvert(fb, regs, selReg, selReg, rawSelType, TYPE_INT);
      selType = TYPE_INT;
    }
    this.emitSwitchNullCheck(fb, regs, selReg, selType);

    const rules = switchBlock.children().filter((c) => c.kind === SyntaxKind.SwitchRule);
    const endLabel = fb.createLabel();
    const ruleLabels = rules.map(() => fb.createLabel());
    let defaultLabel = endLabel;

    // Emit dispatch table
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      const label = findDirectChild(rule, SyntaxKind.SwitchLabel);
      if (!label) continue;
      if (findDirectToken(label, TokenKind.DefaultKeyword) !== null) {
        defaultLabel = ruleLabels[i]!;
      }
      for (const caseExpr of label.children()) {
        if (caseExpr.kind === SyntaxKind.TypePattern) continue;
        const saved = regs.currentTop;
        const caseReg = regs.allocTemp();
        const caseType = this.compileExpression(fb, regs, caseExpr, caseReg);
        const eqReg = regs.allocTemp();
        if (isStringType(selType)) {
          const win = regs.allocWindow(2);
          fb.emitABC(OpCode.MOV, win, selReg, 0);
          fb.emitABC(OpCode.MOV, win + 1, caseReg, 0);
          fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.STR_EQUALS);
          fb.emitABC(OpCode.MOV, eqReg, win, 0);
        } else {
          this.emitConvert(fb, regs, caseReg, caseReg, caseType, selType);
          this.emitIntComparison(fb, eqReg, selReg, caseReg, TokenKind.EqEq);
        }
        fb.emitJmpIfNz(eqReg, ruleLabels[i]!);
        regs.restoreTop(saved);
      }
    }
    fb.emitJmp(defaultLabel);

    // Emit rule bodies
    this.loopStack.push({ breakLabel: endLabel, continueLabel: null });
    regs.pushScope();
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      const isArrow = findDirectToken(rule, TokenKind.Arrow) !== null;
      fb.bindLabel(ruleLabels[i]!);
      for (const child of rule.children()) {
        if (child.kind === SyntaxKind.SwitchLabel) continue;
        if (isArrow && !isStatementKind(child.kind)) {
          const s = regs.currentTop;
          const tmp = regs.allocTemp();
          this.compileExpression(fb, regs, child, tmp);
          regs.restoreTop(s);
        } else {
          this.compileStatement(fb, regs, child);
        }
      }
      if (isArrow) {
        fb.emitJmp(endLabel);
      }
    }
    regs.popScope();
    this.loopStack.pop();
    fb.bindLabel(endLabel);
    regs.restoreTop(switchSaved);
  }

  private compileLocalVarDeclStmt(fb: FunctionBuilder, regs: RegAllocator, node: SyntaxNode): void {
    for (const decl of node.children()) {
      if (decl.kind !== SyntaxKind.VariableDeclarator) continue;
      const nameTok = findDirectToken(decl, TokenKind.Identifier);
      if (!nameTok) continue;

      const varType = this.model.exprTypes.get(makeNodeKey(this.currentUri, decl.id)) ?? TYPE_INT;
      const reg = regs.bindLocal(nameTok.text);
      const initNode = decl.children()[0] ?? null;

      if (initNode !== null) {
        const initType = this.compileInitializer(fb, regs, initNode, varType, reg);
        this.emitConvert(fb, regs, reg, reg, initType, varType);
      } else {
        this.emitDefaultValue(fb, reg, varType);
      }
    }
  }

  private compileInitializer(
    fb: FunctionBuilder,
    regs: RegAllocator,
    initNode: SyntaxNode,
    expectedType: JavaType,
    dst: number,
  ): JavaType {
    if (initNode.kind === SyntaxKind.ArrayInitializer) {
      const elemType = expectedType.kind === "array" ? expectedType.element : TYPE_INT;
      const elems = initNode.children();
      const saved = regs.currentTop;
      const lenReg = regs.allocTemp();
      this.emitLoadInt(fb, lenReg, elems.length);
      this.emitNewArray(fb, dst, lenReg, elemType);
      const idxReg = regs.allocTemp();
      const valReg = regs.allocTemp();
      for (let i = 0; i < elems.length; i++) {
        const elemActual = this.compileInitializer(fb, regs, elems[i]!, elemType, valReg);
        this.emitConvert(fb, regs, valReg, valReg, elemActual, elemType);
        this.emitLoadInt(fb, idxReg, i);
        this.emitArrayStore(fb, dst, idxReg, valReg, elemType);
      }
      regs.restoreTop(saved);
      return expectedType;
    }
    return this.compileExpression(fb, regs, initNode, dst);
  }

  // -------------------------------------------------------------------------
  // Expressions
  // -------------------------------------------------------------------------

  private getExprType(node: SyntaxNode): JavaType {
    return this.model.exprTypes.get(makeNodeKey(this.currentUri, node.id)) ?? TYPE_INT;
  }

  private getResolvedSymbol(node: SyntaxNode): ResolvedSymbol | undefined {
    return this.model.resolvedSymbols.get(makeNodeKey(this.currentUri, node.id));
  }

  private compileExpression(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): JavaType {
    const exprType = this.getExprType(node);

    switch (node.kind) {
      case SyntaxKind.LiteralExpr:
        this.compileLiteral(fb, regs, node, dst);
        return exprType;

      case SyntaxKind.ParenthesizedExpr:
        return this.compileExpression(fb, regs, node.children()[0]!, dst);

      case SyntaxKind.ThisExpr:
      case SyntaxKind.SuperExpr:
        fb.emitABC(OpCode.MOV, dst, 0, 0);
        return exprType;

      case SyntaxKind.IdentifierExpr:
        this.compileIdentifierRead(fb, regs, node, dst);
        return exprType;

      case SyntaxKind.MemberAccessExpr:
        this.compileMemberAccessRead(fb, regs, node, dst);
        return exprType;

      case SyntaxKind.CallExpr:
        this.compileCallExpr(fb, regs, node, dst);
        return exprType;

      case SyntaxKind.NewExpr:
        this.compileNewExpr(fb, regs, node, dst);
        return exprType;

      case SyntaxKind.ArrayCreationExpr:
        this.compileArrayCreationExpr(fb, regs, node, dst, exprType);
        return exprType;

      case SyntaxKind.ArrayAccessExpr: {
        const saved = regs.currentTop;
        const arrReg = regs.allocTemp();
        const idxReg = regs.allocTemp();
        const arrType = this.compileExpression(fb, regs, node.children()[0]!, arrReg);
        const idxType = this.compileExpression(fb, regs, node.children()[1]!, idxReg);
        this.emitConvert(fb, regs, idxReg, idxReg, idxType, TYPE_INT);
        const elemType = arrType.kind === "array" ? arrType.element : exprType;
        this.emitArrayLoad(fb, dst, arrReg, idxReg, elemType);
        regs.restoreTop(saved);
        return elemType;
      }

      case SyntaxKind.UnaryExpr:
        return this.compileUnaryExpr(fb, regs, node, dst, exprType);

      case SyntaxKind.PostfixExpr:
        return this.compilePostfixExpr(fb, regs, node, dst, exprType);

      case SyntaxKind.BinaryExpr:
        return this.compileBinaryExpr(fb, regs, node, dst, exprType);

      case SyntaxKind.AssignmentExpr:
        return this.compileAssignmentExpr(fb, regs, node, dst);

      case SyntaxKind.TernaryExpr: {
        const children = node.children();
        const patVars = this.collectPatternVarNames(children[0]!);
        const unbound = patVars.filter((pv) => regs.tryLookupLocal(pv) === undefined);
        if (unbound.length > 0) {
          regs.pushScope();
          for (const pv of unbound) regs.bindLocal(pv);
        }
        const saved = regs.currentTop;
        const condReg = regs.allocTemp();
        this.compileExpression(fb, regs, children[0]!, condReg);
        const elseLabel = fb.createLabel();
        const endLabel = fb.createLabel();
        fb.emitJmpIfZero(condReg, elseLabel);
        regs.restoreTop(saved);

        const t1 = this.compileExpression(fb, regs, children[1]!, dst);
        this.emitConvert(fb, regs, dst, dst, t1, exprType);
        fb.emitJmp(endLabel);

        fb.bindLabel(elseLabel);
        const t2 = this.compileExpression(fb, regs, children[2]!, dst);
        this.emitConvert(fb, regs, dst, dst, t2, exprType);
        fb.bindLabel(endLabel);
        if (unbound.length > 0) {
          regs.popScope();
        }
        return exprType;
      }

      case SyntaxKind.CastExpr: {
        const inner = node.children()[node.children().length - 1]!;
        const srcType = this.compileExpression(fb, regs, inner, dst);
        if (
          (exprType.kind === "class" || exprType.kind === "array") &&
          srcType.kind !== "null" &&
          !isAssignable(exprType, srcType, (a, b) => this.model.isSubtype(a, b))
        ) {
          const okLabel = fb.createLabel();
          fb.emitJmpIfZero(dst, okLabel);
          this.emitTypeMatchJump(fb, regs, dst, exprType, okLabel);
          const trapSaved = regs.currentTop;
          const trapWin = regs.allocWindow(1);
          fb.emitABC(OpCode.CALL_HOST, trapWin, 0, HostId.TRAP_CLASS_CAST);
          regs.restoreTop(trapSaved);
          fb.bindLabel(okLabel);
        } else {
          this.emitConvert(fb, regs, dst, dst, srcType, exprType);
        }
        return exprType;
      }

      case SyntaxKind.InstanceofExpr:
        this.compileInstanceofExpr(fb, regs, node, dst);
        return TYPE_BOOLEAN;

      case SyntaxKind.SwitchExpr:
        this.compileSwitchExpr(fb, regs, node, dst, exprType);
        return exprType;

      default:
        this.emitDefaultValue(fb, dst, exprType);
        return exprType;
    }
  }

  private compileLiteral(fb: FunctionBuilder, regs: RegAllocator, node: SyntaxNode, dst: number): void {
    const tok = node.tokens()[0]!;
    switch (tok.kind) {
      case TokenKind.IntLiteral:
        this.emitLoadInt(fb, dst, parseIntLiteral(tok.text));
        return;
      case TokenKind.LongLiteral:
        this.emitLoadLong(fb, dst, parseLongLiteral(tok.text));
        return;
      case TokenKind.DoubleLiteral:
      case TokenKind.FloatLiteral:
        this.emitLoadDouble(fb, dst, parseDoubleLiteral(tok.text));
        return;
      case TokenKind.CharLiteral:
        this.emitLoadInt(fb, dst, parseCharLiteral(tok.text));
        return;
      case TokenKind.StringLiteral:
      case TokenKind.TextBlockLiteral:
        this.emitLoadStringLiteral(fb, regs, dst, parseStringLiteral(tok.text));
        return;
      case TokenKind.TrueKeyword:
        this.emitLoadInt(fb, dst, 1);
        return;
      case TokenKind.FalseKeyword:
        this.emitLoadInt(fb, dst, 0);
        return;
      case TokenKind.NullKeyword:
        fb.emitABC(OpCode.LOAD_NULL, dst, 0, 0);
        return;
      default:
        this.emitLoadInt(fb, dst, 0);
        return;
    }
  }

  private compileIdentifierRead(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): void {
    const sym = this.getResolvedSymbol(node);
    if (!sym) return;
    if (sym.kind === "local") {
      fb.emitABC(OpCode.MOV, dst, regs.lookupLocal(sym.symbol.name), 0);
      return;
    }
    if (sym.kind === "field") {
      this.emitFieldRead(fb, regs, sym.symbol, null, dst);
    }
  }

  private compileMemberAccessRead(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): void {
    const sym = this.getResolvedSymbol(node);
    if (!sym) return;

    if (sym.kind === "static_const") {
      if (sym.type.kind === "primitive" && sym.type.name === "double") {
        this.emitLoadDouble(fb, dst, sym.value as number);
      } else if (sym.type.kind === "primitive" && sym.type.name === "long") {
        this.emitLoadLong(fb, dst, sym.value as bigint);
      } else {
        this.emitLoadInt(fb, dst, sym.value as number);
      }
      return;
    }

    if (sym.kind === "system_in") {
      const saved = regs.currentTop;
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.CALL_HOST, win, 0, HostId.GET_SYSTEM_IN);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return;
    }

    if (sym.kind === "array_length") {
      const saved = regs.currentTop;
      const arrReg = regs.allocTemp();
      this.compileExpression(fb, regs, node.children()[0]!, arrReg);
      fb.emitABC(OpCode.ARRAY_LEN, dst, arrReg, 0);
      regs.restoreTop(saved);
      return;
    }

    if (sym.kind === "field") {
      if (sym.symbol.isStatic) {
        this.emitFieldRead(fb, regs, sym.symbol, null, dst);
      } else {
        const saved = regs.currentTop;
        const objReg = regs.allocTemp();
        this.compileExpression(fb, regs, node.children()[0]!, objReg);
        this.emitFieldRead(fb, regs, sym.symbol, objReg, dst);
        regs.restoreTop(saved);
      }
    }
  }

  private emitFieldRead(
    fb: FunctionBuilder,
    regs: RegAllocator,
    field: FieldSymbol,
    objReg: number | null,
    dst: number,
  ): void {
    if (field.isStatic) {
      const saved = regs.currentTop;
      const staticsReg = regs.allocWindow(1);
      fb.emitABC(OpCode.CALL_HOST, staticsReg, 0, HostId.GET_STATICS_OBJ);
      const idx = this.staticFieldIndex.get(`${field.className}.${field.name}`)!;
      fb.emitABC(OpCode.GET_FIELD, dst, staticsReg, idx);
      regs.restoreTop(saved);
    } else {
      const layout = this.classLayouts.get(field.className)!;
      const idx = layout.fieldIndices.get(field.name)!;
      fb.emitABC(OpCode.GET_FIELD, dst, objReg ?? 0, idx);
    }
  }

  private emitFieldWrite(
    fb: FunctionBuilder,
    regs: RegAllocator,
    field: FieldSymbol,
    objReg: number | null,
    valReg: number,
  ): void {
    if (field.isStatic) {
      const saved = regs.currentTop;
      const staticsReg = regs.allocWindow(1);
      fb.emitABC(OpCode.CALL_HOST, staticsReg, 0, HostId.GET_STATICS_OBJ);
      const idx = this.staticFieldIndex.get(`${field.className}.${field.name}`)!;
      fb.emitABC(OpCode.SET_FIELD, staticsReg, idx, valReg);
      regs.restoreTop(saved);
    } else {
      const layout = this.classLayouts.get(field.className)!;
      const idx = layout.fieldIndices.get(field.name)!;
      fb.emitABC(OpCode.SET_FIELD, objReg ?? 0, idx, valReg);
    }
  }

  private compileCallExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): void {
    const sym = this.getResolvedSymbol(node);
    const callee = node.children()[0]!;
    const argList = findDirectChild(node, SyntaxKind.ArgumentList);
    const argNodes = argList ? argList.children() : [];

    if (!sym) return;

    if (sym.kind === "builtin_call") {
      this.compileBuiltinCall(fb, regs, callee, argNodes, sym, dst);
      return;
    }

    if (sym.kind === "method") {
      const method = sym.symbol;
      const saved = regs.currentTop;

      // Evaluate receiver (if instance method)
      let recvReg = -1;
      let recvStaticClass = method.className;
      if (!method.isStatic) {
        recvReg = regs.allocTemp();
        if (callee.kind === SyntaxKind.MemberAccessExpr) {
          const recvNode = callee.children()[0]!;
          const rt = this.compileExpression(fb, regs, recvNode, recvReg);
          if (rt.kind === "class") recvStaticClass = rt.name;
        } else {
          fb.emitABC(OpCode.MOV, recvReg, 0, 0);
          if (this.currentClass) recvStaticClass = this.currentClass.name;
        }
      }

      // Evaluate arguments into temps first (safe against nested calls)
      const argTemps: number[] = [];
      for (let i = 0; i < argNodes.length; i++) {
        const tmp = regs.allocTemp();
        const actualType = this.compileExpression(fb, regs, argNodes[i]!, tmp);
        const paramType = method.params[i]?.type ?? actualType;
        this.emitConvert(fb, regs, tmp, tmp, actualType, paramType);
        argTemps.push(tmp);
      }

      const totalArgs = (method.isStatic ? 0 : 1) + argTemps.length;
      const win = regs.allocWindow(Math.max(1, totalArgs));
      let slot = win;
      if (!method.isStatic) {
        fb.emitABC(OpCode.MOV, slot++, recvReg, 0);
      }
      for (const t of argTemps) {
        fb.emitABC(OpCode.MOV, slot++, t, 0);
      }

      if (method.isStatic || sym.isSuperCall) {
        fb.emitABx(OpCode.CALL, win, this.methodFnIds.get(method.id)!);
      } else {
        const disp = this.getOrCreateVirtualDispatch(recvStaticClass, method);
        if (disp.isMonomorphic) {
          // Enforce NullPointerException on null receiver even for monomorphic calls
          const cidTmp = regs.allocTemp();
          fb.emitABC(OpCode.GET_CLASS_ID, cidTmp, recvReg, 0);
        }
        fb.emitABx(OpCode.CALL, win, disp.fnId);
      }

      if (!isVoidType(method.returnType)) {
        fb.emitABC(OpCode.MOV, dst, win, 0);
      }
      regs.restoreTop(saved);
    }
  }

  private compileBuiltinCall(
    fb: FunctionBuilder,
    regs: RegAllocator,
    callee: SyntaxNode,
    argNodes: readonly SyntaxNode[],
    sym: Extract<ResolvedSymbol, { readonly kind: "builtin_call" }>,
    dst: number,
  ): void {
    const saved = regs.currentTop;

    // Print / Println
    if (
      sym.builtin === "System.out.println" ||
      sym.builtin === "System.out.print" ||
      sym.builtin === "IO.println" ||
      sym.builtin === "IO.print"
    ) {
      const withNewline = sym.builtin === "System.out.println" || sym.builtin === "IO.println";
      if (argNodes.length === 0) {
        const win = regs.allocWindow(1);
        fb.emitABC(OpCode.CALL_HOST, win, 0, HostId.PRINTLN_EMPTY);
        regs.restoreTop(saved);
        return;
      }
      const valReg = regs.allocTemp();
      const valType = this.compileExpression(fb, regs, argNodes[0]!, valReg);
      const strReg = regs.allocTemp();
      this.emitToString(fb, regs, strReg, valReg, valType);
      const win = regs.allocWindow(2);
      fb.emitABC(OpCode.MOV, win, strReg, 0);
      this.emitLoadInt(fb, win + 1, withNewline ? 1 : 0);
      fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.PRINT_STR);
      regs.restoreTop(saved);
      return;
    }

    // String.valueOf(x)
    if (sym.builtin === "String.valueOf") {
      const valReg = regs.allocTemp();
      const valType = this.compileExpression(fb, regs, argNodes[0]!, valReg);
      this.emitToString(fb, regs, dst, valReg, valType);
      regs.restoreTop(saved);
      return;
    }

    // Object.equals / Object.toString / Object.hashCode (null-checked & virtually dispatched to user overrides!)
    if (
      sym.builtin === "Object.equals" ||
      sym.builtin === "Object.toString" ||
      sym.builtin === "Object.hashCode"
    ) {
      const recvNode = callee.children()[0]!;
      const recvReg = regs.allocTemp();
      this.compileExpression(fb, regs, recvNode, recvReg);
      if (sym.builtin === "Object.toString" || sym.builtin === "Object.hashCode") {
        const fnId = this.getOrCreateObjectVirtualDispatch(
          sym.builtin === "Object.toString" ? "toString" : "hashCode",
        );
        const win = regs.allocWindow(1);
        fb.emitABC(OpCode.MOV, win, recvReg, 0);
        fb.emitABx(OpCode.CALL, win, fnId);
        fb.emitABC(OpCode.MOV, dst, win, 0);
      } else {
        const otherReg = regs.allocTemp();
        const otherType = this.compileExpression(fb, regs, argNodes[0]!, otherReg);
        this.emitConvert(fb, regs, otherReg, otherReg, otherType, TYPE_OBJECT);
        const fnId = this.getOrCreateObjectVirtualDispatch("equals");
        const win = regs.allocWindow(2);
        fb.emitABC(OpCode.MOV, win, recvReg, 0);
        fb.emitABC(OpCode.MOV, win + 1, otherReg, 0);
        fb.emitABx(OpCode.CALL, win, fnId);
        fb.emitABC(OpCode.MOV, dst, win, 0);
      }
      regs.restoreTop(saved);
      return;
    }

    // OideInternal.failAssertion(String msg)
    if (sym.builtin === "OideInternal.failAssertion") {
      const msgReg = regs.allocTemp();
      this.compileExpression(fb, regs, argNodes[0]!, msgReg);
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, msgReg, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.TRAP_ASSERTION_FAILED);
      regs.restoreTop(saved);
      return;
    }

    // OideInternal.throwIndexOutOfBounds(String msg)
    if (sym.builtin === "OideInternal.throwIndexOutOfBounds") {
      const msgReg = regs.allocTemp();
      this.compileExpression(fb, regs, argNodes[0]!, msgReg);
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, msgReg, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.TRAP_INDEX_OUT_OF_BOUNDS);
      regs.restoreTop(saved);
      return;
    }

    // OideInternal.hashCode(Object obj)
    if (sym.builtin === "OideInternal.hashCode") {
      const objReg = regs.allocTemp();
      const at = this.compileExpression(fb, regs, argNodes[0]!, objReg);
      this.emitConvert(fb, regs, objReg, objReg, at, sym.argTypes[0] ?? at);
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, objReg, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.OBJ_HASH_CODE);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return;
    }

    // Integer.intValue() instance method
    if (sym.builtin === "Integer.intValue") {
      const recvNode = callee.children()[0]!;
      const recvReg = regs.allocTemp();
      this.compileExpression(fb, regs, recvNode, recvReg);
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, recvReg, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.UNBOX_INT);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return;
    }

    // OideDb.* leaf host intrinsics
    if (sym.builtin.startsWith("OideDb.")) {
      const argTemps: number[] = [];
      for (let i = 0; i < argNodes.length; i++) {
        const t = regs.allocTemp();
        const at = this.compileExpression(fb, regs, argNodes[i]!, t);
        const pt = sym.argTypes[i] ?? at;
        this.emitConvert(fb, regs, t, t, at, pt);
        argTemps.push(t);
      }
      const win = regs.allocWindow(Math.max(1, argTemps.length));
      for (let i = 0; i < argTemps.length; i++) {
        fb.emitABC(OpCode.MOV, win + i, argTemps[i]!, 0);
      }
      const dbHostMap: Record<string, HostIdValue> = {
        "OideDb.execute": HostId.DB_EXECUTE,
        "OideDb.getErrorMessage": HostId.DB_GET_ERROR,
        "OideDb.getRowCount": HostId.DB_GET_ROW_COUNT,
        "OideDb.getColumnCount": HostId.DB_GET_COL_COUNT,
        "OideDb.getColumnName": HostId.DB_GET_COL_NAME,
        "OideDb.getColumnType": HostId.DB_GET_COL_TYPE,
        "OideDb.getCell": HostId.DB_GET_CELL,
        "OideDb.close": HostId.DB_CLOSE,
      };
      const hostId = dbHostMap[sym.builtin]!;
      fb.emitABC(OpCode.CALL_HOST, win, argTemps.length, hostId);
      if (!isVoidType(sym.returnType)) {
        fb.emitABC(OpCode.MOV, dst, win, 0);
      }
      regs.restoreTop(saved);
      return;
    }

    // OideTurtle.* leaf host intrinsics
    if (sym.builtin.startsWith("OideTurtle.")) {
      const argTemps: number[] = [];
      for (let i = 0; i < argNodes.length; i++) {
        const t = regs.allocTemp();
        const at = this.compileExpression(fb, regs, argNodes[i]!, t);
        const pt = sym.argTypes[i] ?? at;
        this.emitConvert(fb, regs, t, t, at, pt);
        argTemps.push(t);
      }
      const win = regs.allocWindow(Math.max(1, argTemps.length));
      for (let i = 0; i < argTemps.length; i++) {
        fb.emitABC(OpCode.MOV, win + i, argTemps[i]!, 0);
      }
      const turtleHostMap: Record<string, HostIdValue> = {
        "OideTurtle.forward": HostId.TURTLE_FORWARD,
        "OideTurtle.backward": HostId.TURTLE_BACKWARD,
        "OideTurtle.left": HostId.TURTLE_LEFT,
        "OideTurtle.right": HostId.TURTLE_RIGHT,
        "OideTurtle.turnTo": HostId.TURTLE_TURN_TO,
        "OideTurtle.moveTo": HostId.TURTLE_MOVE_TO,
        "OideTurtle.jumpTo": HostId.TURTLE_JUMP_TO,
        "OideTurtle.home": HostId.TURTLE_HOME,
        "OideTurtle.penUp": HostId.TURTLE_PEN_UP,
        "OideTurtle.penDown": HostId.TURTLE_PEN_DOWN,
        "OideTurtle.setColor": HostId.TURTLE_SET_COLOR,
        "OideTurtle.setWidth": HostId.TURTLE_SET_WIDTH,
        "OideTurtle.beginFill": HostId.TURTLE_BEGIN_FILL,
        "OideTurtle.endFill": HostId.TURTLE_END_FILL,
        "OideTurtle.dot": HostId.TURTLE_DOT,
        "OideTurtle.circle": HostId.TURTLE_CIRCLE,
        "OideTurtle.write": HostId.TURTLE_WRITE,
        "OideTurtle.getX": HostId.TURTLE_GET_X,
        "OideTurtle.getY": HostId.TURTLE_GET_Y,
        "OideTurtle.getHeading": HostId.TURTLE_GET_HEADING,
        "OideTurtle.isPenDown": HostId.TURTLE_IS_PEN_DOWN,
      };
      const hostId = turtleHostMap[sym.builtin]!;
      fb.emitABC(OpCode.CALL_HOST, win, argTemps.length, hostId);
      if (!isVoidType(sym.returnType)) {
        fb.emitABC(OpCode.MOV, dst, win, 0);
      }
      regs.restoreTop(saved);
      return;
    }

    // OideGrid.*, OidePixel.*, OidePlot.*, OideInput.* leaf host intrinsics
    if (
      sym.builtin.startsWith("OideGrid.") ||
      sym.builtin.startsWith("OidePixel.") ||
      sym.builtin.startsWith("OidePlot.") ||
      sym.builtin.startsWith("OideInput.")
    ) {
      const argTemps: number[] = [];
      for (let i = 0; i < argNodes.length; i++) {
        const t = regs.allocTemp();
        const at = this.compileExpression(fb, regs, argNodes[i]!, t);
        const pt = sym.argTypes[i] ?? at;
        this.emitConvert(fb, regs, t, t, at, pt);
        argTemps.push(t);
      }
      const win = regs.allocWindow(Math.max(1, argTemps.length));
      for (let i = 0; i < argTemps.length; i++) {
        fb.emitABC(OpCode.MOV, win + i, argTemps[i]!, 0);
      }
      const stageHostMap: Record<string, HostIdValue> = {
        "OideGrid.move": HostId.GRID_MOVE,
        "OideGrid.turnLeft": HostId.GRID_TURN_LEFT,
        "OideGrid.turnRight": HostId.GRID_TURN_RIGHT,
        "OideGrid.pickUp": HostId.GRID_PICK_UP,
        "OideGrid.putDown": HostId.GRID_PUT_DOWN,
        "OideGrid.setMarker": HostId.GRID_SET_MARKER,
        "OideGrid.clearMarker": HostId.GRID_CLEAR_MARKER,
        "OideGrid.isFrontClear": HostId.GRID_IS_FRONT_CLEAR,
        "OideGrid.isLeftClear": HostId.GRID_IS_LEFT_CLEAR,
        "OideGrid.isRightClear": HostId.GRID_IS_RIGHT_CLEAR,
        "OideGrid.isOnItem": HostId.GRID_IS_ON_ITEM,
        "OideGrid.isOnGoal": HostId.GRID_IS_ON_GOAL,
        "OideGrid.getX": HostId.GRID_GET_X,
        "OideGrid.getY": HostId.GRID_GET_Y,
        "OideGrid.getHeading": HostId.GRID_GET_HEADING,
        "OideGrid.setTile": HostId.GRID_SET_TILE,
        "OideGrid.setLabel": HostId.GRID_SET_LABEL,
        "OidePixel.create": HostId.PIXEL_CREATE,
        "OidePixel.getWidth": HostId.PIXEL_GET_WIDTH,
        "OidePixel.getHeight": HostId.PIXEL_GET_HEIGHT,
        "OidePixel.getRed": HostId.PIXEL_GET_RED,
        "OidePixel.getGreen": HostId.PIXEL_GET_GREEN,
        "OidePixel.getBlue": HostId.PIXEL_GET_BLUE,
        "OidePixel.setPixel": HostId.PIXEL_SET_PIXEL,
        "OidePixel.fill": HostId.PIXEL_FILL,
        "OidePixel.fillRect": HostId.PIXEL_FILL_RECT,
        "OidePixel.drawLine": HostId.PIXEL_DRAW_LINE,
        "OidePixel.flush": HostId.PIXEL_FLUSH,
        "OidePlot.create": HostId.PLOT_CREATE,
        "OidePlot.addLine": HostId.PLOT_ADD_LINE,
        "OidePlot.addScatter": HostId.PLOT_ADD_SCATTER,
        "OidePlot.addBar": HostId.PLOT_ADD_BAR,
        "OidePlot.show": HostId.PLOT_SHOW,
        "OideInput.readChunk": HostId.STDIN_READ_CHUNK,
        "OideInput.isValidInt": HostId.STDIN_IS_VALID_INT,
        "OideInput.isValidDouble": HostId.STDIN_IS_VALID_DOUBLE,
        "OideInput.throwNoSuchElement": HostId.TRAP_NO_SUCH_ELEMENT,
        "OideInput.throwInputMismatch": HostId.TRAP_INPUT_MISMATCH,
        "OideInput.throwIllegalState": HostId.TRAP_ILLEGAL_STATE,
        "OideInput.throwNullPointer": HostId.TRAP_NULL_POINTER,
      };
      const hostId = stageHostMap[sym.builtin]!;
      fb.emitABC(OpCode.CALL_HOST, win, argTemps.length, hostId);
      if (!isVoidType(sym.returnType)) {
        fb.emitABC(OpCode.MOV, dst, win, 0);
      }
      regs.restoreTop(saved);
      return;
    }

    // String instance methods
    if (sym.builtin.startsWith("String.")) {
      const recvNode = callee.children()[0]!;
      const recvReg = regs.allocTemp();
      this.compileExpression(fb, regs, recvNode, recvReg);
      const argTemps: number[] = [];
      for (let i = 0; i < argNodes.length; i++) {
        const t = regs.allocTemp();
        const at = this.compileExpression(fb, regs, argNodes[i]!, t);
        const pt = sym.argTypes[i] ?? at;
        this.emitConvert(fb, regs, t, t, at, pt);
        argTemps.push(t);
      }
      const win = regs.allocWindow(1 + argTemps.length);
      fb.emitABC(OpCode.MOV, win, recvReg, 0);
      for (let i = 0; i < argTemps.length; i++) {
        fb.emitABC(OpCode.MOV, win + 1 + i, argTemps[i]!, 0);
      }
      const hostMap: Record<string, HostIdValue> = {
        "String.length": HostId.STR_LENGTH,
        "String.charAt": HostId.STR_CHAR_AT,
        "String.substring1": HostId.STR_SUBSTRING1,
        "String.substring2": HostId.STR_SUBSTRING2,
        "String.equals": HostId.STR_EQUALS,
        "String.indexOf1": HostId.STR_INDEX_OF1,
        "String.indexOf2": HostId.STR_INDEX_OF2,
        "String.toUpperCase": HostId.STR_TO_UPPER,
        "String.toLowerCase": HostId.STR_TO_LOWER,
        "String.trim": HostId.STR_TRIM,
        "String.contains": HostId.STR_CONTAINS,
        "String.startsWith": HostId.STR_STARTS_WITH,
        "String.endsWith": HostId.STR_ENDS_WITH,
        "String.isEmpty": HostId.STR_IS_EMPTY,
        "String.compareTo": HostId.STR_COMPARE_TO,
        "String.replace": HostId.STR_REPLACE,
        "String.concat": HostId.STR_CONCAT_STRICT,
      };
      const hid = hostMap[sym.builtin]!;
      fb.emitABC(OpCode.CALL_HOST, win, 1 + argTemps.length, hid);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return;
    }

    // Math / Integer / Double static methods
    const argTemps: number[] = [];
    for (let i = 0; i < argNodes.length; i++) {
      const t = regs.allocTemp();
      const at = this.compileExpression(fb, regs, argNodes[i]!, t);
      const pt = sym.argTypes[i] ?? at;
      this.emitConvert(fb, regs, t, t, at, pt);
      argTemps.push(t);
    }
    const win = regs.allocWindow(Math.max(1, argTemps.length));
    for (let i = 0; i < argTemps.length; i++) {
      fb.emitABC(OpCode.MOV, win + i, argTemps[i]!, 0);
    }

    let hid: HostIdValue;
    if (sym.builtin === "Math.abs") {
      hid =
        sym.returnType.kind === "primitive" && sym.returnType.name === "long"
          ? HostId.MATH_ABS_LONG
          : sym.returnType.kind === "primitive" && sym.returnType.name === "double"
            ? HostId.MATH_ABS_DOUBLE
            : HostId.MATH_ABS_INT;
    } else if (sym.builtin === "Math.min") {
      hid =
        sym.returnType.kind === "primitive" && sym.returnType.name === "long"
          ? HostId.MATH_MIN_LONG
          : sym.returnType.kind === "primitive" && sym.returnType.name === "double"
            ? HostId.MATH_MIN_DOUBLE
            : HostId.MATH_MIN_INT;
    } else if (sym.builtin === "Math.max") {
      hid =
        sym.returnType.kind === "primitive" && sym.returnType.name === "long"
          ? HostId.MATH_MAX_LONG
          : sym.returnType.kind === "primitive" && sym.returnType.name === "double"
            ? HostId.MATH_MAX_DOUBLE
            : HostId.MATH_MAX_INT;
    } else if (sym.builtin === "Math.sqrt") hid = HostId.MATH_SQRT;
    else if (sym.builtin === "Math.pow") hid = HostId.MATH_POW;
    else if (sym.builtin === "Math.floor") hid = HostId.MATH_FLOOR;
    else if (sym.builtin === "Math.ceil") hid = HostId.MATH_CEIL;
    else if (sym.builtin === "Math.round") hid = HostId.MATH_ROUND;
    else if (sym.builtin === "Math.sin") hid = HostId.MATH_SIN;
    else if (sym.builtin === "Math.cos") hid = HostId.MATH_COS;
    else if (sym.builtin === "Integer.parseInt") hid = HostId.INT_PARSE_INT;
    else if (sym.builtin === "Integer.toString") hid = HostId.TO_STR_INT;
    else if (sym.builtin === "Integer.valueOf") hid = HostId.BOX_INT;
    else if (sym.builtin === "Double.parseDouble") hid = HostId.DOUBLE_PARSE_DOUBLE;
    else if (sym.builtin === "Double.isNaN") hid = HostId.DOUBLE_IS_NAN;
    else hid = HostId.DOUBLE_IS_INFINITE;

    fb.emitABC(OpCode.CALL_HOST, win, argTemps.length, hid);
    fb.emitABC(OpCode.MOV, dst, win, 0);
    regs.restoreTop(saved);
  }

  private compileNewExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): void {
    const sym = this.getResolvedSymbol(node);
    const exprType = this.getExprType(node);

    // `new String("abc")` or `new String()`
    if (isStringType(exprType)) {
      const argList = findDirectChild(node, SyntaxKind.ArgumentList);
      const argNodes = argList ? argList.children() : [];
      if (argNodes.length === 0) {
        this.emitLoadStringLiteral(fb, regs, dst, "");
      } else {
        const saved = regs.currentTop;
        const sReg = regs.allocTemp();
        const t = this.compileExpression(fb, regs, argNodes[0]!, sReg);
        // Allocate a fresh String object copy (distinct reference, identical text!)
        const emptyReg = regs.allocTemp();
        this.emitLoadStringLiteral(fb, regs, emptyReg, "");
        const strReg = regs.allocTemp();
        this.emitToString(fb, regs, strReg, sReg, t);
        const win = regs.allocWindow(2);
        fb.emitABC(OpCode.MOV, win, strReg, 0);
        fb.emitABC(OpCode.MOV, win + 1, emptyReg, 0);
        fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.STR_CONCAT);
        fb.emitABC(OpCode.MOV, dst, win, 0);
        regs.restoreTop(saved);
      }
      return;
    }

    if (sym?.kind !== "constructor") return;
    const ctor = sym.symbol;
    const layout = this.classLayouts.get(ctor.className)!;
    fb.emitABx(OpCode.NEW_OBJ, dst, layout.classId);
    this.emitConstructorCallArgs(fb, regs, node, dst, ctor);
  }

  private compileArrayCreationExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
    arrType: JavaType,
  ): void {
    const initNode = findDirectChild(node, SyntaxKind.ArrayInitializer);
    if (initNode !== null) {
      this.compileInitializer(fb, regs, initNode, arrType, dst);
      return;
    }

    const elemType = arrType.kind === "array" ? arrType.element : TYPE_INT;
    // Size expression(s) are children after the base type node
    const sizeNodes = node
      .children()
      .filter(
        (c) =>
          c.kind !== SyntaxKind.PrimitiveType &&
          c.kind !== SyntaxKind.TypeReference &&
          c.kind !== SyntaxKind.ArrayType,
      );

    if (sizeNodes.length === 0) return;

    const saved = regs.currentTop;
    const sizeRegs: number[] = [];
    for (const sNode of sizeNodes) {
      const sReg = regs.allocTemp();
      const sType = this.compileExpression(fb, regs, sNode, sReg);
      this.emitConvert(fb, regs, sReg, sReg, sType, TYPE_INT);
      sizeRegs.push(sReg);
    }
    this.emitAllocMultiArray(fb, regs, dst, sizeRegs, 0, arrType);
    regs.restoreTop(saved);
  }

  private emitAllocMultiArray(
    fb: FunctionBuilder,
    regs: RegAllocator,
    dst: number,
    sizeRegs: readonly number[],
    dimIdx: number,
    arrType: JavaType,
  ): void {
    const elemType = arrType.kind === "array" ? arrType.element : TYPE_INT;
    const lenReg = sizeRegs[dimIdx]!;
    this.emitNewArray(fb, dst, lenReg, elemType);

    if (dimIdx + 1 >= sizeRegs.length) return;

    const saved = regs.currentTop;
    const idxReg = regs.allocTemp();
    const cmpReg = regs.allocTemp();
    const subReg = regs.allocTemp();
    this.emitLoadInt(fb, idxReg, 0);

    const loopLabel = fb.createLabel();
    const endLabel = fb.createLabel();
    fb.bindLabel(loopLabel);
    this.emitIntComparison(fb, cmpReg, idxReg, lenReg, TokenKind.Lt);
    fb.emitJmpIfZero(cmpReg, endLabel);

    this.emitAllocMultiArray(fb, regs, subReg, sizeRegs, dimIdx + 1, elemType);
    fb.emitABC(OpCode.AASTORE, dst, idxReg, subReg);

    fb.emitAsBx(OpCode.IADD_IMM, idxReg, 1);
    fb.emitJmp(loopLabel);
    fb.bindLabel(endLabel);
    regs.restoreTop(saved);
  }

  private emitNewArray(fb: FunctionBuilder, dst: number, lenReg: number, elemType: JavaType): void {
    if (elemType.kind === "primitive" && elemType.name === "double") {
      fb.emitABC(OpCode.NEW_DOUBLE_ARRAY, dst, lenReg, 0);
    } else if (elemType.kind === "primitive" && elemType.name === "long") {
      fb.emitABC(OpCode.NEW_LONG_ARRAY, dst, lenReg, 0);
    } else if (elemType.kind === "primitive") {
      fb.emitABC(OpCode.NEW_INT_ARRAY, dst, lenReg, 0);
    } else {
      fb.emitABC(OpCode.NEW_REF_ARRAY, dst, lenReg, 0);
    }
  }

  private emitArrayLoad(
    fb: FunctionBuilder,
    dst: number,
    arrReg: number,
    idxReg: number,
    elemType: JavaType,
  ): void {
    if (elemType.kind === "primitive" && elemType.name === "double") {
      fb.emitABC(OpCode.DALOAD, dst, arrReg, idxReg);
    } else if (elemType.kind === "primitive" && elemType.name === "long") {
      fb.emitABC(OpCode.LALOAD, dst, arrReg, idxReg);
    } else if (elemType.kind === "primitive") {
      fb.emitABC(OpCode.IALOAD, dst, arrReg, idxReg);
    } else {
      fb.emitABC(OpCode.AALOAD, dst, arrReg, idxReg);
    }
  }

  private emitArrayStore(
    fb: FunctionBuilder,
    arrReg: number,
    idxReg: number,
    valReg: number,
    elemType: JavaType,
  ): void {
    if (elemType.kind === "primitive" && elemType.name === "double") {
      fb.emitABC(OpCode.DASTORE, arrReg, idxReg, valReg);
    } else if (elemType.kind === "primitive" && elemType.name === "long") {
      fb.emitABC(OpCode.LASTORE, arrReg, idxReg, valReg);
    } else if (elemType.kind === "primitive") {
      fb.emitABC(OpCode.IASTORE, arrReg, idxReg, valReg);
    } else {
      fb.emitABC(OpCode.AASTORE, arrReg, idxReg, valReg);
    }
  }

  private compileUnaryExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
    exprType: JavaType,
  ): JavaType {
    const opTok = node.tokens()[0]!;
    const operand = node.children()[0]!;

    // Special case: negative integer/long literal (e.g. `-2147483648`, `-9223372036854775808L`)
    if (opTok.kind === TokenKind.Minus && operand.kind === SyntaxKind.LiteralExpr) {
      const litTok = operand.tokens()[0]!;
      if (litTok.kind === TokenKind.IntLiteral) {
        this.emitLoadInt(fb, dst, parseIntLiteral(`-${litTok.text}`));
        return TYPE_INT;
      }
      if (litTok.kind === TokenKind.LongLiteral) {
        this.emitLoadLong(fb, dst, parseLongLiteral(`-${litTok.text}`));
        return TYPE_LONG;
      }
    }

    if (opTok.kind === TokenKind.PlusPlus || opTok.kind === TokenKind.MinusMinus) {
      const delta = opTok.kind === TokenKind.PlusPlus ? 1 : -1;
      return this.compileIncDec(fb, regs, operand, dst, delta, true);
    }

    const opType = this.compileExpression(fb, regs, operand, dst);
    switch (opTok.kind) {
      case TokenKind.Plus:
        this.emitConvert(fb, regs, dst, dst, opType, unaryNumericPromotion(opType));
        return exprType;

      case TokenKind.Minus: {
        const promo = unaryNumericPromotion(opType);
        this.emitConvert(fb, regs, dst, dst, opType, promo);
        if (promo.kind === "primitive" && promo.name === "long") {
          fb.emitABC(OpCode.LNEG, dst, dst, 0);
        } else if (promo.kind === "primitive" && promo.name === "double") {
          fb.emitABC(OpCode.DNEG, dst, dst, 0);
        } else {
          fb.emitABC(OpCode.INEG, dst, dst, 0);
        }
        return promo;
      }

      case TokenKind.Bang: {
        const saved = regs.currentTop;
        const zeroReg = regs.allocTemp();
        this.emitLoadInt(fb, zeroReg, 0);
        this.emitIntComparison(fb, dst, dst, zeroReg, TokenKind.EqEq);
        regs.restoreTop(saved);
        return TYPE_BOOLEAN;
      }

      case TokenKind.Tilde: {
        const promo = unaryNumericPromotion(opType);
        this.emitConvert(fb, regs, dst, dst, opType, promo);
        const saved = regs.currentTop;
        const negOne = regs.allocTemp();
        if (promo.kind === "primitive" && promo.name === "long") {
          this.emitLoadLong(fb, negOne, -1n);
          fb.emitABC(OpCode.LXOR, dst, dst, negOne);
        } else {
          this.emitLoadInt(fb, negOne, -1);
          fb.emitABC(OpCode.IXOR, dst, dst, negOne);
        }
        regs.restoreTop(saved);
        return promo;
      }

      default:
        return exprType;
    }
  }

  private compilePostfixExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
    _exprType: JavaType,
  ): JavaType {
    const operand = node.children()[0]!;
    const opTok = node.tokens()[0]!;
    const delta = opTok.kind === TokenKind.PlusPlus ? 1 : -1;
    return this.compileIncDec(fb, regs, operand, dst, delta, false);
  }

  private compileIncDec(
    fb: FunctionBuilder,
    regs: RegAllocator,
    target: SyntaxNode,
    dst: number,
    delta: number,
    isPrefix: boolean,
  ): JavaType {
    const targetType = this.getExprType(target);
    const saved = regs.currentTop;
    const oldVal = regs.allocTemp();
    const newVal = regs.allocTemp();

    const applyDelta = (): void => {
      if (targetType.kind === "primitive" && targetType.name === "long") {
        const oneReg = regs.allocTemp();
        this.emitLoadLong(fb, oneReg, BigInt(delta));
        fb.emitABC(OpCode.LADD, newVal, oldVal, oneReg);
      } else if (targetType.kind === "primitive" && targetType.name === "double") {
        const oneReg = regs.allocTemp();
        this.emitLoadDouble(fb, oneReg, delta);
        fb.emitABC(OpCode.DADD, newVal, oldVal, oneReg);
      } else {
        fb.emitABC(OpCode.MOV, newVal, oldVal, 0);
        fb.emitAsBx(OpCode.IADD_IMM, newVal, delta);
        if (targetType.kind === "primitive" && targetType.name === "char") {
          this.emitConvert(fb, regs, newVal, newVal, TYPE_INT, TYPE_CHAR);
        }
      }
    };

    if (target.kind === SyntaxKind.ArrayAccessExpr) {
      const arrReg = regs.allocTemp();
      const idxReg = regs.allocTemp();
      const arrType = this.compileExpression(fb, regs, target.children()[0]!, arrReg);
      const idxType = this.compileExpression(fb, regs, target.children()[1]!, idxReg);
      this.emitConvert(fb, regs, idxReg, idxReg, idxType, TYPE_INT);
      const elemType = arrType.kind === "array" ? arrType.element : targetType;
      this.emitArrayLoad(fb, oldVal, arrReg, idxReg, elemType);
      applyDelta();
      this.emitArrayStore(fb, arrReg, idxReg, newVal, elemType);
    } else {
      const sym = this.getResolvedSymbol(target);
      if (sym?.kind === "local") {
        const localReg = regs.lookupLocal(sym.symbol.name);
        fb.emitABC(OpCode.MOV, oldVal, localReg, 0);
        applyDelta();
        fb.emitABC(OpCode.MOV, localReg, newVal, 0);
      } else if (sym?.kind === "field") {
        let objReg: number | null = null;
        if (!sym.symbol.isStatic && target.kind === SyntaxKind.MemberAccessExpr) {
          objReg = regs.allocTemp();
          this.compileExpression(fb, regs, target.children()[0]!, objReg);
        }
        this.emitFieldRead(fb, regs, sym.symbol, objReg, oldVal);
        applyDelta();
        this.emitFieldWrite(fb, regs, sym.symbol, objReg, newVal);
      }
    }

    fb.emitABC(OpCode.MOV, dst, isPrefix ? newVal : oldVal, 0);
    regs.restoreTop(saved);
    return targetType;
  }

  private compileBinaryExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
    exprType: JavaType,
  ): JavaType {
    const children = node.children();
    const lhsNode = children[0]!;
    const rhsNode = children[1]!;
    const opTok = node.tokens()[0]!;

    // Short-circuit `&&` and `||`
    if (opTok.kind === TokenKind.AmpAmp) {
      const unbound = this.collectPatternVarNames(lhsNode).filter(
        (pv) => regs.tryLookupLocal(pv) === undefined,
      );
      if (unbound.length > 0) {
        regs.pushScope();
        for (const pv of unbound) regs.bindLocal(pv);
      }
      const endLabel = fb.createLabel();
      this.compileExpression(fb, regs, lhsNode, dst);
      fb.emitJmpIfZero(dst, endLabel);
      this.compileExpression(fb, regs, rhsNode, dst);
      fb.bindLabel(endLabel);
      if (unbound.length > 0) {
        regs.popScope();
      }
      return TYPE_BOOLEAN;
    }

    if (opTok.kind === TokenKind.PipePipe) {
      const unbound = this.collectPatternVarNames(lhsNode).filter(
        (pv) => regs.tryLookupLocal(pv) === undefined,
      );
      if (unbound.length > 0) {
        regs.pushScope();
        for (const pv of unbound) regs.bindLocal(pv);
      }
      const endLabel = fb.createLabel();
      this.compileExpression(fb, regs, lhsNode, dst);
      fb.emitJmpIfNz(dst, endLabel);
      this.compileExpression(fb, regs, rhsNode, dst);
      fb.bindLabel(endLabel);
      if (unbound.length > 0) {
        regs.popScope();
      }
      return TYPE_BOOLEAN;
    }

    const saved = regs.currentTop;
    const lhsReg = regs.allocTemp();
    const rhsReg = regs.allocTemp();
    const lhsType = this.compileExpression(fb, regs, lhsNode, lhsReg);
    const rhsType = this.compileExpression(fb, regs, rhsNode, rhsReg);

    // String concatenation
    if (opTok.kind === TokenKind.Plus && (isStringType(lhsType) || isStringType(rhsType))) {
      const s1 = regs.allocTemp();
      const s2 = regs.allocTemp();
      this.emitToString(fb, regs, s1, lhsReg, lhsType);
      this.emitToString(fb, regs, s2, rhsReg, rhsType);
      const win = regs.allocWindow(2);
      fb.emitABC(OpCode.MOV, win, s1, 0);
      fb.emitABC(OpCode.MOV, win + 1, s2, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.STR_CONCAT);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return TYPE_STRING;
    }

    // Equality & Relational Comparisons
    if (
      opTok.kind === TokenKind.EqEq ||
      opTok.kind === TokenKind.BangEq ||
      opTok.kind === TokenKind.Lt ||
      opTok.kind === TokenKind.LtEq ||
      opTok.kind === TokenKind.Gt ||
      opTok.kind === TokenKind.GtEq
    ) {
      const isEquality = opTok.kind === TokenKind.EqEq || opTok.kind === TokenKind.BangEq;
      const bothNumeric =
        (isNumericType(lhsType) && isNumericType(rhsType)) ||
        (!isEquality && (isNumericType(lhsType) || isIntegerType(lhsType)) && (isNumericType(rhsType) || isIntegerType(rhsType))) ||
        (isEquality &&
          ((isNumericType(lhsType) && isIntegerType(rhsType)) ||
            (isIntegerType(lhsType) && isNumericType(rhsType))));
      if (isBooleanType(lhsType) && isBooleanType(rhsType)) {
        this.emitIntComparison(fb, dst, lhsReg, rhsReg, opTok.kind);
      } else if (bothNumeric) {
        const promo = binaryNumericPromotion(lhsType, rhsType);
        this.emitConvert(fb, regs, lhsReg, lhsReg, lhsType, promo);
        this.emitConvert(fb, regs, rhsReg, rhsReg, rhsType, promo);
        if (promo.kind === "primitive" && promo.name === "long") {
          this.emitLongComparison(fb, regs, dst, lhsReg, rhsReg, opTok.kind);
        } else if (promo.kind === "primitive" && promo.name === "double") {
          this.emitDoubleComparison(fb, regs, dst, lhsReg, rhsReg, opTok.kind);
        } else {
          this.emitIntComparison(fb, dst, lhsReg, rhsReg, opTok.kind);
        }
      } else {
        this.emitRefComparison(fb, dst, lhsReg, rhsReg, opTok.kind);
      }
      regs.restoreTop(saved);
      return TYPE_BOOLEAN;
    }

    // Arithmetic & Bitwise
    const isShift =
      opTok.kind === TokenKind.LtLt ||
      opTok.kind === TokenKind.GtGt ||
      opTok.kind === TokenKind.GtGtGt;
    const promo = isShift
      ? unaryNumericPromotion(lhsType)
      : isBooleanType(lhsType) && isBooleanType(rhsType)
        ? TYPE_BOOLEAN
        : binaryNumericPromotion(lhsType, rhsType);

    if (
      (isNumericType(lhsType) || isIntegerType(lhsType)) &&
      (isNumericType(rhsType) || isIntegerType(rhsType))
    ) {
      this.emitConvert(fb, regs, lhsReg, lhsReg, lhsType, promo);
      if (isShift) {
        this.emitConvert(fb, regs, rhsReg, rhsReg, rhsType, TYPE_INT);
      } else {
        this.emitConvert(fb, regs, rhsReg, rhsReg, rhsType, promo);
      }
    }

    this.emitArithmeticOp(fb, dst, lhsReg, rhsReg, opTok.kind, promo);
    regs.restoreTop(saved);
    return exprType;
  }

  private emitArithmeticOp(
    fb: FunctionBuilder,
    dst: number,
    lhsReg: number,
    rhsReg: number,
    op: TokenKind,
    promo: JavaType,
  ): void {
    const isLong = promo.kind === "primitive" && promo.name === "long";
    const isDouble = promo.kind === "primitive" && promo.name === "double";

    switch (op) {
      case TokenKind.Plus:
        fb.emitABC(isDouble ? OpCode.DADD : isLong ? OpCode.LADD : OpCode.IADD, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Minus:
        fb.emitABC(isDouble ? OpCode.DSUB : isLong ? OpCode.LSUB : OpCode.ISUB, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Star:
        fb.emitABC(isDouble ? OpCode.DMUL : isLong ? OpCode.LMUL : OpCode.IMUL, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Slash:
        fb.emitABC(isDouble ? OpCode.DDIV : isLong ? OpCode.LDIV : OpCode.IDIV, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Percent:
        fb.emitABC(isDouble ? OpCode.DREM : isLong ? OpCode.LREM : OpCode.IREM, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Amp:
        fb.emitABC(isLong ? OpCode.LAND : OpCode.IAND, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Pipe:
        fb.emitABC(isLong ? OpCode.LOR : OpCode.IOR, dst, lhsReg, rhsReg);
        return;
      case TokenKind.Caret:
        fb.emitABC(isLong ? OpCode.LXOR : OpCode.IXOR, dst, lhsReg, rhsReg);
        return;
      case TokenKind.LtLt:
        fb.emitABC(isLong ? OpCode.LSHL : OpCode.ISHL, dst, lhsReg, rhsReg);
        return;
      case TokenKind.GtGt:
        fb.emitABC(isLong ? OpCode.LSHR : OpCode.ISHR, dst, lhsReg, rhsReg);
        return;
      case TokenKind.GtGtGt:
        fb.emitABC(isLong ? OpCode.LUSHR : OpCode.IUSHR, dst, lhsReg, rhsReg);
        return;
      default:
        return;
    }
  }

  private emitIntComparison(
    fb: FunctionBuilder,
    dst: number,
    lhs: number,
    rhs: number,
    op: TokenKind,
  ): void {
    const trueLabel = fb.createLabel();
    const endLabel = fb.createLabel();
    switch (op) {
      case TokenKind.Lt:
        fb.emitCondJmp(OpCode.JMP_ILT, lhs, rhs, trueLabel);
        break;
      case TokenKind.LtEq:
        fb.emitCondJmp(OpCode.JMP_ILE, lhs, rhs, trueLabel);
        break;
      case TokenKind.Gt:
        fb.emitCondJmp(OpCode.JMP_ILT, rhs, lhs, trueLabel);
        break;
      case TokenKind.GtEq:
        fb.emitCondJmp(OpCode.JMP_ILE, rhs, lhs, trueLabel);
        break;
      case TokenKind.EqEq:
        fb.emitCondJmp(OpCode.JMP_IEQ, lhs, rhs, trueLabel);
        break;
      case TokenKind.BangEq:
        fb.emitCondJmp(OpCode.JMP_INE, lhs, rhs, trueLabel);
        break;
      default:
        break;
    }
    this.emitLoadInt(fb, dst, 0);
    fb.emitJmp(endLabel);
    fb.bindLabel(trueLabel);
    this.emitLoadInt(fb, dst, 1);
    fb.bindLabel(endLabel);
  }

  private emitRefComparison(
    fb: FunctionBuilder,
    dst: number,
    lhs: number,
    rhs: number,
    op: TokenKind,
  ): void {
    const trueLabel = fb.createLabel();
    const endLabel = fb.createLabel();
    if (op === TokenKind.EqEq) {
      fb.emitCondJmp(OpCode.JMP_REF_EQ, lhs, rhs, trueLabel);
    } else {
      fb.emitCondJmp(OpCode.JMP_REF_NE, lhs, rhs, trueLabel);
    }
    this.emitLoadInt(fb, dst, 0);
    fb.emitJmp(endLabel);
    fb.bindLabel(trueLabel);
    this.emitLoadInt(fb, dst, 1);
    fb.bindLabel(endLabel);
  }

  private emitLongComparison(
    fb: FunctionBuilder,
    regs: RegAllocator,
    dst: number,
    lhs: number,
    rhs: number,
    op: TokenKind,
  ): void {
    const saved = regs.currentTop;
    const cmpReg = regs.allocTemp();
    const zeroReg = regs.allocTemp();
    fb.emitABC(OpCode.LCMP, cmpReg, lhs, rhs);
    this.emitLoadInt(fb, zeroReg, 0);
    this.emitIntComparison(fb, dst, cmpReg, zeroReg, op);
    regs.restoreTop(saved);
  }

  private emitDoubleComparison(
    fb: FunctionBuilder,
    regs: RegAllocator,
    dst: number,
    lhs: number,
    rhs: number,
    op: TokenKind,
  ): void {
    const saved = regs.currentTop;
    const cmpReg = regs.allocTemp();
    const expectedReg = regs.allocTemp();
    fb.emitABC(OpCode.DCMP, cmpReg, lhs, rhs);
    // DCMP yields: -1 (lhs<rhs), 0 (lhs==rhs), 1 (lhs>rhs), 2 (NaN)
    if (op === TokenKind.BangEq) {
      this.emitLoadInt(fb, expectedReg, 0);
      this.emitIntComparison(fb, dst, cmpReg, expectedReg, TokenKind.BangEq);
    } else if (op === TokenKind.EqEq) {
      this.emitLoadInt(fb, expectedReg, 0);
      this.emitIntComparison(fb, dst, cmpReg, expectedReg, TokenKind.EqEq);
    } else if (op === TokenKind.Lt) {
      this.emitLoadInt(fb, expectedReg, -1);
      this.emitIntComparison(fb, dst, cmpReg, expectedReg, TokenKind.EqEq);
    } else if (op === TokenKind.LtEq) {
      this.emitLoadInt(fb, expectedReg, 0);
      this.emitIntComparison(fb, dst, cmpReg, expectedReg, TokenKind.LtEq);
    } else if (op === TokenKind.Gt) {
      this.emitLoadInt(fb, expectedReg, 1);
      this.emitIntComparison(fb, dst, cmpReg, expectedReg, TokenKind.EqEq);
    } else if (op === TokenKind.GtEq) {
      // true iff cmpReg === 0 || cmpReg === 1
      const nanReg = regs.allocTemp();
      const zeroReg = regs.allocTemp();
      const falseLabel = fb.createLabel();
      const endLabel = fb.createLabel();
      this.emitLoadInt(fb, nanReg, 2);
      fb.emitCondJmp(OpCode.JMP_IEQ, cmpReg, nanReg, falseLabel);
      this.emitLoadInt(fb, zeroReg, 0);
      this.emitIntComparison(fb, dst, cmpReg, zeroReg, TokenKind.GtEq);
      fb.emitJmp(endLabel);
      fb.bindLabel(falseLabel);
      this.emitLoadInt(fb, dst, 0);
      fb.bindLabel(endLabel);
    }
    regs.restoreTop(saved);
  }

  private compileAssignmentExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): JavaType {
    const lhsNode = node.children()[0]!;
    const rhsNode = node.children()[1]!;
    const opTok = node.tokens()[0]!;
    const lhsType = this.getExprType(lhsNode);

    const saved = regs.currentTop;
    const rhsReg = regs.allocTemp();

    const computeCompound = (curValReg: number, outReg: number): void => {
      const rhsType = this.compileExpression(fb, regs, rhsNode, rhsReg);
      if (opTok.kind === TokenKind.PlusAssign && isStringType(lhsType)) {
        const s1 = regs.allocTemp();
        const s2 = regs.allocTemp();
        this.emitToString(fb, regs, s1, curValReg, lhsType);
        this.emitToString(fb, regs, s2, rhsReg, rhsType);
        const win = regs.allocWindow(2);
        fb.emitABC(OpCode.MOV, win, s1, 0);
        fb.emitABC(OpCode.MOV, win + 1, s2, 0);
        fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.STR_CONCAT);
        fb.emitABC(OpCode.MOV, outReg, win, 0);
        return;
      }

      const binOpMap: Partial<Record<TokenKind, TokenKind>> = {
        [TokenKind.PlusAssign]: TokenKind.Plus,
        [TokenKind.MinusAssign]: TokenKind.Minus,
        [TokenKind.StarAssign]: TokenKind.Star,
        [TokenKind.SlashAssign]: TokenKind.Slash,
        [TokenKind.PercentAssign]: TokenKind.Percent,
        [TokenKind.AmpAssign]: TokenKind.Amp,
        [TokenKind.PipeAssign]: TokenKind.Pipe,
        [TokenKind.CaretAssign]: TokenKind.Caret,
        [TokenKind.LtLtAssign]: TokenKind.LtLt,
        [TokenKind.GtGtAssign]: TokenKind.GtGt,
        [TokenKind.GtGtGtAssign]: TokenKind.GtGtGt,
      };
      const binOp = binOpMap[opTok.kind] ?? TokenKind.Plus;
      const isShift =
        binOp === TokenKind.LtLt || binOp === TokenKind.GtGt || binOp === TokenKind.GtGtGt;
      const promo = isShift
        ? unaryNumericPromotion(lhsType)
        : binaryNumericPromotion(lhsType, rhsType);
      const aReg = regs.allocTemp();
      const bReg = regs.allocTemp();
      this.emitConvert(fb, regs, aReg, curValReg, lhsType, promo);
      this.emitConvert(fb, regs, bReg, rhsReg, rhsType, isShift ? TYPE_INT : promo);
      this.emitArithmeticOp(fb, outReg, aReg, bReg, binOp, promo);
      this.emitConvert(fb, regs, outReg, outReg, promo, lhsType);
    };

    if (lhsNode.kind === SyntaxKind.ArrayAccessExpr) {
      const arrReg = regs.allocTemp();
      const idxReg = regs.allocTemp();
      const arrType = this.compileExpression(fb, regs, lhsNode.children()[0]!, arrReg);
      const idxType = this.compileExpression(fb, regs, lhsNode.children()[1]!, idxReg);
      this.emitConvert(fb, regs, idxReg, idxReg, idxType, TYPE_INT);
      const elemType = arrType.kind === "array" ? arrType.element : lhsType;

      if (opTok.kind === TokenKind.Assign) {
        const rt = this.compileExpression(fb, regs, rhsNode, rhsReg);
        this.emitConvert(fb, regs, rhsReg, rhsReg, rt, elemType);
        this.emitArrayStore(fb, arrReg, idxReg, rhsReg, elemType);
        fb.emitABC(OpCode.MOV, dst, rhsReg, 0);
      } else {
        const curReg = regs.allocTemp();
        const outReg = regs.allocTemp();
        this.emitArrayLoad(fb, curReg, arrReg, idxReg, elemType);
        computeCompound(curReg, outReg);
        this.emitArrayStore(fb, arrReg, idxReg, outReg, elemType);
        fb.emitABC(OpCode.MOV, dst, outReg, 0);
      }
      regs.restoreTop(saved);
      return lhsType;
    }

    const sym = this.getResolvedSymbol(lhsNode);
    if (sym?.kind === "local") {
      const localReg = regs.lookupLocal(sym.symbol.name);
      if (opTok.kind === TokenKind.Assign) {
        const rt = this.compileExpression(fb, regs, rhsNode, rhsReg);
        this.emitConvert(fb, regs, localReg, rhsReg, rt, lhsType);
      } else {
        // JLS §15.26.2: save current LHS value BEFORE evaluating RHS (e.g. `x += (x = 3)`)
        const curReg = regs.allocTemp();
        fb.emitABC(OpCode.MOV, curReg, localReg, 0);
        computeCompound(curReg, localReg);
      }
      fb.emitABC(OpCode.MOV, dst, localReg, 0);
    } else if (sym?.kind === "field") {
      let objReg: number | null = null;
      if (!sym.symbol.isStatic && lhsNode.kind === SyntaxKind.MemberAccessExpr) {
        objReg = regs.allocTemp();
        this.compileExpression(fb, regs, lhsNode.children()[0]!, objReg);
      }
      if (opTok.kind === TokenKind.Assign) {
        const rt = this.compileExpression(fb, regs, rhsNode, rhsReg);
        this.emitConvert(fb, regs, rhsReg, rhsReg, rt, lhsType);
        this.emitFieldWrite(fb, regs, sym.symbol, objReg, rhsReg);
        fb.emitABC(OpCode.MOV, dst, rhsReg, 0);
      } else {
        const curReg = regs.allocTemp();
        const outReg = regs.allocTemp();
        this.emitFieldRead(fb, regs, sym.symbol, objReg, curReg);
        computeCompound(curReg, outReg);
        this.emitFieldWrite(fb, regs, sym.symbol, objReg, outReg);
        fb.emitABC(OpCode.MOV, dst, outReg, 0);
      }
    }

    regs.restoreTop(saved);
    return lhsType;
  }

  private emitTypeMatchJump(
    fb: FunctionBuilder,
    regs: RegAllocator,
    objReg: number,
    targetType: JavaType,
    trueLabel: number,
  ): void {
    const saved = regs.currentTop;
    const tagReg = regs.allocTemp();
    const expReg = regs.allocTemp();
    const diffReg = regs.allocTemp();
    fb.emitABC(OpCode.GET_HEAP_TAG, tagReg, objReg, 0);

    if (targetType.kind === "class") {
      if (targetType.name === "Object") {
        fb.emitJmpIfNz(tagReg, trueLabel);
      } else if (targetType.name === "String") {
        this.emitLoadInt(fb, expReg, 1000 + STRING_CLASS_ID);
        fb.emitABC(OpCode.ISUB, diffReg, tagReg, expReg);
        fb.emitJmpIfZero(diffReg, trueLabel);
      } else if (targetType.name === "Integer") {
        this.emitLoadInt(fb, expReg, 1000 + INTEGER_CLASS_ID);
        fb.emitABC(OpCode.ISUB, diffReg, tagReg, expReg);
        fb.emitJmpIfZero(diffReg, trueLabel);
      } else {
        for (const [clsName, layout] of this.classLayouts.entries()) {
          if (this.model.isSubtype(clsName, targetType.name)) {
            this.emitLoadInt(fb, expReg, 1000 + layout.classId);
            fb.emitABC(OpCode.ISUB, diffReg, tagReg, expReg);
            fb.emitJmpIfZero(diffReg, trueLabel);
          }
        }
      }
    } else if (targetType.kind === "array") {
      const elem = targetType.element;
      const expectedTag =
        elem.kind === "primitive" && elem.name === "double"
          ? 3
          : elem.kind === "primitive" && elem.name === "long"
            ? 2
            : elem.kind === "primitive"
              ? 1
              : 4;
      this.emitLoadInt(fb, expReg, expectedTag);
      fb.emitABC(OpCode.ISUB, diffReg, tagReg, expReg);
      fb.emitJmpIfZero(diffReg, trueLabel);
    }

    regs.restoreTop(saved);
  }

  private collectPatternVarNames(expr: SyntaxNode): string[] {
    const out: string[] = [];
    const visit = (n: SyntaxNode): void => {
      if (n.kind === SyntaxKind.InstanceofExpr) {
        const tp = findDirectChild(n, SyntaxKind.TypePattern);
        if (tp !== null) {
          const tok = findDirectToken(tp, TokenKind.Identifier);
          if (tok !== null && !out.includes(tok.text)) {
            out.push(tok.text);
          }
        }
        return;
      }
      if (
        n.kind === SyntaxKind.ParenthesizedExpr ||
        n.kind === SyntaxKind.UnaryExpr ||
        n.kind === SyntaxKind.BinaryExpr
      ) {
        for (const c of n.children()) visit(c);
      }
    };
    visit(expr);
    return out;
  }

  private cannotCompleteNormally(stmt: SyntaxNode): boolean {
    switch (stmt.kind) {
      case SyntaxKind.ReturnStmt:
      case SyntaxKind.ThrowStmt:
      case SyntaxKind.BreakStmt:
      case SyntaxKind.ContinueStmt:
        return true;
      case SyntaxKind.Block:
        return stmt.children().some((c) => this.cannotCompleteNormally(c));
      case SyntaxKind.IfStmt: {
        const ch = stmt.children();
        if (ch.length < 3) return false;
        return this.cannotCompleteNormally(ch[1]!) && this.cannotCompleteNormally(ch[2]!);
      }
      default:
        return false;
    }
  }

  private compileInstanceofExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
  ): void {
    const exprNode = node.children()[0]!;
    const typeNode = node.children().find(
      (c) =>
        c.kind === SyntaxKind.TypeReference ||
        c.kind === SyntaxKind.ArrayType ||
        c.kind === SyntaxKind.PrimitiveType,
    );
    const targetType = typeNode
      ? this.model.exprTypes.get(makeNodeKey(this.currentUri, typeNode.id)) ?? TYPE_INT
      : TYPE_INT;

    const typePat = findDirectChild(node, SyntaxKind.TypePattern);
    const patTok = typePat ? findDirectToken(typePat, TokenKind.Identifier) : null;

    const saved = regs.currentTop;
    const objReg = regs.allocTemp();
    this.compileExpression(fb, regs, exprNode, objReg);

    const falseLabel = fb.createLabel();
    const trueLabel = fb.createLabel();
    const endLabel = fb.createLabel();

    // null instanceof T is always false
    fb.emitJmpIfZero(objReg, falseLabel);
    this.emitTypeMatchJump(fb, regs, objReg, targetType, trueLabel);

    fb.bindLabel(falseLabel);
    this.emitLoadInt(fb, dst, 0);
    fb.emitJmp(endLabel);
    fb.bindLabel(trueLabel);
    if (patTok !== null) {
      const patReg = regs.tryLookupLocal(patTok.text);
      if (patReg !== undefined) {
        fb.emitABC(OpCode.MOV, patReg, objReg, 0);
      }
    }
    this.emitLoadInt(fb, dst, 1);
    fb.bindLabel(endLabel);
    regs.restoreTop(saved);
  }

  private compileSwitchExpr(
    fb: FunctionBuilder,
    regs: RegAllocator,
    node: SyntaxNode,
    dst: number,
    exprType: JavaType,
  ): void {
    const selector = node.children()[0]!;
    const switchBlock = findDirectChild(node, SyntaxKind.SwitchBlock);
    if (!switchBlock) return;

    const saved = regs.currentTop;
    const selReg = regs.allocTemp();
    const rawSelType = this.compileExpression(fb, regs, selector, selReg);
    let selType = rawSelType;
    if (isIntegerType(rawSelType)) {
      this.emitConvert(fb, regs, selReg, selReg, rawSelType, TYPE_INT);
      selType = TYPE_INT;
    }
    this.emitSwitchNullCheck(fb, regs, selReg, selType);

    const rules = switchBlock.children().filter((c) => c.kind === SyntaxKind.SwitchRule);
    const endLabel = fb.createLabel();
    const ruleLabels = rules.map(() => fb.createLabel());
    let defaultLabel = endLabel;

    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      const label = findDirectChild(rule, SyntaxKind.SwitchLabel);
      if (!label) continue;
      if (findDirectToken(label, TokenKind.DefaultKeyword) !== null) {
        defaultLabel = ruleLabels[i]!;
      }
      for (const caseExpr of label.children()) {
        if (caseExpr.kind === SyntaxKind.TypePattern) continue;
        const cs = regs.currentTop;
        const caseReg = regs.allocTemp();
        const caseType = this.compileExpression(fb, regs, caseExpr, caseReg);
        const eqReg = regs.allocTemp();
        if (isStringType(selType)) {
          const win = regs.allocWindow(2);
          fb.emitABC(OpCode.MOV, win, selReg, 0);
          fb.emitABC(OpCode.MOV, win + 1, caseReg, 0);
          fb.emitABC(OpCode.CALL_HOST, win, 2, HostId.STR_EQUALS);
          fb.emitABC(OpCode.MOV, eqReg, win, 0);
        } else {
          this.emitConvert(fb, regs, caseReg, caseReg, caseType, selType);
          this.emitIntComparison(fb, eqReg, selReg, caseReg, TokenKind.EqEq);
        }
        fb.emitJmpIfNz(eqReg, ruleLabels[i]!);
        regs.restoreTop(cs);
      }
    }
    fb.emitJmp(defaultLabel);

    this.yieldTargets.push({ dst, exprType, endLabel });
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      fb.bindLabel(ruleLabels[i]!);
      const body = rule.children().find((c) => c.kind !== SyntaxKind.SwitchLabel);
      if (body) {
        if (body.kind === SyntaxKind.Block) {
          this.compileBlock(fb, regs, body);
        } else {
          const t = this.compileExpression(fb, regs, body, dst);
          this.emitConvert(fb, regs, dst, dst, t, exprType);
        }
      }
      fb.emitJmp(endLabel);
    }
    this.yieldTargets.pop();
    fb.bindLabel(endLabel);
    regs.restoreTop(saved);
  }

  // -------------------------------------------------------------------------
  // Type Conversions & Stringification
  // -------------------------------------------------------------------------

  private emitConvert(
    fb: FunctionBuilder,
    regs: RegAllocator,
    dst: number,
    src: number,
    from: JavaType,
    to: JavaType,
  ): void {
    if (from.kind === "primitive" && to.kind === "primitive") {
      if (from.name === to.name) {
        if (dst !== src) fb.emitABC(OpCode.MOV, dst, src, 0);
        return;
      }
      if ((from.name === "int" || from.name === "char") && to.name === "long") {
        fb.emitABC(OpCode.I2L, dst, src, 0);
        return;
      }
      if ((from.name === "int" || from.name === "char") && to.name === "double") {
        fb.emitABC(OpCode.I2D, dst, src, 0);
        return;
      }
      if (from.name === "long" && to.name === "double") {
        fb.emitABC(OpCode.L2D, dst, src, 0);
        return;
      }
      if (from.name === "long" && (to.name === "int" || to.name === "char")) {
        fb.emitABC(OpCode.L2I, dst, src, 0);
        if (to.name === "char") {
          const saved = regs.currentTop;
          const maskReg = regs.allocTemp();
          this.emitLoadInt(fb, maskReg, 0xffff);
          fb.emitABC(OpCode.IAND, dst, dst, maskReg);
          regs.restoreTop(saved);
        }
        return;
      }
      if (from.name === "double" && (to.name === "int" || to.name === "char")) {
        fb.emitABC(OpCode.D2I, dst, src, 0);
        if (to.name === "char") {
          const saved = regs.currentTop;
          const maskReg = regs.allocTemp();
          this.emitLoadInt(fb, maskReg, 0xffff);
          fb.emitABC(OpCode.IAND, dst, dst, maskReg);
          regs.restoreTop(saved);
        }
        return;
      }
      if (from.name === "double" && to.name === "long") {
        fb.emitABC(OpCode.D2L, dst, src, 0);
        return;
      }
      if (from.name === "int" && to.name === "char") {
        const saved = regs.currentTop;
        const maskReg = regs.allocTemp();
        this.emitLoadInt(fb, maskReg, 0xffff);
        fb.emitABC(OpCode.IAND, dst, src, maskReg);
        regs.restoreTop(saved);
        return;
      }
      if (from.name === "char" && to.name === "int") {
        if (dst !== src) fb.emitABC(OpCode.MOV, dst, src, 0);
        return;
      }
    }
    // Boxing: `int` -> `Integer` or `Object`
    if (
      from.kind === "primitive" &&
      from.name === "int" &&
      to.kind === "class" &&
      (to.name === "Integer" || to.name === "Object")
    ) {
      const saved = regs.currentTop;
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, src, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.BOX_INT);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      regs.restoreTop(saved);
      return;
    }
    // Unboxing: `Integer` -> `int` / `long` / `double`
    if (
      from.kind === "class" &&
      from.name === "Integer" &&
      to.kind === "primitive" &&
      (to.name === "int" || to.name === "long" || to.name === "double")
    ) {
      const saved = regs.currentTop;
      const win = regs.allocWindow(1);
      fb.emitABC(OpCode.MOV, win, src, 0);
      fb.emitABC(OpCode.CALL_HOST, win, 1, HostId.UNBOX_INT);
      fb.emitABC(OpCode.MOV, dst, win, 0);
      if (to.name === "long") {
        fb.emitABC(OpCode.I2L, dst, dst, 0);
      } else if (to.name === "double") {
        fb.emitABC(OpCode.I2D, dst, dst, 0);
      }
      regs.restoreTop(saved);
      return;
    }
    if (dst !== src) {
      fb.emitABC(OpCode.MOV, dst, src, 0);
    }
  }

  private collectToStringImplementations(
    staticClassName: string,
  ): { readonly classId: number; readonly fnId: number }[] {
    const out: { readonly classId: number; readonly fnId: number }[] = [];
    for (const [clsName, layout] of this.classLayouts.entries()) {
      if (staticClassName !== "Object" && !this.model.isSubtype(clsName, staticClassName)) {
        continue;
      }
      const m = this.resolveMethodInHierarchy(clsName, "toString()");
      if (m && !m.isStatic) {
        const fnId = this.methodFnIds.get(m.id);
        if (fnId !== undefined) {
          out.push({ classId: layout.classId, fnId });
        }
      }
    }
    return out;
  }

  private emitToString(
    fb: FunctionBuilder,
    regs: RegAllocator,
    dst: number,
    src: number,
    from: JavaType,
  ): void {
    if (isStringType(from)) {
      if (dst !== src) fb.emitABC(OpCode.MOV, dst, src, 0);
      return;
    }

    // Virtual bytecode dispatch for user classes overriding `toString()` (zero host re-entrancy!)
    if (from.kind === "class") {
      const impls = this.collectToStringImplementations(from.name);
      if (impls.length > 0) {
        const saved = regs.currentTop;
        const nullLabel = fb.createLabel();
        const fallbackLabel = fb.createLabel();
        const endLabel = fb.createLabel();

        fb.emitJmpIfZero(src, nullLabel);

        const tagReg = regs.allocTemp();
        const expReg = regs.allocTemp();
        const diffReg = regs.allocTemp();
        fb.emitABC(OpCode.GET_HEAP_TAG, tagReg, src, 0);

        for (const impl of impls) {
          const nextLabel = fb.createLabel();
          this.emitLoadInt(fb, expReg, 1000 + impl.classId);
          fb.emitABC(OpCode.ISUB, diffReg, tagReg, expReg);
          fb.emitJmpIfNz(diffReg, nextLabel);

          const win = regs.allocWindow(1);
          fb.emitABC(OpCode.MOV, win, src, 0);
          fb.emitABx(OpCode.CALL, win, impl.fnId);
          fb.emitABC(OpCode.MOV, dst, win, 0);
          fb.emitJmp(endLabel);

          fb.bindLabel(nextLabel);
        }

        fb.bindLabel(fallbackLabel);
        const fbWin = regs.allocWindow(1);
        fb.emitABC(OpCode.MOV, fbWin, src, 0);
        fb.emitABC(OpCode.CALL_HOST, fbWin, 1, HostId.TO_STR_OBJ);
        fb.emitABC(OpCode.MOV, dst, fbWin, 0);
        fb.emitJmp(endLabel);

        fb.bindLabel(nullLabel);
        this.emitLoadStringLiteral(fb, regs, dst, "null");

        fb.bindLabel(endLabel);
        regs.restoreTop(saved);
        return;
      }
    }

    const saved = regs.currentTop;
    const win = regs.allocWindow(1);
    fb.emitABC(OpCode.MOV, win, src, 0);

    let hid: HostIdValue = HostId.TO_STR_OBJ;
    if (from.kind === "primitive") {
      if (from.name === "int") hid = HostId.TO_STR_INT;
      else if (from.name === "long") hid = HostId.TO_STR_LONG;
      else if (from.name === "double") hid = HostId.TO_STR_DOUBLE;
      else if (from.name === "boolean") hid = HostId.TO_STR_BOOL;
      else if (from.name === "char") hid = HostId.TO_STR_CHAR;
    } else if (isIntegralType(from)) {
      hid = HostId.TO_STR_INT;
    }

    fb.emitABC(OpCode.CALL_HOST, win, 1, hid);
    fb.emitABC(OpCode.MOV, dst, win, 0);
    regs.restoreTop(saved);
  }
}

/**
 * Compile a semantically valid `SemanticModel` into verified 32-bit register bytecode.
 */
export function compileToBytecode(model: SemanticModel): CompiledJavaArtifact {
  if (model.hasErrors) {
    throw new Error("Cannot compile Java program with semantic or syntax errors");
  }
  const compiler = new JavaBytecodeCompiler(model);
  return compiler.compile();
}
