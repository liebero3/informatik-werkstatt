/**
 * 2-Phase Clean-Room Java 21 Semantic Analyzer (`@oide/java-engine/semantics`).
 *
 * Phase 1: Workspace Declaration Index (classes, fields, constructors, methods,
 *          inheritance hierarchy, 3-color cycle detection, default constructors).
 * Phase 2: Method Body Typechecking, Overload Resolution, Lexical Scoping,
 *          `var` inference, Definite Return CFG, `final` mutation & loop checks.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import type {
  CompilationUnitMode,
  Diagnostic,
  FileUri,
  JavaWorkspaceConfig,
  LineIndex,
  TextSpan,
} from "../contracts/index.js";
import {
  diagInvalidLiteral,
  findNumberProblem,
  parseJava,
  readTextLiteral,
  SyntaxKind,
  SyntaxNode,
  SyntaxToken,
  TokenKind,
  withoutParentheses,
  type ParseResult,
} from "../syntax/index.js";
import {
  diagAbstractInstantiation,
  diagAmbiguousField,
  diagAssertIgnoredWarning,
  diagBreakContinueOutsideLoop,
  diagCannotExtendFinal,
  diagConstantWithoutValue,
  diagCyclicInheritance,
  diagDuplicateDeclaration,
  diagExceptionProblem,
  diagFieldTooEarly,
  diagFinalMutation,
  diagIncompleteSwitch,
  diagInterfaceMethodOnObject,
  diagInvalidOverride,
  diagMisplacedInitializerBlock,
  diagMisplacedStatement,
  diagMissingImplementation,
  diagMissingMethodBody,
  diagOverridesNothing,
  diagMissingReturn,
  diagMissingSuperCall,
  diagNotAStatement,
  diagNotAVariable,
  diagBeforeObjectExists,
  diagFinalWithoutValue,
  diagNotAllowed,
  diagNotConstant,
  diagNotEnumConstant,
  diagPrimitiveTypeArgument,
  diagRecursiveConstructor,
  diagOverloadAmbiguous,
  diagPrivateMember,
  diagStaticFieldInEnum,
  diagStringEqualityWarning,
  diagSuperWithoutBody,
  diagTypeMismatch,
  diagTypeArgumentCount,
  diagTypeParameterAsClass,
  diagUncheckableType,
  diagUnknownLabel,
  diagUnresolvedSymbol,
  diagUnsupportedJavaClass,
  diagUnsupportedSyntax,
  diagCharInsteadOfString,
  diagRenamedNrwMethod,
  diagUnsupportedJavaMethod,
  diagStaticMethodOnObject,
  diagUnsupportedJavaOverload,
  diagWrongInheritance,
  diagWrongValueCount,
  type ExceptionProblem,
  type OverridingProblem,
} from "./diagnostics.js";
import {
  isJavaApiClass,
  isJavaApiMethod,
  nrwNameForJavaMethod,
  primitiveTypeForWrapper,
  simpleNameOfJavaClass,
} from "./java-api.js";
import {
  catchTypeNodes,
  CheckedExceptionRules,
  containsThrow,
  isClassLiteralOfAssertThrows,
  type MethodOverride,
} from "./checked-exceptions.js";
import {
  getThrowablesSource,
  isJavaThrowable,
  qualifiedThrowableName,
  THROWABLES_URI,
  throwableClassName,
  usesExceptions,
} from "./java-throwables.js";
import { ConstantExpressions, type ConstantValue } from "./constant-expressions.js";
import { calledConstructor, findDeclarationProblems, findFieldsWithoutValue, findSealedProblems, findSwitchProblems, findVarProblem, isOwnName, type CodeLookup } from "./structure-rules.js";
import { hasBody, MethodResolver } from "./method-resolution.js";
import {
  binaryNumericPromotion,
  canCast,
  isAssignable,
  isAssignableStrict,
  isBooleanType,
  isCharArrayType,
  isErrorType,
  isIntegerType,
  isIntegralType,
  isNumericType,
  isParamsApplicable,
  isParamsApplicableStrict,
  isParamsMoreSpecific,
  isReferenceType,
  isStringType,
  allIdentical,
  allTypesOf,
  classNamesOf,
  isClassItself,
  isVoidType,
  makeArrayType,
  makeClassType,
  substituteTypeParams,
  TYPE_BOOLEAN,
  TYPE_CHAR,
  TYPE_DOUBLE,
  TYPE_ERROR,
  TYPE_INT,
  TYPE_INTEGER,
  TYPE_LONG,
  TYPE_NULL,
  TYPE_OBJECT,
  TYPE_STRING,
  TYPE_VOID,
  typesEqual,
  typesIdentical,
  wrapperNameOf,
  typeWithMembersOf,
  withInterfaces,
  typeToString,
  unaryNumericPromotion,
  choicesOf,
  type JavaType,
  settledType,
  type SubtypePredicate,
} from "./types.js";
import { findDeclaredTypeName, findDeclaredTypes } from "./declared-types.js";
import { findSyntaxProblems } from "./syntax-rules.js";
import { findUnsupportedSyntax, RESERVED_CLASS_NAMES } from "./unsupported-syntax.js";

// ---------------------------------------------------------------------------
// Public Semantic Model Data Structures
// ---------------------------------------------------------------------------

export interface SourceFileInput {
  readonly uri: FileUri;
  readonly source: string;
}

export interface AnalyzeOptions {
  readonly config?: Partial<JavaWorkspaceConfig>;
  readonly compilationMode?: CompilationUnitMode;
}

export interface ParsedFileUnit {
  readonly uri: FileUri;
  readonly parseResult: ParseResult;
}

export interface ParameterSymbol {
  readonly name: string;
  readonly type: JavaType;
  readonly isFinal: boolean;
  readonly span: TextSpan;
}

export interface FieldSymbol {
  readonly className: string;
  readonly name: string;
  readonly type: JavaType;
  readonly isStatic: boolean;
  readonly isFinal: boolean;
  readonly isPrivate?: boolean;
  readonly uri: FileUri;
  readonly nodeId: number;
  readonly span: TextSpan;
  readonly initializerNode: SyntaxNode | null;
}

type FieldModifiers = Pick<FieldSymbol, "isStatic" | "isFinal" | "isPrivate">;

/** Start value of a field or a `{ ... }` block in the class body. */
export interface InitializerSymbol {
  readonly isStatic: boolean;
  readonly code:
    | { readonly kind: "field"; readonly field: FieldSymbol; readonly valueNode: SyntaxNode }
    | { readonly kind: "block"; readonly blockNode: SyntaxNode };
}

export interface ConstructorSymbol {
  readonly id: string;
  readonly className: string;
  readonly params: readonly ParameterSymbol[];
  readonly isSynthetic: boolean;
  readonly isSyntheticRecordCtor?: boolean;
  readonly isCompactRecordCtor?: boolean;
  readonly isPrivate?: boolean;
  readonly uri: FileUri;
  readonly nodeId: number;
  readonly span: TextSpan;
  readonly bodyNode: SyntaxNode | null;
  /** Classes named behind `throws`. */
  readonly throws?: readonly string[];
}

export interface TypeParamSymbol {
  readonly name: string;
  readonly boundName: string;
}

export type SyntheticMethodKind =
  | { readonly kind: "record_accessor"; readonly componentName: string }
  | { readonly kind: "record_equals" }
  | { readonly kind: "record_hashCode" }
  | { readonly kind: "record_toString" }
  | { readonly kind: "enum_name" }
  | { readonly kind: "enum_ordinal" }
  | { readonly kind: "enum_toString" }
  | { readonly kind: "enum_values" }
  | { readonly kind: "enum_valueOf" };

export interface EnumConstantSymbol {
  readonly name: string;
  readonly ordinal: number;
  readonly span: TextSpan;
  readonly nodeId: number;
  readonly argListNode: SyntaxNode | null;
}

const BUILTIN_CLASSES = [
  "Object",
  "String",
  "System",
  "IO",
  "Math",
  "Integer",
  "Long",
  "Double",
  "Character",
  "OideInternal",
  "OideTurtle",
  "OideDb",
  "OideGrid",
  "OidePixel",
  "OidePlot",
  "OideInput",
] as const;
export type BuiltinClassName = (typeof BUILTIN_CLASSES)[number];
const BUILTIN_CLASS_NAMES: ReadonlySet<string> = new Set(BUILTIN_CLASSES);

/** Types that need no declaration, neither in the program nor in the library. */
const BUILTIN_TYPES: readonly string[] = [
  // There are no `Character` objects, only `Character.isDigit(c)` and the like.
  ...BUILTIN_CLASSES.filter((name) => name !== "Character"),
  // `System.in` next to an own class `InputStream`
  "java.io.InputStream",
];

/** From the narrowest to the widest. */
const VISIBILITIES = ["private", "package", "protected", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export interface MethodSymbol {
  readonly id: string;
  readonly className: string;
  readonly name: string;
  readonly returnType: JavaType;
  readonly params: readonly ParameterSymbol[];
  readonly isStatic: boolean;
  /** Other classes cannot call or override it. */
  readonly isPrivate?: boolean;
  readonly isFinal?: boolean;
  /** Written in front of the method; methods the compiler adds have none. */
  readonly visibility?: Visibility;
  /** Declared without a body on purpose; subclasses provide it. */
  readonly isAbstract?: boolean;
  readonly annotations: readonly string[];
  readonly syntheticKind?: SyntheticMethodKind;
  readonly uri: FileUri;
  readonly nodeId: number;
  readonly span: TextSpan;
  readonly bodyNode: SyntaxNode | null;
  /** Classes named behind `throws`. */
  readonly throws?: readonly string[];
}

export interface ClassSymbol {
  readonly name: string;
  readonly isInterface: boolean;
  readonly isFinal: boolean;
  /** Declared `abstract`. */
  readonly isAbstract?: boolean;
  /** `sealed` or `non-sealed` in front of the declaration. */
  readonly openness?: "sealed" | "non-sealed" | null;
  /** The names behind `permits`; `null` without that word. */
  readonly permits?: readonly string[] | null;
  readonly annotations?: readonly string[];
  readonly isRecord?: boolean;
  readonly isEnum?: boolean;
  readonly recordComponents?: readonly ParameterSymbol[];
  readonly enumConstants?: readonly EnumConstantSymbol[];
  readonly superClassName: string | null;
  readonly interfaceNames: readonly string[];
  readonly superTypeArgs: ReadonlyMap<string, readonly JavaType[]>;
  readonly typeParams: readonly TypeParamSymbol[];
  readonly isCompactImplicit: boolean;
  readonly uri: FileUri;
  readonly nodeId: number;
  readonly span: TextSpan;
  readonly fields: Map<string, FieldSymbol>;
  /** Run in the order in which they are written (JLS §12.4.2, §12.5). */
  readonly initializers: InitializerSymbol[];
  readonly constructors: ConstructorSymbol[];
  readonly methods: MethodSymbol[];
  /** True if this class participates in an inheritance cycle. */
  hasCyclicInheritance: boolean;
}

export interface LocalVarSymbol {
  readonly name: string;
  readonly type: JavaType;
  readonly isFinal: boolean;
  /** Value of a constant variable like `final int N = 5;` (JLS §4.12.4). */
  readonly constant?: ConstantValue;
  readonly declNodeId: number;
  readonly span: TextSpan;
}

export type BuiltinCallKind =
  | "System.out.println"
  | "System.out.print"
  | "IO.println"
  | "IO.print"
  | "String.length"
  | "String.charAt"
  | "String.substring1"
  | "String.substring2"
  | "String.equals"
  | "String.indexOf1"
  | "String.indexOf2"
  | "String.toUpperCase"
  | "String.toLowerCase"
  | "String.trim"
  | "String.contains"
  | "String.startsWith"
  | "String.endsWith"
  | "String.isEmpty"
  | "String.compareTo"
  | "String.replace"
  | "String.concat"
  | "String.valueOf"
  | "String.indexOfChar"
  | "String.lastIndexOf"
  | "String.lastIndexOfChar"
  | "String.replaceChar"
  | "String.equalsIgnoreCase"
  | "String.compareToIgnoreCase"
  | "String.repeat"
  | "String.isBlank"
  | "String.toCharArray"
  | "String.split"
  | "String.join"
  | "String.format"
  | "System.out.printf"
  | "Character.isDigit"
  | "Character.isLetter"
  | "Character.isLetterOrDigit"
  | "Character.isUpperCase"
  | "Character.isLowerCase"
  | "Character.isWhitespace"
  | "Character.toUpperCase"
  | "Character.toLowerCase"
  | "Character.getNumericValue"
  | "Character.toString"
  | "Math.abs"
  | "Math.min"
  | "Math.max"
  | "Math.sqrt"
  | "Math.pow"
  | "Math.floor"
  | "Math.ceil"
  | "Math.round"
  | "Math.sin"
  | "Math.cos"
  | "Math.random"
  | "Integer.parseInt"
  | "Integer.toString"
  | "Integer.valueOf"
  | "Integer.intValue"
  | "Double.parseDouble"
  | "Double.isNaN"
  | "Double.isInfinite"
  | "Object.equals"
  | "Object.toString"
  | "Object.hashCode"
  | "OideInternal.failAssertion"
  | "OideInternal.throwIndexOutOfBounds"
  | "OideInternal.throwStringIndexOutOfBounds"
  | "OideInternal.throwIllegalArgument"
  | "OideInternal.captureTrace"
  | "OideInternal.className"
  | "OideInternal.printTrace"
  | "OideDb.execute"
  | "OideDb.getErrorMessage"
  | "OideDb.getRowCount"
  | "OideDb.getColumnCount"
  | "OideDb.getColumnName"
  | "OideDb.getColumnType"
  | "OideDb.getCell"
  | "OideDb.close"
  | "OideTurtle.forward"
  | "OideTurtle.backward"
  | "OideTurtle.left"
  | "OideTurtle.right"
  | "OideTurtle.turnTo"
  | "OideTurtle.moveTo"
  | "OideTurtle.jumpTo"
  | "OideTurtle.home"
  | "OideTurtle.penUp"
  | "OideTurtle.penDown"
  | "OideTurtle.setColor"
  | "OideTurtle.setWidth"
  | "OideTurtle.beginFill"
  | "OideTurtle.endFill"
  | "OideTurtle.dot"
  | "OideTurtle.circle"
  | "OideTurtle.write"
  | "OideTurtle.getX"
  | "OideTurtle.getY"
  | "OideTurtle.getHeading"
  | "OideTurtle.isPenDown"
  | "OideGrid.move"
  | "OideGrid.turnLeft"
  | "OideGrid.turnRight"
  | "OideGrid.pickUp"
  | "OideGrid.putDown"
  | "OideGrid.setMarker"
  | "OideGrid.clearMarker"
  | "OideGrid.isFrontClear"
  | "OideGrid.isLeftClear"
  | "OideGrid.isRightClear"
  | "OideGrid.isOnItem"
  | "OideGrid.isOnGoal"
  | "OideGrid.getX"
  | "OideGrid.getY"
  | "OideGrid.getHeading"
  | "OideGrid.setTile"
  | "OideGrid.setLabel"
  | "OidePixel.create"
  | "OidePixel.getWidth"
  | "OidePixel.getHeight"
  | "OidePixel.getRed"
  | "OidePixel.getGreen"
  | "OidePixel.getBlue"
  | "OidePixel.setPixel"
  | "OidePixel.fill"
  | "OidePixel.fillRect"
  | "OidePixel.drawLine"
  | "OidePixel.flush"
  | "OidePlot.create"
  | "OidePlot.addLine"
  | "OidePlot.addScatter"
  | "OidePlot.addBar"
  | "OidePlot.show"
  | "OideInput.readChunk"
  | "OideInput.isValidInt"
  | "OideInput.isValidDouble"
  | "OideInput.throwNoSuchElement"
  | "OideInput.throwInputMismatch"
  | "OideInput.throwIllegalState"
  | "OideInput.throwNullPointer";

export type ResolvedSymbol =
  | { readonly kind: "local"; readonly symbol: LocalVarSymbol }
  | { readonly kind: "field"; readonly symbol: FieldSymbol }
  | { readonly kind: "static_const"; readonly name: string; readonly type: JavaType; readonly value: number | bigint }
  | { readonly kind: "array_length" }
  | { readonly kind: "method"; readonly symbol: MethodSymbol; readonly isSuperCall: boolean }
  | { readonly kind: "builtin_call"; readonly builtin: BuiltinCallKind; readonly argTypes: readonly JavaType[]; readonly returnType: JavaType }
  | { readonly kind: "constructor"; readonly symbol: ConstructorSymbol }
  | {
      /** `assertThrows(IOException.class, ...)`; `isExact`: no subclasses. */
      readonly kind: "assert_throws";
      readonly expected: string;
      readonly isExact: boolean;
      readonly run: MethodSymbol;
      readonly fail: MethodSymbol;
    }
  | { readonly kind: "ctor_chain"; readonly kindName: "this" | "super"; readonly symbol: ConstructorSymbol | null }
  | { readonly kind: "class_ref"; readonly className: string }
  | { readonly kind: "system_out" }
  | { readonly kind: "system_in" }
  | {
      readonly kind: "builtin_class";
      readonly className: BuiltinClassName;
    };

export interface SemanticModel {
  readonly files: readonly ParsedFileUnit[];
  readonly classes: ReadonlyMap<string, ClassSymbol>;
  readonly exprTypes: ReadonlyMap<string, JavaType>;
  readonly resolvedSymbols: ReadonlyMap<string, ResolvedSymbol>;
  readonly diagnostics: readonly Diagnostic[];
  readonly hasErrors: boolean;
  readonly compilationMode: CompilationUnitMode;
  /** The program contains the exception classes of Java; without them it can neither throw nor catch. */
  readonly hasExceptions: boolean;
  /** Class name of a library exception in this program. */
  throwableClassName(name: string): string;
  /** Helper to build the lookup key for any `(uri, nodeId)`. */
  nodeKey(uri: FileUri, nodeId: number): string;
  /** True if `subClassName` is equal to or inherits from `superClassName`. */
  isSubtype(subClassName: string, superClassName: string): boolean;
  /** Value of a constant expression like `"a" + 1`, otherwise `null` (JLS §15.29). */
  constantOf(uri: FileUri, node: SyntaxNode): ConstantValue | null;
  /** Value of a constant variable like `static final int MAX = 10`, otherwise `null` (JLS §4.12.4). */
  constantOfField(field: FieldSymbol): ConstantValue | null;
  /** Pattern variables that are in scope in this branch, body or operand because of the condition in front of it (JLS §6.3). */
  patternVarsIn(uri: FileUri, node: SyntaxNode): readonly LocalVarSymbol[];
  /** Pattern variables in the condition of this statement that are also in scope behind it (JLS §6.3.2). */
  patternVarsBehind(uri: FileUri, stmt: SyntaxNode): readonly LocalVarSymbol[];
  /** Code of the class `fromClassName` may use the `private` members of `className`. */
  canAccessPrivate(fromClassName: string, className: string): boolean;
}

export function makeNodeKey(uri: FileUri, nodeId: number): string {
  return `${uri}#${nodeId}`;
}

// ---------------------------------------------------------------------------
// CST Inspection Helpers
// ---------------------------------------------------------------------------

function hasModifier(node: SyntaxNode, keyword: TokenKind): boolean {
  for (const child of node.children()) {
    if (child.kind === SyntaxKind.ModifierList) {
      for (const tok of child.tokens()) {
        if (tok.kind === keyword) return true;
      }
    }
  }
  return false;
}

function extractAnnotations(node: SyntaxNode): string[] {
  const result: string[] = [];
  for (const child of node.children()) {
    if (child.kind !== SyntaxKind.ModifierList) continue;
    for (const mod of child.children()) {
      if (mod.kind !== SyntaxKind.Annotation) continue;
      const qname = findDirectChild(mod, SyntaxKind.QualifiedName);
      if (qname !== null) {
        const idents = qname.tokens().filter((t) => t.kind === TokenKind.Identifier);
        const last = idents[idents.length - 1];
        if (last) result.push(last.text);
      }
    }
  }
  return result;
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

function countTrailingArrayBrackets(node: SyntaxNode): number {
  let count = 0;
  const toks = node.tokens();
  for (let i = 0; i + 1 < toks.length; i++) {
    if (toks[i]!.kind === TokenKind.LBracket && toks[i + 1]!.kind === TokenKind.RBracket) {
      count++;
      i++;
    }
  }
  return count;
}

function isTypeNodeKind(kind: SyntaxKind): boolean {
  return (
    kind === SyntaxKind.PrimitiveType ||
    kind === SyntaxKind.TypeReference ||
    kind === SyntaxKind.ArrayType
  );
}

/** `','` becomes `","`; in a search pattern, special characters are escaped. */
function charLiteralAsText(literal: string, isPattern: boolean): string {
  const char = literal.slice(1, -1);
  if (char === '"') return '"\\""';
  if (char === "\\'") return `"'"`;
  if (isPattern && char === "\\\\") return `"${char}${char}"`;
  return isPattern && /^[.$|()[{^?*+]$/.test(char) ? `"\\\\${char}"` : `"${char}"`;
}

function methodSignatureKey(name: string, params: readonly ParameterSymbol[]): string {
  return `${name}(${params.map((p) => typeToString(p.type)).join(",")})`;
}

// ---------------------------------------------------------------------------
// Lexical Scope Chain
// ---------------------------------------------------------------------------

class LexicalScope {
  readonly parent: LexicalScope | null;
  readonly vars = new Map<string, LocalVarSymbol>();
  /** Those of `vars` that come from the condition of an earlier statement. */
  readonly patternNames = new Set<string>();

  constructor(parent: LexicalScope | null) {
    this.parent = parent;
  }

  lookup(name: string): LocalVarSymbol | null {
    let cur: LexicalScope | null = this;
    while (cur !== null) {
      const found = cur.vars.get(name);
      if (found !== undefined) return found;
      cur = cur.parent;
    }
    return null;
  }

  hasInChain(name: string): boolean {
    return this.lookup(name) !== null;
  }
}

// ---------------------------------------------------------------------------
// Built-in Types & Methods Table
// ---------------------------------------------------------------------------

interface BuiltinMethodSpec {
  readonly builtin: BuiltinCallKind;
  readonly params: readonly JavaType[];
  readonly returnType: JavaType;
}

/** Specs of `name` in a method table; ignores names inherited from `Object.prototype`. */
function findBuiltinSpecs(
  table: Readonly<Record<string, readonly BuiltinMethodSpec[]>>,
  name: string,
): readonly BuiltinMethodSpec[] | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

const TYPE_CHAR_ARRAY = makeArrayType(TYPE_CHAR);
const TYPE_INT_ARRAY = makeArrayType(TYPE_INT);
const TYPE_STRING_ARRAY = makeArrayType(TYPE_STRING);

const STRING_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  length: [{ builtin: "String.length", params: [], returnType: TYPE_INT }],
  charAt: [{ builtin: "String.charAt", params: [TYPE_INT], returnType: TYPE_CHAR }],
  substring: [
    { builtin: "String.substring1", params: [TYPE_INT], returnType: TYPE_STRING },
    { builtin: "String.substring2", params: [TYPE_INT, TYPE_INT], returnType: TYPE_STRING },
  ],
  equals: [{ builtin: "String.equals", params: [TYPE_OBJECT], returnType: TYPE_BOOLEAN }],
  indexOf: [
    { builtin: "String.indexOf1", params: [TYPE_STRING], returnType: TYPE_INT },
    { builtin: "String.indexOf2", params: [TYPE_STRING, TYPE_INT], returnType: TYPE_INT },
    { builtin: "String.indexOfChar", params: [TYPE_INT], returnType: TYPE_INT },
    { builtin: "String.indexOfChar", params: [TYPE_INT, TYPE_INT], returnType: TYPE_INT },
  ],
  lastIndexOf: [
    { builtin: "String.lastIndexOf", params: [TYPE_STRING], returnType: TYPE_INT },
    { builtin: "String.lastIndexOf", params: [TYPE_STRING, TYPE_INT], returnType: TYPE_INT },
    { builtin: "String.lastIndexOfChar", params: [TYPE_INT], returnType: TYPE_INT },
    { builtin: "String.lastIndexOfChar", params: [TYPE_INT, TYPE_INT], returnType: TYPE_INT },
  ],
  equalsIgnoreCase: [{ builtin: "String.equalsIgnoreCase", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  compareToIgnoreCase: [{ builtin: "String.compareToIgnoreCase", params: [TYPE_STRING], returnType: TYPE_INT }],
  repeat: [{ builtin: "String.repeat", params: [TYPE_INT], returnType: TYPE_STRING }],
  isBlank: [{ builtin: "String.isBlank", params: [], returnType: TYPE_BOOLEAN }],
  toCharArray: [{ builtin: "String.toCharArray", params: [], returnType: TYPE_CHAR_ARRAY }],
  split: [
    { builtin: "String.split", params: [TYPE_STRING], returnType: TYPE_STRING_ARRAY },
    { builtin: "String.split", params: [TYPE_STRING, TYPE_INT], returnType: TYPE_STRING_ARRAY },
  ],
  toUpperCase: [{ builtin: "String.toUpperCase", params: [], returnType: TYPE_STRING }],
  toLowerCase: [{ builtin: "String.toLowerCase", params: [], returnType: TYPE_STRING }],
  trim: [{ builtin: "String.trim", params: [], returnType: TYPE_STRING }],
  contains: [{ builtin: "String.contains", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  startsWith: [{ builtin: "String.startsWith", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  endsWith: [{ builtin: "String.endsWith", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  isEmpty: [{ builtin: "String.isEmpty", params: [], returnType: TYPE_BOOLEAN }],
  compareTo: [{ builtin: "String.compareTo", params: [TYPE_STRING], returnType: TYPE_INT }],
  replace: [
    { builtin: "String.replace", params: [TYPE_STRING, TYPE_STRING], returnType: TYPE_STRING },
    { builtin: "String.replaceChar", params: [TYPE_CHAR, TYPE_CHAR], returnType: TYPE_STRING },
  ],
  concat: [{ builtin: "String.concat", params: [TYPE_STRING], returnType: TYPE_STRING }],
  toString: [{ builtin: "Object.toString" as const, params: [], returnType: TYPE_STRING }],
};

const MATH_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  abs: [
    { builtin: "Math.abs", params: [TYPE_INT], returnType: TYPE_INT },
    { builtin: "Math.abs", params: [TYPE_LONG], returnType: TYPE_LONG },
    { builtin: "Math.abs", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE },
  ],
  min: [
    { builtin: "Math.min", params: [TYPE_INT, TYPE_INT], returnType: TYPE_INT },
    { builtin: "Math.min", params: [TYPE_LONG, TYPE_LONG], returnType: TYPE_LONG },
    { builtin: "Math.min", params: [TYPE_DOUBLE, TYPE_DOUBLE], returnType: TYPE_DOUBLE },
  ],
  max: [
    { builtin: "Math.max", params: [TYPE_INT, TYPE_INT], returnType: TYPE_INT },
    { builtin: "Math.max", params: [TYPE_LONG, TYPE_LONG], returnType: TYPE_LONG },
    { builtin: "Math.max", params: [TYPE_DOUBLE, TYPE_DOUBLE], returnType: TYPE_DOUBLE },
  ],
  sqrt: [{ builtin: "Math.sqrt", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  pow: [{ builtin: "Math.pow", params: [TYPE_DOUBLE, TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  floor: [{ builtin: "Math.floor", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  ceil: [{ builtin: "Math.ceil", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  round: [{ builtin: "Math.round", params: [TYPE_DOUBLE], returnType: TYPE_LONG }],
  sin: [{ builtin: "Math.sin", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  cos: [{ builtin: "Math.cos", params: [TYPE_DOUBLE], returnType: TYPE_DOUBLE }],
  random: [{ builtin: "Math.random", params: [], returnType: TYPE_DOUBLE }],
};

/** Methods of an `Integer` object, e.g. `x.intValue()`. */
const INTEGER_OBJECT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  intValue: [{ builtin: "Integer.intValue", params: [], returnType: TYPE_INT }],
};

/** Methods every object has unless its class declares them itself. */
const OBJECT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  equals: [{ builtin: "Object.equals", params: [TYPE_OBJECT], returnType: TYPE_BOOLEAN }],
  toString: [{ builtin: "Object.toString" as const, params: [], returnType: TYPE_STRING }],
  hashCode: [{ builtin: "Object.hashCode", params: [], returnType: TYPE_INT }],
};

const INTEGER_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  parseInt: [{ builtin: "Integer.parseInt", params: [TYPE_STRING], returnType: TYPE_INT }],
  toString: [{ builtin: "Integer.toString" as const, params: [TYPE_INT], returnType: TYPE_STRING }],
  valueOf: [{ builtin: "Integer.valueOf" as const, params: [TYPE_INT], returnType: TYPE_INTEGER }],
};

const DOUBLE_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  parseDouble: [{ builtin: "Double.parseDouble", params: [TYPE_STRING], returnType: TYPE_DOUBLE }],
  isNaN: [{ builtin: "Double.isNaN", params: [TYPE_DOUBLE], returnType: TYPE_BOOLEAN }],
  isInfinite: [{ builtin: "Double.isInfinite", params: [TYPE_DOUBLE], returnType: TYPE_BOOLEAN }],
};

/** Java offers every method twice: for a `char` and for a code point (`int`). */
function charMethod(builtin: BuiltinCallKind, returnType?: JavaType): readonly BuiltinMethodSpec[] {
  return [TYPE_CHAR, TYPE_INT].map(
    (param): BuiltinMethodSpec => ({ builtin, params: [param], returnType: returnType ?? param }),
  );
}

const CHARACTER_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  isDigit: charMethod("Character.isDigit", TYPE_BOOLEAN),
  isLetter: charMethod("Character.isLetter", TYPE_BOOLEAN),
  isLetterOrDigit: charMethod("Character.isLetterOrDigit", TYPE_BOOLEAN),
  isUpperCase: charMethod("Character.isUpperCase", TYPE_BOOLEAN),
  isLowerCase: charMethod("Character.isLowerCase", TYPE_BOOLEAN),
  isWhitespace: charMethod("Character.isWhitespace", TYPE_BOOLEAN),
  toUpperCase: charMethod("Character.toUpperCase"),
  toLowerCase: charMethod("Character.toLowerCase"),
  getNumericValue: charMethod("Character.getNumericValue", TYPE_INT),
  toString: charMethod("Character.toString", TYPE_STRING),
};

/** Methods called on the class itself, e.g. `Math.abs(x)`. */
const STATIC_METHOD_TABLES: Readonly<
  Record<string, Readonly<Record<string, readonly BuiltinMethodSpec[]>>>
> = {
  Math: MATH_METHODS,
  Integer: INTEGER_METHODS,
  Double: DOUBLE_METHODS,
  Character: CHARACTER_METHODS,
};

type ValueMethod =
  | "System.out.println"
  | "System.out.print"
  | "IO.println"
  | "IO.print"
  | "String.valueOf";

/** Methods that take one value of any type; `println` also works without one. */
const VALUE_METHODS: Readonly<
  Record<ValueMethod, { readonly isOptional: boolean; readonly returnType: JavaType }>
> = {
  "System.out.println": { isOptional: true, returnType: TYPE_VOID },
  "System.out.print": { isOptional: false, returnType: TYPE_VOID },
  "IO.println": { isOptional: true, returnType: TYPE_VOID },
  "IO.print": { isOptional: false, returnType: TYPE_VOID },
  "String.valueOf": { isOptional: false, returnType: TYPE_STRING },
};

function isValueMethod(name: string): name is ValueMethod {
  return Object.hasOwn(VALUE_METHODS, name);
}

/** Methods that take a `String` and then any number of values. */
const VARARGS_METHODS: ReadonlySet<string> = new Set([
  "String.join",
  "String.format",
  "System.out.printf",
  "System.out.format",
]);

/** `String` or `StringBuilder`; only for the parameter lists below, so no own class has this name. */
const CHAR_SEQUENCE = "java.lang.CharSequence";
const TYPE_CHAR_SEQUENCE = makeClassType(CHAR_SEQUENCE);

/**
 * Parameter lists Java accepts for methods the workshop implements only in other variants.
 * `"X object"` stands for a call on an object where the class itself has a method of that name.
 * `int[]` stands for `byte[]`, too.
 */
const JAVA_ONLY_OVERLOADS: ReadonlyMap<string, readonly (readonly JavaType[])[]> = new Map<string, JavaType[][]>([
  ["new Object", [[]]],
  [
    "new String",
    [
      [TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_INT_ARRAY],
      [TYPE_INT_ARRAY, TYPE_INT],
      [TYPE_INT_ARRAY, TYPE_STRING],
      [TYPE_INT_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_INT_ARRAY, TYPE_INT, TYPE_INT, TYPE_INT],
      [TYPE_INT_ARRAY, TYPE_INT, TYPE_INT, TYPE_STRING],
    ],
  ],
  ["String.contains", [[TYPE_CHAR_SEQUENCE]]],
  ["String.indexOf", [[TYPE_INT, TYPE_INT, TYPE_INT], [TYPE_STRING, TYPE_INT, TYPE_INT]]],
  ["String.replace", [[TYPE_CHAR_SEQUENCE, TYPE_CHAR_SEQUENCE]]],
  ["String.startsWith", [[TYPE_STRING, TYPE_INT]]],
  ["String.valueOf", [[TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT]]],
  ["Character.hashCode", [[TYPE_CHAR]]],
  ["Integer.hashCode", [[TYPE_INT]]],
  ["Integer.parseInt", [[TYPE_STRING, TYPE_INT], [TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT, TYPE_INT]]],
  ["Integer.toString", [[TYPE_INT, TYPE_INT]]],
  ["Integer.valueOf", [[TYPE_STRING], [TYPE_STRING, TYPE_INT]]],
  ["Long.hashCode", [[TYPE_LONG]]],
  ["Long.toString", [[TYPE_LONG], [TYPE_LONG, TYPE_INT]]],
  ["Double.hashCode", [[TYPE_DOUBLE]]],
  ["Double.toString", [[TYPE_DOUBLE]]],
  ["Double object.isInfinite", [[]]],
  ["Double object.isNaN", [[]]],
  ["new StringBuilder", [[TYPE_INT], [TYPE_CHAR_SEQUENCE]]],
  [
    "StringBuilder.append",
    [
      [TYPE_CHAR_ARRAY],
      [TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT],
    ],
  ],
  [
    "StringBuilder.insert",
    [
      [TYPE_INT, TYPE_OBJECT],
      [TYPE_INT, TYPE_CHAR_ARRAY, TYPE_INT, TYPE_INT],
      [TYPE_INT, TYPE_CHAR_SEQUENCE, TYPE_INT, TYPE_INT],
    ],
  ],
  ["new ArrayList", [[makeClassType("ArrayList")]]],
  ["new HashMap", [[TYPE_INT], [TYPE_INT, TYPE_DOUBLE], [makeClassType("HashMap")]]],
  ["HashMap.remove", [[TYPE_OBJECT, TYPE_OBJECT]]],
  ["new Scanner", [[makeClassType("InputStream"), TYPE_STRING]]],
  ["Scanner.hasNext", [[TYPE_STRING]]],
  ["Scanner.hasNextInt", [[TYPE_INT]]],
  ["Scanner.next", [[TYPE_STRING]]],
  ["Scanner.nextInt", [[TYPE_INT]]],
]);

/** The implemented Java methods per receiver, for tests that compare them with other tables. */
export interface ImplementedJavaMethod {
  /** `"String"` for the class itself, `"String object"` for a value of that type. */
  readonly receiver: string;
  readonly name: string;
  /** One entry per overload; `null` when the method takes values of any type. */
  readonly overloads: readonly (readonly string[])[] | null;
  readonly minArgs: number;
  readonly maxArgs: number;
}

export function listImplementedJavaMethods(): readonly ImplementedJavaMethod[] {
  const fromTable = (
    receiver: string,
    table: Readonly<Record<string, readonly BuiltinMethodSpec[]>>,
  ): ImplementedJavaMethod[] =>
    Object.entries(table).map(([name, specs]) => ({
      receiver,
      name,
      overloads: specs.map((spec) => spec.params.map(typeToString)),
      minArgs: Math.min(...specs.map((spec) => spec.params.length)),
      maxArgs: Math.max(...specs.map((spec) => spec.params.length)),
    }));
  const anyValues = (fullName: string, minArgs: number, maxArgs: number): ImplementedJavaMethod => {
    const dot = fullName.lastIndexOf(".");
    return {
      receiver: fullName.slice(0, dot),
      name: fullName.slice(dot + 1),
      overloads: null,
      minArgs,
      maxArgs,
    };
  };
  return [
    ...fromTable("String object", STRING_METHODS),
    ...fromTable("Integer object", INTEGER_OBJECT_METHODS),
    ...fromTable("Object object", OBJECT_METHODS),
    ...Object.entries(STATIC_METHOD_TABLES).flatMap(([name, table]) => fromTable(name, table)),
    ...Object.entries(VALUE_METHODS).map(([name, { isOptional }]) =>
      anyValues(name, isOptional ? 0 : 1, 1),
    ),
    ...Array.from(VARARGS_METHODS, (name) => anyValues(name, 1, Infinity)),
  ];
}

const OIDE_TURTLE_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  forward: [{ builtin: "OideTurtle.forward", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  backward: [{ builtin: "OideTurtle.backward", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  left: [{ builtin: "OideTurtle.left", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  right: [{ builtin: "OideTurtle.right", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  turnTo: [{ builtin: "OideTurtle.turnTo", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  moveTo: [{ builtin: "OideTurtle.moveTo", params: [TYPE_DOUBLE, TYPE_DOUBLE], returnType: TYPE_VOID }],
  jumpTo: [{ builtin: "OideTurtle.jumpTo", params: [TYPE_DOUBLE, TYPE_DOUBLE], returnType: TYPE_VOID }],
  home: [{ builtin: "OideTurtle.home", params: [], returnType: TYPE_VOID }],
  penUp: [{ builtin: "OideTurtle.penUp", params: [], returnType: TYPE_VOID }],
  penDown: [{ builtin: "OideTurtle.penDown", params: [], returnType: TYPE_VOID }],
  setColor: [{ builtin: "OideTurtle.setColor", params: [TYPE_STRING], returnType: TYPE_VOID }],
  setWidth: [{ builtin: "OideTurtle.setWidth", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  beginFill: [{ builtin: "OideTurtle.beginFill", params: [], returnType: TYPE_VOID }],
  endFill: [{ builtin: "OideTurtle.endFill", params: [], returnType: TYPE_VOID }],
  dot: [{ builtin: "OideTurtle.dot", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  circle: [{ builtin: "OideTurtle.circle", params: [TYPE_DOUBLE], returnType: TYPE_VOID }],
  write: [{ builtin: "OideTurtle.write", params: [TYPE_STRING], returnType: TYPE_VOID }],
  getX: [{ builtin: "OideTurtle.getX", params: [], returnType: TYPE_DOUBLE }],
  getY: [{ builtin: "OideTurtle.getY", params: [], returnType: TYPE_DOUBLE }],
  getHeading: [{ builtin: "OideTurtle.getHeading", params: [], returnType: TYPE_DOUBLE }],
  isPenDown: [{ builtin: "OideTurtle.isPenDown", params: [], returnType: TYPE_BOOLEAN }],
};

const OIDE_DB_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  execute: [{ builtin: "OideDb.execute", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  getErrorMessage: [{ builtin: "OideDb.getErrorMessage", params: [], returnType: TYPE_STRING }],
  getRowCount: [{ builtin: "OideDb.getRowCount", params: [], returnType: TYPE_INT }],
  getColumnCount: [{ builtin: "OideDb.getColumnCount", params: [], returnType: TYPE_INT }],
  getColumnName: [{ builtin: "OideDb.getColumnName", params: [TYPE_INT], returnType: TYPE_STRING }],
  getColumnType: [{ builtin: "OideDb.getColumnType", params: [TYPE_INT], returnType: TYPE_STRING }],
  getCell: [{ builtin: "OideDb.getCell", params: [TYPE_INT, TYPE_INT], returnType: TYPE_STRING }],
  close: [{ builtin: "OideDb.close", params: [], returnType: TYPE_VOID }],
};

const TYPE_DOUBLE_ARRAY = makeArrayType(TYPE_DOUBLE);

const OIDE_GRID_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  move: [{ builtin: "OideGrid.move", params: [], returnType: TYPE_VOID }],
  turnLeft: [{ builtin: "OideGrid.turnLeft", params: [], returnType: TYPE_VOID }],
  turnRight: [{ builtin: "OideGrid.turnRight", params: [], returnType: TYPE_VOID }],
  pickUp: [{ builtin: "OideGrid.pickUp", params: [], returnType: TYPE_VOID }],
  putDown: [{ builtin: "OideGrid.putDown", params: [], returnType: TYPE_VOID }],
  setMarker: [{ builtin: "OideGrid.setMarker", params: [], returnType: TYPE_VOID }],
  clearMarker: [{ builtin: "OideGrid.clearMarker", params: [], returnType: TYPE_VOID }],
  isFrontClear: [{ builtin: "OideGrid.isFrontClear", params: [], returnType: TYPE_BOOLEAN }],
  isLeftClear: [{ builtin: "OideGrid.isLeftClear", params: [], returnType: TYPE_BOOLEAN }],
  isRightClear: [{ builtin: "OideGrid.isRightClear", params: [], returnType: TYPE_BOOLEAN }],
  isOnItem: [{ builtin: "OideGrid.isOnItem", params: [], returnType: TYPE_BOOLEAN }],
  isOnGoal: [{ builtin: "OideGrid.isOnGoal", params: [], returnType: TYPE_BOOLEAN }],
  getX: [{ builtin: "OideGrid.getX", params: [], returnType: TYPE_INT }],
  getY: [{ builtin: "OideGrid.getY", params: [], returnType: TYPE_INT }],
  getHeading: [{ builtin: "OideGrid.getHeading", params: [], returnType: TYPE_INT }],
  setTile: [{ builtin: "OideGrid.setTile", params: [TYPE_INT, TYPE_INT, TYPE_STRING], returnType: TYPE_VOID }],
  setLabel: [{ builtin: "OideGrid.setLabel", params: [TYPE_INT, TYPE_INT, TYPE_STRING], returnType: TYPE_VOID }],
};

const OIDE_PIXEL_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  create: [{ builtin: "OidePixel.create", params: [TYPE_INT, TYPE_INT], returnType: TYPE_INT }],
  getWidth: [{ builtin: "OidePixel.getWidth", params: [TYPE_INT], returnType: TYPE_INT }],
  getHeight: [{ builtin: "OidePixel.getHeight", params: [TYPE_INT], returnType: TYPE_INT }],
  getRed: [{ builtin: "OidePixel.getRed", params: [TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_INT }],
  getGreen: [{ builtin: "OidePixel.getGreen", params: [TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_INT }],
  getBlue: [{ builtin: "OidePixel.getBlue", params: [TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_INT }],
  setPixel: [{ builtin: "OidePixel.setPixel", params: [TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_VOID }],
  fill: [{ builtin: "OidePixel.fill", params: [TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_VOID }],
  fillRect: [{ builtin: "OidePixel.fillRect", params: [TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_VOID }],
  drawLine: [{ builtin: "OidePixel.drawLine", params: [TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT, TYPE_INT], returnType: TYPE_VOID }],
  flush: [{ builtin: "OidePixel.flush", params: [TYPE_INT], returnType: TYPE_VOID }],
};

const OIDE_PLOT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  create: [{ builtin: "OidePlot.create", params: [TYPE_STRING, TYPE_STRING, TYPE_STRING], returnType: TYPE_INT }],
  addLine: [{ builtin: "OidePlot.addLine", params: [TYPE_INT, TYPE_DOUBLE_ARRAY, TYPE_DOUBLE_ARRAY, TYPE_STRING, TYPE_STRING], returnType: TYPE_VOID }],
  addScatter: [{ builtin: "OidePlot.addScatter", params: [TYPE_INT, TYPE_DOUBLE_ARRAY, TYPE_DOUBLE_ARRAY, TYPE_STRING, TYPE_STRING], returnType: TYPE_VOID }],
  addBar: [{ builtin: "OidePlot.addBar", params: [TYPE_INT, TYPE_DOUBLE_ARRAY, TYPE_DOUBLE_ARRAY, TYPE_STRING, TYPE_STRING], returnType: TYPE_VOID }],
  show: [{ builtin: "OidePlot.show", params: [TYPE_INT], returnType: TYPE_VOID }],
};

const OIDE_INTERNAL_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  failAssertion: [{ builtin: "OideInternal.failAssertion", params: [TYPE_STRING], returnType: TYPE_VOID }],
  throwIndexOutOfBounds: [{ builtin: "OideInternal.throwIndexOutOfBounds", params: [TYPE_STRING], returnType: TYPE_VOID }],
  throwStringIndexOutOfBounds: [
    { builtin: "OideInternal.throwStringIndexOutOfBounds", params: [TYPE_STRING], returnType: TYPE_VOID },
  ],
  throwIllegalArgument: [{ builtin: "OideInternal.throwIllegalArgument", params: [TYPE_STRING], returnType: TYPE_VOID }],
  captureTrace: [{ builtin: "OideInternal.captureTrace", params: [TYPE_OBJECT], returnType: TYPE_INT }],
  className: [{ builtin: "OideInternal.className", params: [TYPE_OBJECT], returnType: TYPE_STRING }],
  printTrace: [{ builtin: "OideInternal.printTrace", params: [TYPE_STRING, TYPE_OBJECT, TYPE_OBJECT], returnType: TYPE_VOID }],
};

const OIDE_INPUT_METHODS: Readonly<Record<string, readonly BuiltinMethodSpec[]>> = {
  readChunk: [{ builtin: "OideInput.readChunk", params: [], returnType: TYPE_STRING }],
  isValidInt: [{ builtin: "OideInput.isValidInt", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  isValidDouble: [{ builtin: "OideInput.isValidDouble", params: [TYPE_STRING], returnType: TYPE_BOOLEAN }],
  throwNoSuchElement: [{ builtin: "OideInput.throwNoSuchElement", params: [TYPE_STRING], returnType: TYPE_VOID }],
  throwInputMismatch: [{ builtin: "OideInput.throwInputMismatch", params: [TYPE_STRING], returnType: TYPE_VOID }],
  throwIllegalState: [{ builtin: "OideInput.throwIllegalState", params: [TYPE_STRING], returnType: TYPE_VOID }],
  throwNullPointer: [{ builtin: "OideInput.throwNullPointer", params: [TYPE_STRING], returnType: TYPE_VOID }],
};

/** Class around the methods of a file without a class. */
const COMPACT_CLASS_NAME = "$CompactMain";

// ---------------------------------------------------------------------------
// Analyzer Implementation
// ---------------------------------------------------------------------------

type JumpTarget =
  | { readonly kind: "loop" | "switch" | "switchExpression" }
  | { readonly kind: "label"; readonly name: string; readonly isLoop: boolean };

interface SwitchResult {
  readonly node: SyntaxNode;
  readonly type: JavaType;
}

function visibilityOf(node: SyntaxNode): Visibility {
  if (hasModifier(node, TokenKind.PrivateKeyword)) return "private";
  if (hasModifier(node, TokenKind.ProtectedKeyword)) return "protected";
  return hasModifier(node, TokenKind.PublicKeyword) ? "public" : "package";
}

/** `sealed` and `non-sealed` are not words of their own for the parser. */
function opennessOf(node: SyntaxNode): "sealed" | "non-sealed" | null {
  const words = findDirectChild(node, SyntaxKind.ModifierList)?.tokens().map((t) => t.text) ?? [];
  if (!words.includes("sealed")) return null;
  return words.includes("non") ? "non-sealed" : "sealed";
}

type Overridden = Pick<MethodSymbol, "className" | "returnType" | "isStatic" | "isFinal" | "visibility">;

function inObject(returnType: JavaType, rest: Pick<Overridden, "isFinal" | "visibility"> = {}): Overridden {
  return { className: "Object", returnType, isStatic: false, visibility: "public", ...rest };
}

/** The methods every object has from `Object`. The workshop only runs some of them, see `OBJECT_METHODS`. */
const DECLARED_IN_OBJECT: ReadonlyMap<string, Overridden> = new Map([
  ["equals(Object)", inObject(TYPE_BOOLEAN)],
  ["hashCode()", inObject(TYPE_INT)],
  ["toString()", inObject(TYPE_STRING)],
  ["clone()", inObject(TYPE_OBJECT, { visibility: "protected" })],
  ["finalize()", inObject(TYPE_VOID, { visibility: "protected" })],
  ["getClass()", inObject(TYPE_OBJECT, { isFinal: true })],
  ["notify()", inObject(TYPE_VOID, { isFinal: true })],
  ["notifyAll()", inObject(TYPE_VOID, { isFinal: true })],
  ["wait()", inObject(TYPE_VOID, { isFinal: true })],
  ["wait(long)", inObject(TYPE_VOID, { isFinal: true })],
  ["wait(long,int)", inObject(TYPE_VOID, { isFinal: true })],
]);

/** Those a class may replace and an interface may declare again without adding anything (JLS §9.2). */
const PUBLIC_OBJECT_METHODS: ReadonlySet<string> = new Set(
  [...DECLARED_IN_OBJECT].flatMap(([signature, m]) => (m.visibility === "public" && m.isFinal !== true ? [signature] : [])),
);

/** Why `method`, which returns `own`, cannot take the place of `inherited` in objects of `cls`. */
function findOverridingProblem(
  cls: ClassSymbol,
  method: MethodSymbol,
  own: JavaType,
  inherited: Overridden,
  isSubtype: SubtypePredicate,
): OverridingProblem | null {
  if (inherited.isFinal === true) return { kind: "final" };
  if (method.isStatic !== inherited.isStatic) return { kind: "static", isStatic: method.isStatic };
  if (cls.isInterface && inherited.className === "Object" && hasBody(method)) return { kind: "default" };
  const { visibility = "public" } = inherited;
  if (VISIBILITIES.indexOf(method.visibility ?? "public") < VISIBILITIES.indexOf(visibility)) {
    return { kind: "visibility", needed: visibility };
  }
  const wanted = inherited.returnType;
  if (canReplaceReturnType(own, wanted, isSubtype)) return null;
  return { kind: "returnType", own: typeToString(own), wanted: typeToString(wanted) };
}

function canReplaceReturnType(own: JavaType, wanted: JavaType, isSubtype: SubtypePredicate): boolean {
  if (isErrorType(own) || isErrorType(wanted)) return true;
  return isReferenceType(own) && isReferenceType(wanted)
    ? isAssignableStrict(wanted, own, isSubtype)
    : typesEqual(own, wanted);
}

function displaySignature(method: MethodSymbol): string {
  return `${method.name}(${method.params.map((p) => typeToString(p.type)).join(", ")})`;
}

/** For code no other message explains. It must not run, because its result would be wrong. */
function diagUnsupportedPlace(uri: FileUri, node: SyntaxNode, lineIndex: LineIndex): Diagnostic {
  return diagUnsupportedSyntax(uri, node.span, lineIndex, "diese Stelle", "Schreibe sie anders oder lass sie weg.", node.id);
}

/** `body` belongs to a method like `<T> void f(T x)`, which is rejected as a whole. */
function declaresTypeParameters(body: SyntaxNode): boolean {
  return body.parent !== null && findDirectChild(body.parent, SyntaxKind.TypeParameterList) !== null;
}

/** Whether Java accepts the expression followed by a semicolon (JLS §14.8). */
function isStatementExpression(node: SyntaxNode): boolean {
  switch (node.kind) {
    case SyntaxKind.AssignmentExpr:
    case SyntaxKind.PostfixExpr:
    case SyntaxKind.CallExpr:
    case SyntaxKind.NewExpr:
      return true;
    case SyntaxKind.UnaryExpr:
      return node.tokens()[0]?.kind === TokenKind.PlusPlus || node.tokens()[0]?.kind === TokenKind.MinusMinus;
    default:
      return false;
  }
}

/** The value of a `switch` goes to the parameter of a method, where Java converts no `int` to `char` (JLS §5.3). */
function isArgument(node: SyntaxNode): boolean {
  let parent = node.parent;
  if (parent?.kind === SyntaxKind.SwitchRule || parent?.kind === SyntaxKind.YieldStmt) {
    while (parent !== null && parent.kind !== SyntaxKind.SwitchExpr) parent = parent.parent;
  } else if (parent?.kind !== SyntaxKind.ParenthesizedExpr) {
    return parent?.kind === SyntaxKind.ArgumentList;
  }
  return parent !== null && isArgument(parent);
}

/** The text of `a` or `a.b.c`; `null` for everything else, e.g. `f().c` or `this.c`. */
function dottedName(node: SyntaxNode): string | null {
  const name = findDirectToken(node, TokenKind.Identifier)?.text;
  if (name === undefined || node.kind === SyntaxKind.IdentifierExpr) return name ?? null;
  const children = node.children();
  if (node.kind !== SyntaxKind.MemberAccessExpr || children.length !== 1 || qualifiedSelfKeyword(node) !== null) return null;
  const qualifier = dottedName(children[0]!);
  return qualifier !== null ? `${qualifier}.${name}` : null;
}

/** As written in the program: `T` instead of the class that stands for it at run time. */
function describeType(type: JavaType): string {
  if (type.kind === "array") return `${describeType(type.element)}[]`;
  return type.kind === "class" && type.typeParam !== undefined ? type.typeParam : typeToString(type);
}

/** Objects do not know at run time what a type parameter stands for (JLS §15.20.2). */
function isCheckable(target: JavaType, source: JavaType): boolean {
  if (target.kind === "array") return isCheckable(target.element, source.kind === "array" ? source.element : TYPE_OBJECT);
  if (target.kind !== "class" || target.typeParam === undefined) return true;
  return source.kind === "class" && source.typeParam === target.typeParam;
}

function isLoopKind(kind: SyntaxKind): boolean {
  return (
    kind === SyntaxKind.WhileStmt ||
    kind === SyntaxKind.DoWhileStmt ||
    kind === SyntaxKind.ForStmt ||
    kind === SyntaxKind.EnhancedForStmt
  );
}

/** `Name.this` or `Name.super`: the keyword behind the dot. */
function qualifiedSelfKeyword(node: SyntaxNode): SyntaxToken | null {
  if (node.kind !== SyntaxKind.MemberAccessExpr) return null;
  return findDirectToken(node, TokenKind.ThisKeyword) ?? findDirectToken(node, TokenKind.SuperKeyword);
}

let lastThrowables: { readonly source: string; readonly mode: CompilationUnitMode; readonly parseResult: ParseResult } | null = null;

/** The exception classes are the same for nearly all programs; while typing, every change needs them again. */
function parseThrowables(source: string, mode: CompilationUnitMode): ParseResult {
  if (lastThrowables?.source !== source || lastThrowables.mode !== mode) {
    lastThrowables = { source, mode, parseResult: parseJava(source, { uri: THROWABLES_URI, compilationMode: mode }) };
  }
  return lastThrowables.parseResult;
}

class SemanticAnalyzer {
  private readonly files: ParsedFileUnit[] = [];
  private readonly lineIndices = new Map<FileUri, LineIndex>();
  private readonly classes = new Map<string, ClassSymbol>();
  /** Names of the classes in all files, known before any type name is resolved. */
  private readonly ownClassNames = new Set<string>();
  private readonly libraryClassNames = new Set<string>();
  /** All types a program can name, with the number of their type parameters; known as early as the names. */
  private readonly typeParamCounts = new Map<string, number>(BUILTIN_TYPES.map((name) => [name, 0]));
  private readonly exprTypes = new Map<string, JavaType>();
  private readonly resolvedSymbols = new Map<string, ResolvedSymbol>();
  private readonly patternVarsIn = new Map<string, readonly LocalVarSymbol[]>();
  private readonly patternVarsBehind = new Map<string, readonly LocalVarSymbol[]>();
  private readonly exprFlow = new Map<string, { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] }>();
  private readonly diagnostics: Diagnostic[] = [];
  private readonly compilationMode: CompilationUnitMode;
  private readonly hasExceptions: boolean;
  private readonly staticImportsByUri = new Map<FileUri, { className: string; memberName: string | null }[]>();
  private readonly activeTypeParams = new Map<string, string>();
  /** Types behind `throws`, to be checked once all classes are known. */
  private readonly throwsNodes: {
    readonly uri: FileUri;
    readonly lineIndex: LineIndex;
    readonly node: SyntaxNode;
    readonly type: JavaType;
  }[] = [];

  // Current method/constructor context during Phase 2
  private currentUri: FileUri = "";
  private currentLineIndex!: LineIndex;
  private currentClass: ClassSymbol | null = null;
  private currentReturnType: JavaType = TYPE_VOID;
  private currentIsStatic = false;
  /** Inside of the parentheses of `this(...)` or `super(...)`. */
  private inConstructorCall = false;
  /** In a constructor that starts with `this(...)`: all `final` fields have their value. */
  private isBehindThisCall = false;
  /** Which `final` fields the code may set: those of the class or those of the new object. */
  private assignableFinals: "static" | "instance" | null = null;
  /** The code gives fields their start values, in the order in which it is written. */
  private inInitializer = false;
  /** Kind of the body being checked if `return` is not allowed in it. */
  private bodyWithoutReturn: "initializer" | "recordConstructor" | null = null;
  /** What `break`, `continue` and `yield` can refer to, innermost last. */
  private jumpTargets: JumpTarget[] = [];
  /** Values the enclosing `switch` expressions give, innermost last. */
  private readonly switchResults: SwitchResult[][] = [];
  /** Values a `switch` or `c ? a : b` chooses from, if each goes to the place of the whole on its own. */
  private readonly branchesOf = new Map<string, readonly SwitchResult[]>();
  private readonly constants = new ConstantExpressions({
    symbolOf: (uri, { id }) => this.resolvedSymbols.get(makeNodeKey(uri, id)),
    typeOf: (uri, { id }) => this.exprTypes.get(makeNodeKey(uri, id)),
    checkStartValue: (field, value) => this.checkStartValueEarly(field, value),
  });
  /** Types inside `<...>` behind the class name `owner`. They are checked when all classes are known. */
  private readonly usedTypeArguments = new Map<
    string,
    {
      readonly uri: FileUri;
      readonly lineIndex: LineIndex;
      readonly node: SyntaxNode;
      readonly type: JavaType;
      readonly owner: string;
      readonly index: number;
    }
  >();
  /** Nested classes whose objects belong to an object of the class around them. */
  private readonly innerClassNames = new Set<string>();
  /** Class directly around a nested class. */
  private readonly enclosingClassNames = new Map<string, string>();
  /** Class a nested class is written in, or the class itself. */
  private readonly outermostClassNames = new Map<string, string>();
  private readonly methodResolver = new MethodResolver(this.classes, (sub, sup) => this.isSubtype(sub, sup));
  /**
   * About the first place that cannot run although maybe no other message says so. The learner
   * only sees it if there is no other error.
   */
  private fallbackDiagnostic: Diagnostic | null = null;

  constructor(inputs: readonly SourceFileInput[], options: AnalyzeOptions) {
    this.compilationMode =
      options.compilationMode ?? options.config?.compilationMode ?? "standard";

    for (const input of inputs) this.addFile(input);
    this.hasExceptions = inputs.some(({ uri, source }) => !uri.startsWith("stdlib:") && usesExceptions(source));
    if (this.hasExceptions) {
      const source = getThrowablesSource(this.ownClassNames);
      this.addFile({ uri: THROWABLES_URI, source }, parseThrowables(source, this.compilationMode));
    }
  }

  private addFile(
    { uri, source }: SourceFileInput,
    parseResult = parseJava(source, { uri, compilationMode: this.compilationMode }),
  ): void {
    this.files.push({ uri, parseResult });
    this.lineIndices.set(uri, parseResult.lineIndex);
    this.diagnostics.push(...parseResult.diagnostics);
    const names = uri.startsWith("stdlib:") ? this.libraryClassNames : this.ownClassNames;
    this.collectClassNames(parseResult.root, names);
  }

  analyze(): SemanticModel {
    // Phase 1: Declaration Index & Inheritance Validation
    const hasLibrary = this.files.some((f) => f.uri.startsWith("stdlib:") && f.uri !== THROWABLES_URI);
    const reservedNames = hasLibrary ? RESERVED_CLASS_NAMES : [];
    for (const unit of this.files) {
      if (!unit.uri.startsWith("stdlib:")) this.reportUnsupportedSyntax(unit, reservedNames);
    }
    const reportedBefore = this.diagnostics.length;
    for (const unit of this.files) this.indexCompilationUnit(unit);
    this.validateInheritanceHierarchy();
    for (const { uri, lineIndex, node, type } of this.throwsNodes) {
      if (this.isThrowable(type)) continue;
      const problem = { kind: "notThrowable", type: typeToString(type), place: "throws" } as const;
      this.diagnostics.push(diagExceptionProblem(uri, node.span, lineIndex, problem, node.id));
    }
    this.synthesizeDefaultConstructors();

    // Phase 2: Body Typechecking & CFG
    for (const cls of this.classes.values()) {
      this.checkClassContract(cls);
      this.checkClassBodies(cls, () => this.checkClassBodiesInner(cls));
    }
    // These rules only hold if all calls and types are known.
    if (this.hasExceptions && !this.diagnostics.some((d) => d.severity === "error")) this.checkExceptionRules();

    this.checkTypeArgumentBounds();

    // All further messages would only follow from the mixed-up class.
    if (reservedNames.some((name) => this.ownClassNames.has(name))) this.diagnostics.length = reportedBefore;

    let hasErrors = this.diagnostics.some((d) => d.severity === "error");
    if (!hasErrors && this.fallbackDiagnostic !== null) {
      this.diagnostics.push(this.fallbackDiagnostic);
      hasErrors = true;
    }
    this.constants.finishChecking();
    const isSubtypeFn = (sub: string, sup: string): boolean => this.isSubtype(sub, sup);

    return {
      files: this.files,
      classes: this.classes,
      exprTypes: this.exprTypes,
      resolvedSymbols: this.resolvedSymbols,
      diagnostics: this.diagnostics,
      hasErrors,
      compilationMode: this.compilationMode,
      hasExceptions: this.hasExceptions,
      throwableClassName: (name) => this.throwableName(name),
      nodeKey: makeNodeKey,
      isSubtype: isSubtypeFn,
      constantOf: (uri, node) => this.constants.valueOf(uri, node),
      constantOfField: (field) => this.constants.valueOfField(field),
      patternVarsIn: (uri, node) => this.patternVarsIn.get(makeNodeKey(uri, node.id)) ?? [],
      patternVarsBehind: (uri, stmt) => this.patternVarsBehind.get(makeNodeKey(uri, stmt.id)) ?? [],
      canAccessPrivate: (from, className) => this.canAccessPrivate(className, from),
    };
  }

  private isThrowable(type: JavaType): boolean {
    return type.kind === "class" && this.isSubtype(type.name, this.throwableName("Throwable"));
  }

  private throwableName(name: string): string {
    return throwableClassName(name, this.ownClassNames);
  }

  private reportException(place: { readonly id: number; readonly span: TextSpan }, problem: ExceptionProblem): void {
    this.diagnostics.push(diagExceptionProblem(this.currentUri, place.span, this.currentLineIndex, problem, place.id));
  }

  /** Checked exceptions are caught or declared, and every `catch` can run. */
  private checkExceptionRules(): void {
    const rules = new CheckedExceptionRules({
      classes: this.classes,
      libraryName: (name) => this.throwableName(name),
      isSubtype: (sub, sup) => this.isSubtype(sub, sup),
      symbolOf: (uri, { id }) => this.resolvedSymbols.get(makeNodeKey(uri, id)),
      typeOf: (uri, { id }) => this.exprTypes.get(makeNodeKey(uri, id)),
      neverCompletes: (stmt) => this.alwaysReturns(stmt),
      overridesOf: (cls) => this.overridesOf(cls),
      declarationsOf: (className, method) => this.methodResolver.declarationsOf(className, method),
      report: (_uri, place, problem) => this.reportException(place, problem),
    });
    for (const cls of this.classes.values()) {
      if (cls.uri.startsWith("stdlib:") || cls.hasCyclicInheritance) continue;
      this.currentUri = cls.uri;
      this.currentLineIndex = this.lineIndices.get(cls.uri)!;
      rules.checkClass(cls);
    }
  }

  /**
   * Which methods of superclasses and interfaces the methods of `cls` override or implement,
   * among them a method it inherits from its superclass and needs for one of its interfaces.
   * Static methods hide those of superclasses by the same rules; those of interfaces are not inherited.
   */
  private overridesOf(cls: ClassSymbol): readonly MethodOverride[] {
    return [...this.classes.values()]
      .filter((c) => c !== cls && this.isSubtype(cls.name, c.name))
      .flatMap((c) => (c.isInterface ? c.methods.filter((m) => !m.isStatic) : c.methods))
      .filter((m) => m.isPrivate !== true)
      .flatMap((overridden) => {
        const method = overridden.isStatic
          ? this.methodResolver.findInClasses(cls.name, this.methodResolver.signatureSeenFrom(cls.name, overridden))
          : this.methodResolver.resolve(cls.name, overridden);
        if (method === null || method.isStatic !== overridden.isStatic || method.isPrivate === true) return [];
        const isOwn = method.className === cls.name;
        const isInherited =
          method.bodyNode !== null &&
          this.classes.get(method.className)?.isInterface === false &&
          !this.isSubtype(method.className, overridden.className);
        return isOwn || isInherited ? [{ method, overridden }] : [];
      });
  }

  // -------------------------------------------------------------------------
  // Phase 1: Workspace Declaration Index
  // -------------------------------------------------------------------------

  private collectClassNames(root: SyntaxNode, names: Set<string>): void {
    const outermost = this.isCompactSource(root) ? [COMPACT_CLASS_NAME] : [];
    for (const { name, enclosing, typeParamCount, isInner } of findDeclaredTypes(root, outermost)) {
      // The learner's own class takes the place of one in the library.
      if (names === this.ownClassNames || !this.ownClassNames.has(name)) this.typeParamCounts.set(name, typeParamCount);
      if (isInner) this.innerClassNames.add(name);
      names.add(name);
      this.outermostClassNames.set(name, enclosing[0] ?? name);
      if (enclosing.length > 0) this.enclosingClassNames.set(name, enclosing.at(-1)!);
    }
  }

  /** Has methods or fields outside of all classes; then everything in the file is part of one class (JLS §8.1.8). */
  private isCompactSource(root: SyntaxNode): boolean {
    return (
      this.compilationMode === "compact_source" &&
      root.children().some((c) => c.kind === SyntaxKind.MethodDecl || c.kind === SyntaxKind.FieldDecl)
    );
  }

  /** `private` members can be used in everything written inside the same outermost class (JLS §6.6.1). */
  private canAccessPrivate(className: string, from = this.currentClass?.name): boolean {
    const outermost = (name: string): string => this.outermostClassNames.get(name) ?? name;
    return from !== undefined && outermost(from) === outermost(className);
  }

  private reportUnsupportedSyntax({ uri, parseResult }: ParsedFileUnit, reservedNames: readonly string[]): void {
    for (const { node, feature, advice } of findUnsupportedSyntax(parseResult.root, reservedNames)) {
      this.diagnostics.push(diagUnsupportedSyntax(uri, node.span, parseResult.lineIndex, feature, advice, node.id));
    }
    // Unfinished code has gaps the parser already reports.
    if (parseResult.diagnostics.some((d) => d.severity === "error")) return;
    for (const problem of findSyntaxProblems(parseResult.root)) {
      this.diagnostics.push(diagNotAllowed(uri, parseResult.lineIndex, problem));
    }
  }

  private indexCompilationUnit(unit: ParsedFileUnit): void {
    const uri = unit.uri;
    const lineIndex = unit.parseResult.lineIndex;
    const root = unit.parseResult.root;

    let compactClass: ClassSymbol | null = null;

    const ensureCompactClass = (anchorNode: SyntaxNode): ClassSymbol => {
      if (compactClass !== null) return compactClass;
      const clsName = COMPACT_CLASS_NAME;
      const existing = this.classes.get(clsName);
      if (existing !== undefined) {
        compactClass = existing;
        return existing;
      }
      compactClass = {
        name: clsName,
        isInterface: false,
        isFinal: false,
        superClassName: null,
        interfaceNames: [],
        superTypeArgs: new Map(),
        typeParams: [],
        isCompactImplicit: true,
        uri,
        nodeId: anchorNode.id,
        span: anchorNode.span,
        fields: new Map(),
        initializers: [],
        constructors: [],
        methods: [],
        hasCyclicInheritance: false,
      };
      this.classes.set(clsName, compactClass);
      return compactClass;
    };

    for (const child of root.children()) {
      if (child.kind === SyntaxKind.ImportDecl) {
        this.indexImportDecl(child, uri);
      } else if (child.kind === SyntaxKind.ClassDecl) {
        this.indexClassDecl(child, uri, lineIndex, false);
      } else if (child.kind === SyntaxKind.InterfaceDecl) {
        this.indexClassDecl(child, uri, lineIndex, true);
      } else if (child.kind === SyntaxKind.RecordDecl) {
        this.indexRecordDecl(child, uri, lineIndex);
      } else if (child.kind === SyntaxKind.EnumDecl) {
        this.indexEnumDecl(child, uri, lineIndex);
      } else if (
        this.compilationMode === "compact_source" &&
        (child.kind === SyntaxKind.MethodDecl || child.kind === SyntaxKind.FieldDecl)
      ) {
        const cls = ensureCompactClass(child);
        if (child.kind === SyntaxKind.MethodDecl) {
          this.indexMethodDecl(child, cls, uri, lineIndex);
        } else {
          this.indexFieldDecl(child, cls, uri, lineIndex);
        }
      } else if (child.kind === SyntaxKind.InitializerBlock) {
        this.diagnostics.push(diagMisplacedInitializerBlock(uri, child.span, lineIndex, "in der Datei", child.id));
      } else if (child.kind === SyntaxKind.MethodDecl || child.kind === SyntaxKind.FieldDecl) {
        this.diagnostics.push(diagUnsupportedPlace(uri, child, lineIndex));
      }
    }
  }

  private indexImportDecl(node: SyntaxNode, uri: FileUri): void {
    const isStatic = findDirectToken(node, TokenKind.StaticKeyword) !== null;
    if (!isStatic) return;
    const qname = findDirectChild(node, SyntaxKind.QualifiedName);
    if (!qname) return;
    const isWildcard = findDirectToken(qname, TokenKind.Star) !== null;
    const parts = qname.tokens().filter((t) => t.kind === TokenKind.Identifier).map((t) => t.text);
    if (parts.length === 0) return;
    let list = this.staticImportsByUri.get(uri);
    if (!list) {
      list = [];
      this.staticImportsByUri.set(uri, list);
    }
    if (isWildcard) {
      list.push({ className: parts[parts.length - 1]!, memberName: null });
    } else if (parts.length >= 2) {
      list.push({ className: parts[parts.length - 2]!, memberName: parts[parts.length - 1]! });
    }
  }

  private extractTypeParameters(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
  ): TypeParamSymbol[] {
    const tpList = findDirectChild(node, SyntaxKind.TypeParameterList);
    if (!tpList) return [];
    const result: TypeParamSymbol[] = [];
    // A bound may name the parameters themselves: `<T extends Comparable<T>>`.
    const names = tpList.children().flatMap((tp) => findDirectToken(tp, TokenKind.Identifier)?.text ?? []);
    const newNames = names.filter((name) => !this.activeTypeParams.has(name));
    for (const name of newNames) this.activeTypeParams.set(name, "Object");
    for (const tp of tpList.children()) {
      if (tp.kind !== SyntaxKind.TypeParameter) continue;
      const nameTok = findDirectToken(tp, TokenKind.Identifier);
      if (!nameTok) continue;
      let boundName = "Object";
      const boundRef = findDirectChild(tp, SyntaxKind.TypeReference);
      if (boundRef) {
        const extracted = this.extractTypeReferenceName(boundRef);
        if (extracted.length > 0) boundName = extracted;
        // Reports a class that does not exist here.
        this.resolveTypeNode(boundRef, uri, lineIndex);
      }
      result.push({ name: nameTok.text, boundName });
    }
    for (const name of newNames) this.activeTypeParams.delete(name);
    return result;
  }

  private indexClassDecl(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
    isInterface: boolean,
  ): void {
    const nameTok = findDirectToken(node, TokenKind.Identifier);
    if (nameTok === null) return;
    const className = nameTok.text;

    if (this.classes.has(className)) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, isInterface ? "Interface" : "Klasse", className, node.id),
      );
      return;
    }

    const typeParams = this.extractTypeParameters(node, uri, lineIndex);
    const savedTypeParams = new Map(this.activeTypeParams);
    for (const tp of typeParams) {
      this.activeTypeParams.set(tp.name, tp.boundName);
    }

    // Extract superclass name after `extends` and interfaces after `implements` (or `extends` for interfaces)
    let superClassName: string | null = null;
    const interfaceNames: string[] = [];
    const superTypeArgs = new Map<string, readonly JavaType[]>();
    const elems = node.allElements();
    let clause: "none" | "extends" | "implements" | "permits" = "none";
    let permits: string[] | null = null;
    for (let i = 0; i < elems.length; i++) {
      const el = elems[i]!;
      if (el instanceof SyntaxToken) {
        if (el.kind === TokenKind.ExtendsKeyword) {
          clause = "extends";
          continue;
        }
        if (el.kind === TokenKind.ImplementsKeyword) {
          clause = "implements";
          continue;
        }
        if (el.kind === TokenKind.LBrace) {
          break;
        }
        if (el.kind === TokenKind.Identifier && el.text === "permits") {
          clause = "permits";
          permits = [];
        }
      } else if (el instanceof SyntaxNode && el.kind === SyntaxKind.TypeReference) {
        const refName = this.extractTypeReferenceName(el);
        if (clause === "permits") {
          // `Shape.Circle` is the class `Circle` written inside of `Shape`.
          permits?.push(el.tokens().at(-1)?.text ?? "");
        } else if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex);
          if (typeArgs !== undefined) superTypeArgs.set(refName, typeArgs);
          if (clause === "extends") {
            if (isInterface) {
              interfaceNames.push(refName);
            } else if (superClassName === null) {
              superClassName = refName;
            }
          } else if (clause === "implements") {
            interfaceNames.push(refName);
          }
        }
      }
    }

    const cls: ClassSymbol = {
      name: className,
      isInterface,
      isFinal: !isInterface && hasModifier(node, TokenKind.FinalKeyword),
      isAbstract: hasModifier(node, TokenKind.AbstractKeyword),
      openness: opennessOf(node),
      permits,
      annotations: extractAnnotations(node),
      superClassName,
      interfaceNames,
      superTypeArgs,
      typeParams,
      isCompactImplicit: false,
      uri,
      nodeId: node.id,
      span: nameTok.span,
      fields: new Map(),
      initializers: [],
      constructors: [],
      methods: [],
      hasCyclicInheritance: false,
    };
    this.classes.set(className, cls);

    this.hideTypeParametersBehindMembers(className);
    const body = findDirectChild(node, SyntaxKind.ClassBody);
    if (body !== null) {
      for (const member of body.children()) {
        if (member.kind === SyntaxKind.FieldDecl) {
          this.indexFieldDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.MethodDecl) {
          this.indexMethodDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ConstructorDecl) {
          this.indexConstructorDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ClassDecl) {
          this.indexClassDecl(member, uri, lineIndex, false);
        } else if (member.kind === SyntaxKind.InterfaceDecl) {
          this.indexClassDecl(member, uri, lineIndex, true);
        } else if (member.kind === SyntaxKind.RecordDecl) {
          this.indexRecordDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.EnumDecl) {
          this.indexEnumDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.InitializerBlock) {
          this.indexInitializerBlock(member, cls, uri, lineIndex);
        }
      }
    }

    this.reportDeclarationProblems(cls, node, lineIndex);

    this.activeTypeParams.clear();
    for (const [k, v] of savedTypeParams) {
      this.activeTypeParams.set(k, v);
    }
  }

  private reportDeclarationProblems(cls: ClassSymbol, node: SyntaxNode, lineIndex: LineIndex): void {
    for (const problem of findDeclarationProblems(cls, node)) {
      this.diagnostics.push(diagNotAllowed(cls.uri, lineIndex, problem));
    }
  }

  private indexRecordDecl(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    const nameTok = findDeclaredTypeName(node);
    if (nameTok === null) return;
    const recordName = nameTok.text;

    if (this.classes.has(recordName)) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, "Record", recordName, node.id),
      );
      return;
    }

    const typeParams = this.extractTypeParameters(node, uri, lineIndex);
    const savedTypeParams = new Map(this.activeTypeParams);
    for (const tp of typeParams) {
      this.activeTypeParams.set(tp.name, tp.boundName);
    }

    // Extract optional `implements` interfaces
    const interfaceNames: string[] = [];
    const superTypeArgs = new Map<string, readonly JavaType[]>();
    let inImplements = false;
    for (const el of node.allElements()) {
      if (el instanceof SyntaxToken) {
        if (el.kind === TokenKind.ImplementsKeyword) {
          inImplements = true;
          continue;
        }
        if (el.kind === TokenKind.LBrace) break;
      } else if (inImplements && el.kind === SyntaxKind.TypeReference) {
        const refName = this.extractTypeReferenceName(el);
        if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex);
          if (typeArgs !== undefined) superTypeArgs.set(refName, typeArgs);
          interfaceNames.push(refName);
        }
      }
    }

    // Extract record components from RecordHeader
    const components: ParameterSymbol[] = [];
    const header = findDirectChild(node, SyntaxKind.RecordHeader);
    if (header !== null) {
      for (const comp of header.children()) {
        if (comp.kind !== SyntaxKind.RecordComponent) continue;
        const typeNode = comp.children().find((c) => isTypeNodeKind(c.kind));
        let compType = typeNode ? this.resolveTypeNode(typeNode, uri, lineIndex) : TYPE_ERROR;
        if (findDirectToken(comp, TokenKind.Ellipsis) !== null) {
          compType = makeArrayType(compType);
        }
        const compNameTok = findDirectToken(comp, TokenKind.Identifier);
        if (compNameTok === null) continue;
        components.push({
          name: compNameTok.text,
          type: compType,
          isFinal: false,
          span: compNameTok.span,
        });
      }
    }

    const cls: ClassSymbol = {
      name: recordName,
      isInterface: false,
      isFinal: true,
      isRecord: true,
      recordComponents: components,
      superClassName: null,
      interfaceNames,
      superTypeArgs,
      typeParams,
      isCompactImplicit: false,
      uri,
      nodeId: node.id,
      span: nameTok.span,
      fields: new Map(),
      initializers: [],
      constructors: [],
      methods: [],
      hasCyclicInheritance: false,
    };
    this.classes.set(recordName, cls);

    // Synthesize private final instance fields for each component
    for (const comp of components) {
      this.registerField(cls, comp.name, comp.type, { isStatic: false, isFinal: true, isPrivate: true }, uri, node.id, comp.span, null, lineIndex);
    }

    // Index explicit record body members
    this.hideTypeParametersBehindMembers(recordName);
    const body = findDirectChild(node, SyntaxKind.ClassBody);
    if (body !== null) {
      for (const member of body.children()) {
        if (member.kind === SyntaxKind.FieldDecl) {
          this.indexFieldDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.MethodDecl) {
          this.indexMethodDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ConstructorDecl) {
          this.indexConstructorDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ClassDecl) {
          this.indexClassDecl(member, uri, lineIndex, false);
        } else if (member.kind === SyntaxKind.InterfaceDecl) {
          this.indexClassDecl(member, uri, lineIndex, true);
        } else if (member.kind === SyntaxKind.RecordDecl) {
          this.indexRecordDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.EnumDecl) {
          this.indexEnumDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.InitializerBlock) {
          this.indexInitializerBlock(member, cls, uri, lineIndex);
        }
      }
    }

    this.reportDeclarationProblems(cls, node, lineIndex);

    // Synthesize canonical constructor if not explicitly declared
    const canonicalSig = methodSignatureKey(recordName, components);
    const hasCanonical = cls.constructors.some(
      (c) => methodSignatureKey(c.className, c.params) === canonicalSig,
    );
    if (!hasCanonical) {
      cls.constructors.push({
        id: `${recordName}.<init>(${components.map((p) => typeToString(p.type)).join(",")})`,
        className: recordName,
        params: components,
        isSynthetic: true,
        isSyntheticRecordCtor: true,
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }

    // Synthesize component accessor methods unless explicitly overridden
    for (const comp of components) {
      const accSig = methodSignatureKey(comp.name, []);
      if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === accSig)) {
        cls.methods.push({
          id: `${recordName}.${accSig}`,
          className: recordName,
          name: comp.name,
          returnType: comp.type,
          params: [],
          isStatic: false,
          annotations: [],
          syntheticKind: { kind: "record_accessor", componentName: comp.name },
          uri,
          nodeId: node.id,
          span: comp.span,
          bodyNode: null,
        });
      }
    }

    // Synthesize equals(Object), hashCode(), toString() unless explicitly overridden
    const equalsParams: ParameterSymbol[] = [
      { name: "other", type: TYPE_OBJECT, isFinal: false, span: nameTok.span },
    ];
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "equals(Object)")) {
      cls.methods.push({
        id: `${recordName}.equals(Object)`,
        className: recordName,
        name: "equals",
        returnType: TYPE_BOOLEAN,
        params: equalsParams,
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "record_equals" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "hashCode()")) {
      cls.methods.push({
        id: `${recordName}.hashCode()`,
        className: recordName,
        name: "hashCode",
        returnType: TYPE_INT,
        params: [],
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "record_hashCode" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "toString()")) {
      cls.methods.push({
        id: `${recordName}.toString()`,
        className: recordName,
        name: "toString",
        returnType: TYPE_STRING,
        params: [],
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "record_toString" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }

    this.activeTypeParams.clear();
    for (const [k, v] of savedTypeParams) {
      this.activeTypeParams.set(k, v);
    }
  }

  private indexEnumDecl(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    const nameTok = findDirectToken(node, TokenKind.Identifier);
    if (nameTok === null) return;
    const enumName = nameTok.text;

    if (this.classes.has(enumName)) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, "Enum", enumName, node.id),
      );
      return;
    }

    // Extract optional `implements` interfaces
    const interfaceNames: string[] = [];
    const superTypeArgs = new Map<string, readonly JavaType[]>();
    let inImplements = false;
    for (const el of node.allElements()) {
      if (el instanceof SyntaxToken) {
        if (el.kind === TokenKind.ImplementsKeyword) {
          inImplements = true;
          continue;
        }
        if (el.kind === TokenKind.LBrace) break;
      } else if (inImplements && el.kind === SyntaxKind.TypeReference) {
        const refName = this.extractTypeReferenceName(el);
        if (refName.length > 0 && !this.reportTypeParameter(el, uri, lineIndex)) {
          const typeArgs = this.resolveTypeArguments(el, uri, lineIndex);
          if (typeArgs !== undefined) superTypeArgs.set(refName, typeArgs);
          interfaceNames.push(refName);
        }
      }
    }

    const enumConstants: EnumConstantSymbol[] = [];
    const enumType = makeClassType(enumName);

    const cls: ClassSymbol = {
      name: enumName,
      isInterface: false,
      isFinal: true,
      isEnum: true,
      enumConstants,
      superClassName: null,
      interfaceNames,
      superTypeArgs,
      typeParams: [],
      isCompactImplicit: false,
      uri,
      nodeId: node.id,
      span: nameTok.span,
      fields: new Map(),
      initializers: [],
      constructors: [],
      methods: [],
      hasCyclicInheritance: false,
    };
    this.classes.set(enumName, cls);

    // Synthetic instance fields for name() and ordinal()
    this.registerField(cls, "$name", TYPE_STRING, { isStatic: false, isFinal: true }, uri, node.id, nameTok.span, null, lineIndex);
    this.registerField(cls, "$ordinal", TYPE_INT, { isStatic: false, isFinal: true }, uri, node.id, nameTok.span, null, lineIndex);

    const body = findDirectChild(node, SyntaxKind.EnumBody);
    if (body !== null) {
      let ordinal = 0;
      for (const member of body.children()) {
        if (member.kind === SyntaxKind.EnumConstant) {
          const constTok = findDirectToken(member, TokenKind.Identifier);
          if (constTok === null) continue;
          const argListNode = findDirectChild(member, SyntaxKind.ArgumentList);
          enumConstants.push({
            name: constTok.text,
            ordinal,
            span: constTok.span,
            nodeId: member.id,
            argListNode,
          });
          this.registerField(cls, constTok.text, enumType, { isStatic: true, isFinal: true }, uri, member.id, constTok.span, null, lineIndex);
          ordinal++;
        } else if (member.kind === SyntaxKind.FieldDecl) {
          this.indexFieldDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.MethodDecl) {
          this.indexMethodDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ConstructorDecl) {
          this.indexConstructorDecl(member, cls, uri, lineIndex);
        } else if (member.kind === SyntaxKind.ClassDecl) {
          this.indexClassDecl(member, uri, lineIndex, false);
        } else if (member.kind === SyntaxKind.InterfaceDecl) {
          this.indexClassDecl(member, uri, lineIndex, true);
        } else if (member.kind === SyntaxKind.RecordDecl) {
          this.indexRecordDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.EnumDecl) {
          this.indexEnumDecl(member, uri, lineIndex);
        } else if (member.kind === SyntaxKind.InitializerBlock) {
          this.indexInitializerBlock(member, cls, uri, lineIndex);
        }
      }
    }

    this.reportDeclarationProblems(cls, node, lineIndex);

    // Synthesize name(), ordinal(), toString() (unless overridden), values(), valueOf(String)
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "name()")) {
      cls.methods.push({
        id: `${enumName}.name()`,
        className: enumName,
        name: "name",
        returnType: TYPE_STRING,
        params: [],
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "enum_name" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "ordinal()")) {
      cls.methods.push({
        id: `${enumName}.ordinal()`,
        className: enumName,
        name: "ordinal",
        returnType: TYPE_INT,
        params: [],
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "enum_ordinal" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "toString()")) {
      cls.methods.push({
        id: `${enumName}.toString()`,
        className: enumName,
        name: "toString",
        returnType: TYPE_STRING,
        params: [],
        isStatic: false,
        annotations: [],
        syntheticKind: { kind: "enum_toString" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "values()")) {
      cls.methods.push({
        id: `${enumName}.values()`,
        className: enumName,
        name: "values",
        returnType: makeArrayType(enumType),
        params: [],
        isStatic: true,
        annotations: [],
        syntheticKind: { kind: "enum_values" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
    if (!cls.methods.some((m) => methodSignatureKey(m.name, m.params) === "valueOf(String)")) {
      cls.methods.push({
        id: `${enumName}.valueOf(String)`,
        className: enumName,
        name: "valueOf",
        returnType: enumType,
        params: [{ name: "name", type: TYPE_STRING, isFinal: false, span: nameTok.span }],
        isStatic: true,
        annotations: [],
        syntheticKind: { kind: "enum_valueOf" },
        uri,
        nodeId: node.id,
        span: nameTok.span,
        bodyNode: null,
      });
    }
  }

  private indexFieldDecl(
    node: SyntaxNode,
    cls: ClassSymbol,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    // A field of an interface is a constant, whether the words are there or not (JLS §9.3).
    const modifiers: FieldModifiers = {
      isStatic: cls.isInterface || hasModifier(node, TokenKind.StaticKeyword),
      isFinal: cls.isInterface || hasModifier(node, TokenKind.FinalKeyword),
      isPrivate: hasModifier(node, TokenKind.PrivateKeyword),
    };

    const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    const baseType = typeNode ? this.resolveTypeNode(typeNode, uri, lineIndex) : TYPE_ERROR;

    // First field name is a direct Identifier token of FieldDecl; optional tail is in first VariableDeclarator
    const directIdent = findDirectToken(node, TokenKind.Identifier);
    const declarators = node.children().filter((c) => c.kind === SyntaxKind.VariableDeclarator);

    if (directIdent !== null) {
      // First declarator: check if first VariableDeclarator has no leading Identifier (it's the tail of directIdent!)
      let firstTail: SyntaxNode | null = null;
      let restStart = 0;
      if (declarators.length > 0) {
        const firstDecl = declarators[0]!;
        const firstDeclToks = firstDecl.tokens();
        const startsWithIdent =
          firstDeclToks.length > 0 && firstDeclToks[0]!.kind === TokenKind.Identifier;
        if (!startsWithIdent) {
          firstTail = firstDecl;
          restStart = 1;
        }
      }

      let fieldType = baseType;
      let initNode: SyntaxNode | null = null;
      if (firstTail !== null) {
        const extraDims = countTrailingArrayBrackets(firstTail);
        for (let d = 0; d < extraDims; d++) fieldType = makeArrayType(fieldType);
        const tailChildren = firstTail.children();
        if (tailChildren.length > 0) initNode = tailChildren[0]!;
      }
      this.registerField(cls, directIdent.text, fieldType, modifiers, uri, node.id, directIdent.span, initNode, lineIndex);

      for (let i = restStart; i < declarators.length; i++) {
        this.indexAdditionalFieldDeclarator(declarators[i]!, baseType, modifiers, cls, uri, lineIndex);
      }
    }
  }

  private indexAdditionalFieldDeclarator(
    decl: SyntaxNode,
    baseType: JavaType,
    modifiers: FieldModifiers,
    cls: ClassSymbol,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    const nameTok = findDirectToken(decl, TokenKind.Identifier);
    if (nameTok === null) return;
    let fieldType = baseType;
    const extraDims = countTrailingArrayBrackets(decl);
    for (let d = 0; d < extraDims; d++) fieldType = makeArrayType(fieldType);
    const children = decl.children();
    const initNode = children.length > 0 ? children[0]! : null;
    this.registerField(cls, nameTok.text, fieldType, modifiers, uri, decl.id, nameTok.span, initNode, lineIndex);
  }

  private registerField(
    cls: ClassSymbol,
    name: string,
    type: JavaType,
    modifiers: FieldModifiers,
    uri: FileUri,
    nodeId: number,
    span: TextSpan,
    initializerNode: SyntaxNode | null,
    lineIndex: LineIndex,
  ): void {
    if (cls.isInterface && initializerNode === null) {
      this.diagnostics.push(diagConstantWithoutValue(uri, span, lineIndex, name, nodeId));
    }
    if (cls.fields.has(name)) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, span, lineIndex, "Feld", `${cls.name}.${name}`, nodeId),
      );
      return;
    }
    const field: FieldSymbol = {
      className: cls.name,
      name,
      type,
      ...modifiers,
      uri,
      nodeId,
      span,
      initializerNode,
    };
    cls.fields.set(name, field);
    if (initializerNode !== null) {
      cls.initializers.push({ isStatic: modifiers.isStatic, code: { kind: "field", field, valueNode: initializerNode } });
    }
  }

  private indexInitializerBlock(node: SyntaxNode, cls: ClassSymbol, uri: FileUri, lineIndex: LineIndex): void {
    const isStatic = hasModifier(node, TokenKind.StaticKeyword);
    const place = cls.isInterface ? "im Interface" : cls.isRecord && !isStatic ? "im Record" : null;
    if (place !== null) {
      this.diagnostics.push(diagMisplacedInitializerBlock(uri, node.span, lineIndex, place, node.id));
      return;
    }
    const blockNode = findDirectChild(node, SyntaxKind.Block);
    if (blockNode !== null) cls.initializers.push({ isStatic, code: { kind: "block", blockNode } });
  }

  private indexMethodDecl(
    node: SyntaxNode,
    cls: ClassSymbol,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    const isStatic = hasModifier(node, TokenKind.StaticKeyword);
    const nameTok = findDirectToken(node, TokenKind.Identifier);
    if (nameTok === null) return;
    // Methods with type parameters of their own are rejected; do not report `T` as unknown, too.
    const ownTypeParams = this.extractTypeParameters(node, uri, lineIndex).filter((tp) => !this.activeTypeParams.has(tp.name));
    for (const tp of ownTypeParams) this.activeTypeParams.set(tp.name, tp.boundName);

    let returnType: JavaType = TYPE_VOID;
    const voidTok = findDirectToken(node, TokenKind.VoidKeyword);
    if (voidTok === null) {
      const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
      returnType = typeNode ? this.resolveTypeNode(typeNode, uri, lineIndex) : TYPE_ERROR;
    }
    const extraDims = countTrailingArrayBrackets(node);
    for (let d = 0; d < extraDims; d++) returnType = makeArrayType(returnType);

    const paramListNode = findDirectChild(node, SyntaxKind.ParameterList);
    const params = paramListNode ? this.extractParameters(paramListNode, uri, lineIndex) : [];
    for (const tp of ownTypeParams) this.activeTypeParams.delete(tp.name);
    const bodyNode = findDirectChild(node, SyntaxKind.Block);

    const sig = methodSignatureKey(nameTok.text, params);
    const duplicate = cls.methods.find((m) => methodSignatureKey(m.name, m.params) === sig);
    if (duplicate !== undefined) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, "Methode", sig, node.id),
      );
      return;
    }

    const throwsTypes = this.extractThrows(node, uri, lineIndex);
    if (throwsTypes.length > 0 && params.length === 0 && cls.recordComponents?.some((c) => c.name === nameTok.text)) {
      const problem = { kind: "recordThrows", className: cls.name, method: nameTok.text } as const;
      this.diagnostics.push(diagExceptionProblem(uri, nameTok.span, lineIndex, problem, node.id));
    }
    const annotations = extractAnnotations(node);
    const isPrivate = hasModifier(node, TokenKind.PrivateKeyword);
    const isAbstract =
      bodyNode === null &&
      (hasModifier(node, TokenKind.AbstractKeyword) ||
        (cls.isInterface && !isStatic && !isPrivate && !hasModifier(node, TokenKind.DefaultKeyword)));

    cls.methods.push({
      id: `${cls.name}.${sig}`,
      className: cls.name,
      name: nameTok.text,
      returnType,
      params,
      isStatic,
      isPrivate,
      isFinal: hasModifier(node, TokenKind.FinalKeyword),
      visibility: cls.isInterface && !isPrivate ? "public" : visibilityOf(node),
      isAbstract,
      annotations,
      uri,
      nodeId: node.id,
      span: nameTok.span,
      bodyNode,
      ...(throwsTypes.length > 0 ? { throws: throwsTypes } : {}),
    });
  }

  /** The classes behind `throws`. */
  private extractThrows(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): string[] {
    const clause = findDirectChild(node, SyntaxKind.ThrowsClause);
    if (clause === null) return [];
    return clause.children().flatMap((typeNode) => {
      const type = this.resolveTypeNode(typeNode, uri, lineIndex);
      if (isErrorType(type)) return [];
      this.throwsNodes.push({ uri, lineIndex, node: typeNode, type });
      return type.kind === "class" ? [type.name] : [];
    });
  }

  private indexConstructorDecl(
    node: SyntaxNode,
    cls: ClassSymbol,
    uri: FileUri,
    lineIndex: LineIndex,
  ): void {
    const nameTok = findDirectToken(node, TokenKind.Identifier);
    if (nameTok === null) return;
    if (nameTok.text !== cls.name) {
      this.diagnostics.push(
        diagUnresolvedSymbol(uri, nameTok.span, lineIndex, "Konstruktor", nameTok.text, node.id),
      );
    }

    const paramListNode = findDirectChild(node, SyntaxKind.ParameterList);
    const isCompactRecordCtor = Boolean(cls.isRecord && paramListNode === null);
    const params = isCompactRecordCtor
      ? (cls.recordComponents ?? []).map((c) => ({ ...c, isFinal: false }))
      : paramListNode
        ? this.extractParameters(paramListNode, uri, lineIndex)
        : [];
    const bodyNode = findDirectChild(node, SyntaxKind.Block);
    const throwsTypes = this.extractThrows(node, uri, lineIndex);

    const components = cls.recordComponents?.map((c) => typeToString(c.type)).join();
    if (throwsTypes.length > 0 && params.map((p) => typeToString(p.type)).join() === components) {
      const problem = { kind: "recordThrows", className: cls.name, method: null } as const;
      this.diagnostics.push(diagExceptionProblem(uri, nameTok.span, lineIndex, problem, node.id));
    }

    const sig = methodSignatureKey(cls.name, params);
    const duplicate = cls.constructors.find((c) => methodSignatureKey(c.className, c.params) === sig);
    if (duplicate !== undefined) {
      this.diagnostics.push(
        diagDuplicateDeclaration(uri, nameTok.span, lineIndex, "Konstruktor", sig, node.id),
      );
      return;
    }

    cls.constructors.push({
      id: `${cls.name}.<init>(${params.map((p) => typeToString(p.type)).join(",")})`,
      className: cls.name,
      params,
      isSynthetic: false,
      ...(isCompactRecordCtor ? { isCompactRecordCtor: true } : {}),
      isPrivate: hasModifier(node, TokenKind.PrivateKeyword),
      uri,
      nodeId: node.id,
      span: nameTok.span,
      bodyNode,
      ...(throwsTypes.length > 0 ? { throws: throwsTypes } : {}),
    });
  }

  private extractParameters(
    paramListNode: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
  ): ParameterSymbol[] {
    const result: ParameterSymbol[] = [];
    for (const child of paramListNode.children()) {
      if (child.kind !== SyntaxKind.Parameter) continue;
      const isFinal = hasModifier(child, TokenKind.FinalKeyword);
      const typeNode = child.children().find((c) => isTypeNodeKind(c.kind));
      let type = typeNode ? this.resolveTypeNode(typeNode, uri, lineIndex) : TYPE_ERROR;
      if (findDirectToken(child, TokenKind.Ellipsis) !== null) type = makeArrayType(type);
      const extraDims = countTrailingArrayBrackets(child);
      for (let d = 0; d < extraDims; d++) type = makeArrayType(type);
      const nameTok = findDirectToken(child, TokenKind.Identifier);
      if (nameTok === null) continue;
      result.push({
        name: nameTok.text,
        type,
        isFinal,
        span: nameTok.span,
      });
    }
    return result;
  }

  private validateInheritanceHierarchy(): void {
    // 1. Check unknown superclasses & interfaces
    for (const cls of this.classes.values()) {
      if (
        cls.superClassName !== null &&
        cls.superClassName !== "Object"
      ) {
        const sup = this.classes.get(cls.superClassName);
        if (sup === undefined) {
          const lineIndex = this.lineIndices.get(cls.uri)!;
          this.diagnostics.push(
            isJavaApiClass(cls.superClassName)
              ? diagUnsupportedJavaClass(cls.uri, cls.span, lineIndex, cls.superClassName, null, cls.nodeId)
              : diagUnresolvedSymbol(cls.uri, cls.span, lineIndex, "Oberklasse", cls.superClassName, cls.nodeId),
          );
        } else if (sup.isInterface) {
          const lineIndex = this.lineIndices.get(cls.uri)!;
          this.diagnostics.push(
            diagWrongInheritance(cls.uri, cls.span, lineIndex, cls.name, sup.name, "implements", cls.nodeId),
          );
        } else if (sup.isFinal || sup.isRecord || sup.isEnum) {
          const lineIndex = this.lineIndices.get(cls.uri)!;
          const superKind = sup.isRecord ? "record" : sup.isEnum ? "enum" : "final";
          this.diagnostics.push(
            diagCannotExtendFinal(cls.uri, cls.span, lineIndex, cls.name, sup.name, superKind, cls.nodeId),
          );
        }
      }
      for (const iface of cls.interfaceNames) {
        if (!this.classes.has(iface)) {
          const lineIndex = this.lineIndices.get(cls.uri)!;
          this.diagnostics.push(
            isJavaApiClass(iface)
              ? diagUnsupportedJavaClass(cls.uri, cls.span, lineIndex, iface, null, cls.nodeId)
              : diagUnresolvedSymbol(cls.uri, cls.span, lineIndex, "Interface", iface, cls.nodeId),
          );
        } else if (!this.classes.get(iface)!.isInterface) {
          const keyword = cls.isInterface ? null : "extends";
          this.diagnostics.push(
            diagWrongInheritance(cls.uri, cls.span, this.lineIndices.get(cls.uri)!, cls.name, iface, keyword, cls.nodeId),
          );
        }
      }
    }

    // 2. 3-color DFS cycle detection (0=WHITE, 1=GRAY, 2=BLACK)
    const color = new Map<string, number>();
    const visit = (cls: ClassSymbol): boolean => {
      const c = color.get(cls.name) ?? 0;
      if (c === 2) return false;
      if (c === 1) {
        cls.hasCyclicInheritance = true;
        return true;
      }
      color.set(cls.name, 1);
      for (const name of [cls.superClassName, ...cls.interfaceNames]) {
        const sup = name !== null ? this.classes.get(name) : undefined;
        if (sup !== undefined && visit(sup)) {
          cls.hasCyclicInheritance = true;
          const lineIndex = this.lineIndices.get(cls.uri)!;
          this.diagnostics.push(
            diagCyclicInheritance(cls.uri, cls.span, lineIndex, cls.name, cls.nodeId),
          );
          color.set(cls.name, 2);
          return true;
        }
      }
      color.set(cls.name, 2);
      return false;
    };

    for (const cls of this.classes.values()) {
      if ((color.get(cls.name) ?? 0) === 0) {
        visit(cls);
      }
    }
  }

  private synthesizeDefaultConstructors(): void {
    for (const cls of this.classes.values()) {
      if (cls.isInterface) continue;
      if (cls.constructors.length === 0) {
        cls.constructors.push({
          id: `${cls.name}.<init>()`,
          className: cls.name,
          params: [],
          isSynthetic: true,
          uri: cls.uri,
          nodeId: cls.nodeId,
          span: cls.span,
          bodyNode: null,
        });
      }
    }
  }

  /** Name of the direct superclass, or `null` if it is just `Object`. */
  private superClassOf(name: string): string | null {
    return this.classes.get(name)?.superClassName ?? null;
  }

  private isSubtype(subClassName: string, superClassName: string): boolean {
    if (subClassName === superClassName) return true;
    if (superClassName === "Object") return true;
    const visited = new Set<string>();
    const queue: string[] = [subClassName];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (visited.has(name)) continue;
      visited.add(name);
      const superName = this.superClassOf(name);
      const superNames = [...(superName !== null ? [superName] : []), ...(this.classes.get(name)?.interfaceNames ?? [])];
      if (superNames.includes(superClassName)) return true;
      queue.push(...superNames);
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Type Node Resolution
  // -------------------------------------------------------------------------

  private extractTypeReferenceName(node: SyntaxNode): string {
    const parts: string[] = [];
    for (const tok of node.tokens()) {
      if (tok.kind === TokenKind.Identifier) {
        parts.push(tok.text);
      }
    }
    return this.resolveClassName(parts);
  }

  /** The erased bound if `node`, which names the class `name`, means a type parameter: `T`, but not `Outer.T`. */
  private typeParameterBound(node: SyntaxNode, name: string): string | undefined {
    const isQualified = node.tokens().filter((t) => t.kind === TokenKind.Identifier).length > 1;
    return isQualified ? undefined : this.activeTypeParams.get(name);
  }

  /** Reports a type parameter where Java needs a class: `T`, or `T.Inner`, which belongs to no class. */
  private reportTypeParameter(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): boolean {
    const names = node.kind === SyntaxKind.TypeReference ? node.tokens().filter((t) => t.kind === TokenKind.Identifier) : [];
    const name = names[0]?.text ?? dottedName(node)?.split(".")[0] ?? "";
    if (!this.activeTypeParams.has(name)) return false;
    this.diagnostics.push(diagTypeParameterAsClass(uri, node.span, lineIndex, name, this.ownClassNames.has(name), node.id));
    return true;
  }

  /** Inside `class Box<T> { class T { } }`, `T` is the class (JLS §6.4.1). */
  private hideTypeParametersBehindMembers(className: string): void {
    for (const name of [...this.activeTypeParams.keys()]) {
      if (this.enclosingClassNames.get(name) === className) this.activeTypeParams.delete(name);
    }
  }

  /** `Outer.Inner` -> `Inner`, `java.io.IOException` -> `IOException`; unchanged if there is no such class. */
  private resolveClassName(parts: readonly string[]): string {
    const name = parts.join(".");
    // `T.Inner` in `class Box<T>` is no class, even next to an own class `T` (JLS §6.5.5.2).
    if (parts.length > 1 && this.activeTypeParams.has(parts[0]!)) return name;
    const simpleName = parts.at(-1) ?? "";
    const throwable = parts.length > 1 ? qualifiedThrowableName(simpleName) : null;
    // The learner's own class of the same name is a different one than `java.lang.Error`.
    if (throwable === name) return this.throwableName(simpleName);
    if (this.ownClassNames.has(simpleName)) {
      return parts.every((part, i) => i === 0 || this.enclosingClassNames.get(part) === parts[i - 1]) ? simpleName : name;
    }
    return throwable !== null ? name : simpleNameOfJavaClass(name);
  }

  /** `Box<Punkt>` needs `Punkt` to be what `class Box<T extends Form>` asks for (JLS §4.5). */
  private checkTypeArgumentBounds(): void {
    for (const { uri, lineIndex, node, type, owner, index } of this.usedTypeArguments.values()) {
      const typeParams = this.classes.get(owner)?.typeParams ?? [];
      const boundName = typeParams[index]?.boundName;
      // `T extends U` depends on what `U` is.
      if (boundName === undefined || typeParams.some((tp) => tp.name === boundName) || !this.typeParamCounts.has(boundName)) continue;
      if (isAssignableStrict(makeClassType(boundName), type, (a, b) => this.isSubtype(a, b))) continue;
      this.diagnostics.push(diagTypeMismatch(uri, node.span, lineIndex, boundName, typeToString(type), node.id));
    }
  }

  /** Reports `Box<int>` (JLS §4.5.1). */
  private resolveTypeArgument(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): JavaType {
    const type = this.resolveTypeNode(node, uri, lineIndex);
    if (type.kind !== "primitive") return type;
    this.diagnostics.push(diagPrimitiveTypeArgument(uri, node.span, lineIndex, type.name, wrapperNameOf(type.name), node.id));
    return TYPE_ERROR;
  }

  /**
   * The types in `<...>` behind the class name, as many as the class has type parameters.
   * `undefined` if there are none, as in `new Box<>()`.
   */
  private resolveTypeArguments(node: SyntaxNode, uri: FileUri, lineIndex: LineIndex): JavaType[] | undefined {
    const names: string[] = [];
    let namesWithArguments: string[] = [];
    let args: JavaType[] | undefined;
    for (const part of node.allElements()) {
      if (part instanceof SyntaxNode) {
        if (part.kind !== SyntaxKind.TypeArgumentList) continue;
        args = this.resolveTypeArgumentList(part, node, names, uri, lineIndex);
        namesWithArguments.push(names.at(-1)!);
      } else if (part.kind === TokenKind.Identifier) {
        // `Box<String>.Part` only makes sense if a `Part` belongs to a certain box (JLS §4.5).
        if (namesWithArguments.length > 0 && this.typeParamCounts.has(part.text) && !this.innerClassNames.has(part.text)) {
          this.diagnostics.push(
            diagNotAllowed(uri, lineIndex, {
              span: node.span,
              nodeId: node.id,
              headline: `Vor '.${part.text}' stehen keine Typen in spitzen Klammern.`,
              message: `'${part.text}' ist 'static' und gehört zu keinem Objekt von '${names.at(-1)}'. Lass <...> hinter ${namesWithArguments.map((name) => `'${name}'`).join(" und ")} weg.`,
              jlsRef: "JLS §4.5",
            }),
          );
          namesWithArguments = [];
        }
        names.push(part.text);
        args = undefined;
      }
    }
    return args;
  }

  /** `list` stands in `node` behind the class with these `names`. */
  private resolveTypeArgumentList(
    list: SyntaxNode,
    node: SyntaxNode,
    names: readonly string[],
    uri: FileUri,
    lineIndex: LineIndex,
  ): JavaType[] | undefined {
    const args: JavaType[] = [];
    const owner = this.resolveClassName(names);
    for (const child of list.children()) {
      if (isTypeNodeKind(child.kind)) {
        const type = this.resolveTypeArgument(child, uri, lineIndex);
        this.usedTypeArguments.set(makeNodeKey(uri, child.id), { uri, lineIndex, node: child, type, owner, index: args.length });
        args.push(type);
      } else if (child.kind === SyntaxKind.WildcardType) {
        for (const bound of child.children()) this.resolveTypeArgument(bound, uri, lineIndex);
        args.push(TYPE_OBJECT);
      }
    }
    const isTypeParameter = names.length === 1 && this.activeTypeParams.has(owner);
    const expected = isTypeParameter ? 0 : this.typeParamCounts.get(owner);
    const isDiamond = args.length === 0 && node.parent?.kind === SyntaxKind.NewExpr && [...node.allElements()].at(-1) === list;
    if (expected !== undefined && (expected === 0 || (args.length !== expected && !isDiamond))) {
      this.diagnostics.push(diagTypeArgumentCount(uri, node.span, lineIndex, owner, expected, args.length, node.id));
      return expected === 0 ? undefined : Array.from({ length: expected }, (_, i) => args[i] ?? TYPE_ERROR);
    }
    return args.length > 0 ? args : undefined;
  }

  private resolveTypeNode(
    node: SyntaxNode,
    uri: FileUri,
    lineIndex: LineIndex,
  ): JavaType {
    if (node.kind === SyntaxKind.PrimitiveType) {
      const tok = node.tokens()[0];
      if (!tok) return TYPE_ERROR;
      switch (tok.kind) {
        case TokenKind.IntKeyword:
        case TokenKind.ByteKeyword:
        case TokenKind.ShortKeyword:
          return TYPE_INT;
        case TokenKind.LongKeyword:
          return TYPE_LONG;
        case TokenKind.DoubleKeyword:
        case TokenKind.FloatKeyword:
          return TYPE_DOUBLE;
        case TokenKind.BooleanKeyword:
          return TYPE_BOOLEAN;
        case TokenKind.CharKeyword:
          return TYPE_CHAR;
        case TokenKind.VoidKeyword:
          return TYPE_VOID;
        default:
          return TYPE_ERROR;
      }
    }

    if (node.kind === SyntaxKind.ArrayType) {
      const baseChild = node.children()[0];
      if (!baseChild) return TYPE_ERROR;
      const elem = this.resolveTypeNode(baseChild, uri, lineIndex);
      return makeArrayType(elem);
    }

    if (node.kind === SyntaxKind.TypeReference) {
      const name = this.extractTypeReferenceName(node);
      if (name === "") return TYPE_ERROR;
      const typeArgs = this.resolveTypeArguments(node, uri, lineIndex);
      if (name === "String") return TYPE_STRING;
      if (name === "Object") return TYPE_OBJECT;

      // Active class/interface generic type parameter (e.g. `ContentType` -> erased bound with `typeParam`)
      const activeBound = this.typeParameterBound(node, name);
      if (activeBound !== undefined) {
        return makeClassType(activeBound, undefined, name);
      }
      if (this.reportTypeParameter(node, uri, lineIndex)) return TYPE_ERROR;

      if (!this.typeParamCounts.has(name)) {
        this.diagnostics.push(
          isJavaApiClass(name)
            ? diagUnsupportedJavaClass(uri, node.span, lineIndex, name, primitiveTypeForWrapper(name), node.id)
            : diagUnresolvedSymbol(uri, node.span, lineIndex, "Typ", name, node.id),
        );
        return TYPE_ERROR;
      }
      return makeClassType(name, typeArgs);
    }

    return TYPE_ERROR;
  }

  // -------------------------------------------------------------------------
  // Phase 2: Class Bodies, Constructors, Methods
  // -------------------------------------------------------------------------

  private checkClassBodies(cls: ClassSymbol, check: () => void): void {
    this.currentClass = cls;
    this.currentUri = cls.uri;
    this.currentLineIndex = this.lineIndices.get(cls.uri)!;

    const savedTypeParams = new Map(this.activeTypeParams);
    for (const tp of cls.typeParams) {
      this.activeTypeParams.set(tp.name, tp.boundName);
    }
    this.hideTypeParametersBehindMembers(cls.name);
    try {
      check();
    } finally {
      this.activeTypeParams.clear();
      for (const [k, v] of savedTypeParams) {
        this.activeTypeParams.set(k, v);
      }
    }
  }

  private enterBody(isStatic: boolean, returnType: JavaType, assignableFinals: "static" | "instance" | null = null): void {
    this.currentIsStatic = isStatic;
    this.currentReturnType = returnType;
    this.assignableFinals = assignableFinals;
    this.jumpTargets = [];
    this.inInitializer = false;
    this.inConstructorCall = false;
    this.isBehindThisCall = false;
    this.bodyWithoutReturn = null;
  }

  /**
   * Every method must have a body where Java demands one. Otherwise a call would do nothing and
   * the program would go on with a wrong result.
   */
  private checkClassContract(cls: ClassSymbol): void {
    if (cls.uri.startsWith("stdlib:") || cls.hasCyclicInheritance) return;
    const lineIndex = this.lineIndices.get(cls.uri)!;
    for (const m of cls.methods) {
      if (!hasBody(m) && m.isAbstract !== true) {
        this.diagnostics.push(diagMissingMethodBody(cls.uri, m.span, lineIndex, m.name, m.nodeId));
      }
      if (m.annotations?.includes("Override") && this.overridesNothing(cls, m)) {
        this.diagnostics.push(
          diagOverridesNothing(cls.uri, m.span, lineIndex, cls.name, displaySignature(m), m.nodeId),
        );
      }
    }
    if (cls.typeParams.length > 0 && this.isThrowable(makeClassType(cls.name))) {
      const problem = { kind: "genericThrowable", className: cls.name } as const;
      this.diagnostics.push(diagExceptionProblem(cls.uri, cls.span, lineIndex, problem, cls.nodeId));
    }
    this.checkOverriding(cls);
    for (const problem of findSealedProblems(cls, this.classes)) this.diagnostics.push(diagNotAllowed(cls.uri, lineIndex, problem));
    /** Methods an object of `cls` still needs a body for. */
    const open = new Set<string>();
    const isConcrete = !cls.isInterface && cls.isAbstract !== true;
    const reported = new Set<string>();
    for (const superCls of this.classes.values()) {
      if (!this.isSubtype(cls.name, superCls.name)) continue;
      for (const m of superCls.methods) {
        const sig = methodSignatureKey(m.name, m.params);
        if (m.isStatic || m.isPrivate === true || reported.has(sig)) continue;
        if (superCls.isInterface && PUBLIC_OBJECT_METHODS.has(sig)) continue;
        const target = this.methodResolver.resolve(cls.name, m);
        if (target?.isAbstract === true) open.add(this.methodResolver.signatureSeenFrom(cls.name, m));
        const hasTarget = target !== null && (hasBody(target) || target.isAbstract !== true);
        const isMissing = isConcrete && !hasTarget;
        const isConflict =
          hasTarget &&
          this.methodResolver.resolveInClasses(cls.name, m) === null &&
          this.methodResolver.interfaceMethods(cls.name, m).length > 1;
        if (!isMissing && !isConflict) continue;
        reported.add(sig);
        this.diagnostics.push(
          diagMissingImplementation(
            cls.uri, cls.span, lineIndex, cls.name, displaySignature(m), (target ?? m).className, isConflict, cls.nodeId,
          ),
        );
      }
    }
    for (const iface of this.classes.values()) {
      if (iface.typeParams.length === 0 || !this.methodResolver.inheritsDifferentTypeArgs(cls.name, iface.name)) continue;
      this.diagnostics.push(
        diagNotAllowed(cls.uri, lineIndex, {
          span: cls.span,
          nodeId: cls.nodeId,
          headline: `'${cls.name}' bekommt '${iface.name}' mit verschiedenen Typen.`,
          message: `Eine Klasse kann '${iface.name}' nur einmal mit denselben Typen in spitzen Klammern haben. Prüfe auch die Oberklasse und die anderen Interfaces.`,
          jlsRef: "JLS §8.1.5",
        }),
      );
    }
    if (cls.isInterface && cls.annotations?.includes("FunctionalInterface") === true && (open.size !== 1 || cls.openness === "sealed")) {
      this.diagnostics.push(
        diagNotAllowed(cls.uri, lineIndex, {
          span: cls.span,
          nodeId: cls.nodeId,
          headline: `'${cls.name}' passt nicht zu '@FunctionalInterface'.`,
          message: cls.openness === "sealed" ? "Mit 'sealed' geht das nicht. Lass eines von beiden weg." : `So ein Interface hat genau eine Methode ohne Inhalt, hier ${open.size === 0 ? "gibt es keine" : `sind es ${open.size}`}. Lass die Annotation weg oder ändere die Methoden.`,
          jlsRef: "JLS §9.8",
        }),
      );
    }
  }

  /**
   * A method that has the name and parameters of an inherited one replaces it and must fit
   * (JLS §8.4.8.3). Otherwise calls would run the wrong method or misread its result.
   */
  private checkOverriding(cls: ClassSymbol): void {
    const lineIndex = this.lineIndices.get(cls.uri)!;
    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    const reported = new Set<MethodSymbol>();
    const report = (method: MethodSymbol, inheritedFrom: string, problem: OverridingProblem): void => {
      if (reported.has(method)) return;
      reported.add(method);
      const isOwn = method.className === cls.name;
      this.diagnostics.push(
        diagInvalidOverride(
          cls.uri, isOwn ? method.span : cls.span, lineIndex, displaySignature(method), method.className,
          inheritedFrom, problem, isOwn ? method.nodeId : cls.nodeId,
        ),
      );
    };
    const check = (method: MethodSymbol, inherited: Overridden): void => {
      const returnType = this.methodResolver.typeSeenFrom(cls.name, method.className, method.returnType);
      const problem = findOverridingProblem(cls, method, returnType, inherited, isSub);
      if (problem !== null) report(method, inherited.className, problem);
    };
    for (const m of cls.methods) {
      const inherited = this.methodOfObject(cls, m);
      if (inherited !== undefined) check(m, inherited);
      const type = m.name === "equals" && m.params.length === 1 ? m.params[0]!.type : TYPE_ERROR;
      if (type.kind === "class" && type.name === "Object" && type.typeParam !== undefined) {
        this.diagnostics.push(
          diagNotAllowed(cls.uri, lineIndex, {
            span: m.span,
            nodeId: m.nodeId,
            headline: `'${displaySignature(m)}' und 'equals(Object)' sind für Java dieselbe Methode.`,
            message: "Ersetzt wird die Methode aus 'Object' damit aber nicht. Schreibe 'equals(Object o)'.",
            jlsRef: "JLS §8.4.2",
          }),
        );
      }
    }
    for (const superCls of this.classes.values()) {
      if (superCls === cls || !this.isSubtype(cls.name, superCls.name)) continue;
      for (const m of superCls.methods) {
        if (m.isPrivate === true || (m.isStatic && superCls.isInterface)) continue;
        const sig = this.methodResolver.signatureSeenFrom(cls.name, m);
        const method =
          this.methodResolver.findInClasses(cls.name, sig) ??
          (m.isStatic ? null : this.methodResolver.resolve(cls.name, m));
        if (method === null) continue;
        const { visibility } = this.methodOfObject(cls, method) ?? {};
        if (visibility === "protected" && this.classes.get(method.className)?.isInterface === true) {
          // The class has `clone()` from `Object`, which cannot be the public one of the interface.
          if (cls.isAbstract === true || hasBody(method)) report(method, "Object", { kind: "visibility", needed: "public" });
          continue;
        }
        if (method.className === m.className) continue;
        // Classes of the library fit among themselves.
        if (method.uri.startsWith("stdlib:")) continue;
        if (!hasBody(method) && !hasBody(m) && this.fitTogether(cls, [method, ...this.methodResolver.interfaceMethods(cls.name, m)])) {
          continue;
        }
        check(method, { ...m, returnType: this.methodResolver.typeSeenFrom(cls.name, m.className, m.returnType) });
      }
    }
  }

  /** The method of `Object` with the signature of `method`. An interface only has the public ones (JLS §9.2). */
  private methodOfObject(cls: ClassSymbol, method: MethodSymbol): Overridden | undefined {
    const found = DECLARED_IN_OBJECT.get(methodSignatureKey(method.name, method.params));
    return cls.isInterface && found?.visibility !== "public" ? undefined : found;
  }

  /** Of methods without a body that a class only inherits, one has to fit all others (JLS §8.4.8.3). */
  private fitTogether(cls: ClassSymbol, inherited: readonly MethodSymbol[]): boolean {
    if (inherited.some((m) => m.className === cls.name || hasBody(m))) return false;
    const types = inherited.map((m) => this.methodResolver.typeSeenFrom(cls.name, m.className, m.returnType));
    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    return types.some((own) => types.every((other) => canReplaceReturnType(own, other, isSub)));
  }

  private overridesNothing(cls: ClassSymbol, method: MethodSymbol): boolean {
    if (method.isStatic) return true;
    if (this.methodOfObject(cls, method) !== undefined) return false;
    // A record has a method for each component.
    if (cls.recordComponents?.some((c) => c.name === method.name) && method.params.length === 0) return false;
    const superClasses = [...this.classes.values()].filter((c) => c !== cls && this.isSubtype(cls.name, c.name));
    // Classes of the library do not list all methods they have in Java; unknown ones are reported elsewhere.
    const isKnown = (c: ClassSymbol): boolean =>
      !c.uri.startsWith("stdlib:") &&
      [c.superClassName ?? "Object", ...c.interfaceNames].every((n) => n === "Object" || this.classes.has(n));
    if (![cls, ...superClasses].every(isKnown)) return false;
    return !superClasses.some((c) =>
      c.methods.some(
        (m) => !m.isStatic && m.isPrivate !== true && this.methodResolver.resolve(cls.name, m) === method,
      ),
    );
  }

  /** Java adds `super();` to such a constructor (JLS §8.8.7). */
  private checkImplicitSuperCall(cls: ClassSymbol, ctor: ConstructorSymbol): void {
    const superCls = cls.superClassName !== null ? this.classes.get(cls.superClassName) : undefined;
    if (superCls === undefined || superCls.isInterface || cls.uri.startsWith("stdlib:")) return;
    const isUsable = (c: ConstructorSymbol): boolean =>
      c.params.length === 0 && (c.isPrivate !== true || this.canAccessPrivate(superCls.name));
    if (superCls.constructors.some(isUsable)) return;
    this.diagnostics.push(
      diagMissingSuperCall(this.currentUri, ctor.span, this.currentLineIndex, cls.name, superCls.name, ctor.nodeId),
    );
  }

  /** Reports constructors that call each other in a circle, and `final` fields without a value. */
  private checkConstructorChains(cls: ClassSymbol): void {
    const next = (ctor: ConstructorSymbol): ConstructorSymbol | null => {
      const called = calledConstructor(ctor);
      const symbol = called === null ? undefined : this.resolvedSymbols.get(makeNodeKey(cls.uri, called.call.id));
      return symbol?.kind === "ctor_chain" && symbol.kindName === "this" ? symbol.symbol : null;
    };
    const circular = cls.constructors.find((ctor) => {
      const seen = new Set<ConstructorSymbol>();
      let current: ConstructorSymbol | null = ctor;
      while (current !== null && !seen.has(current)) {
        seen.add(current);
        current = next(current);
      }
      return current === ctor;
    });
    if (circular !== undefined) {
      this.diagnostics.push(
        diagRecursiveConstructor(this.currentUri, circular.span, this.currentLineIndex, cls.name, circular.nodeId),
      );
    }
    if (cls.isInterface) return;
    const lookup: CodeLookup = {
      fieldOf: ({ id }) => {
        const symbol = this.resolvedSymbols.get(makeNodeKey(cls.uri, id));
        return symbol?.kind === "field" ? symbol.symbol : null;
      },
      constantOf: (condition) => this.constants.valueOf(cls.uri, condition),
      isEndlessLoop: (loop) => this.isEndlessLoop(loop),
    };
    for (const { field, ctor } of findFieldsWithoutValue(cls, lookup)) {
      const place = ctor ?? field;
      this.diagnostics.push(diagFinalWithoutValue(this.currentUri, place.span, this.currentLineIndex, field.name, place.nodeId));
    }
  }

  private checkClassBodiesInner(cls: ClassSymbol): void {
    // 1. Enum constant constructor arguments
    if (cls.isEnum && cls.enumConstants !== undefined) {
      this.enterBody(true, TYPE_VOID);
      this.inInitializer = true;
      const emptyScope = new LexicalScope(null);
      for (const ec of cls.enumConstants) {
        const argNodes = ec.argListNode ? ec.argListNode.children() : [];
        const argTypes = argNodes.map((a) => this.checkExpression(a, emptyScope));
        const ctor = this.resolveOverload(
          cls.constructors,
          argNodes,
          argTypes,
          (c) => c.params.map((p) => p.type),
          ec.span,
          `${cls.name}.${ec.name}`,
          ec.nodeId,
        );
        if (ctor) {
          this.setResolvedSymbol(ec.nodeId, { kind: "constructor", symbol: ctor });
        }
      }
    }

    // 2. Field initializers and initializer blocks
    for (const { isStatic, code } of cls.initializers) {
      this.enterBody(isStatic, TYPE_VOID, isStatic ? "static" : "instance");
      this.inInitializer = true;
      if (code.kind === "block") {
        this.bodyWithoutReturn = "initializer";
        this.checkBlock(code.blockNode, new LexicalScope(null));
        if (containsThrow(code.blockNode) && this.alwaysReturns(code.blockNode)) {
          this.reportException(code.blockNode, { kind: "initializerNeverEnds" });
        }
        continue;
      }
      const { field, valueNode } = code;
      const initType = this.checkInitializer(valueNode, field.type, new LexicalScope(null));
      if (!isAssignable(field.type, initType, (a, b) => this.isSubtype(a, b))) {
        this.diagnostics.push(
          diagTypeMismatch(
            this.currentUri,
            valueNode.span,
            this.currentLineIndex,
            typeToString(field.type),
            typeToString(initType),
            valueNode.id,
          ),
        );
      }
    }

    // 3. Constructors
    for (const ctor of cls.constructors) {
      const called = calledConstructor(ctor)?.keyword ?? null;
      if (called === null) this.checkImplicitSuperCall(cls, ctor);
      if (ctor.bodyNode === null || declaresTypeParameters(ctor.bodyNode)) continue;
      // A compact constructor stores the values of its parameters at the end, so it cannot store any itself.
      this.enterBody(false, TYPE_VOID, ctor.isCompactRecordCtor ? null : "instance");
      this.isBehindThisCall = called === "this";
      if (ctor.isCompactRecordCtor) this.bodyWithoutReturn = "recordConstructor";

      const scope = new LexicalScope(null);
      for (const p of ctor.params) {
        if (scope.vars.has(p.name)) {
          this.diagnostics.push(
            diagDuplicateDeclaration(this.currentUri, p.span, this.currentLineIndex, "Parameter", p.name),
          );
        } else {
          scope.vars.set(p.name, {
            name: p.name,
            type: p.type,
            isFinal: p.isFinal,
            declNodeId: ctor.nodeId,
            span: p.span,
          });
        }
      }
      this.checkBlock(ctor.bodyNode, scope);
    }

    if (!cls.uri.startsWith("stdlib:")) this.checkConstructorChains(cls);

    // 4. Methods
    for (const method of cls.methods) {
      if (method.bodyNode === null || declaresTypeParameters(method.bodyNode)) continue;
      this.enterBody(method.isStatic, method.returnType);

      const scope = new LexicalScope(null);
      for (const p of method.params) {
        if (scope.vars.has(p.name)) {
          this.diagnostics.push(
            diagDuplicateDeclaration(this.currentUri, p.span, this.currentLineIndex, "Parameter", p.name),
          );
        } else {
          scope.vars.set(p.name, {
            name: p.name,
            type: p.type,
            isFinal: p.isFinal,
            declNodeId: method.nodeId,
            span: p.span,
          });
        }
      }
      this.checkBlock(method.bodyNode, scope);

      if (!isVoidType(method.returnType) && !isErrorType(method.returnType)) {
        if (!this.alwaysReturns(method.bodyNode)) {
          this.diagnostics.push(
            diagMissingReturn(
              this.currentUri,
              method.span,
              this.currentLineIndex,
              method.name,
              typeToString(method.returnType),
              method.nodeId,
            ),
          );
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Statements
  // -------------------------------------------------------------------------

  private checkBlock(blockNode: SyntaxNode, parentScope: LexicalScope): void {
    const scope = new LexicalScope(parentScope);
    for (const stmt of blockNode.children()) {
      this.checkStatement(stmt, scope);
    }
    this.checkReachable(blockNode.children());
  }

  /** Reports code behind a statement that always throws. Other dead code runs as in Java anyway. */
  private checkReachable(stmts: readonly SyntaxNode[]): void {
    if (!this.hasExceptions) return;
    const last = stmts.findIndex((stmt) => containsThrow(stmt) && this.alwaysReturns(stmt));
    const next = last >= 0 ? stmts[last + 1] : undefined;
    if (next !== undefined) this.reportException(next, { kind: "unreachable" });
  }

  private checkStatement(stmt: SyntaxNode, scope: LexicalScope): void {
    switch (stmt.kind) {
      case SyntaxKind.Block:
        this.checkBlock(stmt, scope);
        return;

      case SyntaxKind.EmptyStmt:
        return;

      case SyntaxKind.LocalVarDeclStmt:
        this.checkLocalVarDeclStmt(stmt, scope);
        return;

      case SyntaxKind.ExprStmt: {
        const expr = stmt.children()[0];
        if (expr) this.checkStatementExpression(expr, scope);
        return;
      }

      case SyntaxKind.IfStmt: {
        const children = stmt.children();
        const cond = children[0];
        let condFlow: { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] } = {
          whenTrue: [],
          whenFalse: [],
        };
        if (cond) {
          const condType = this.checkExpression(cond, scope);
          if (!isBooleanType(condType) && !isErrorType(condType)) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, cond.span, this.currentLineIndex, "boolean", typeToString(condType), cond.id),
            );
          }
          condFlow = this.getExprFlow(cond.id);
        }
        const thenStmt = children[1];
        const elseStmt = children[2];
        if (thenStmt) {
          const thenScope = this.scopeInside(thenStmt, scope, condFlow.whenTrue);
          this.checkStatement(thenStmt, thenScope);
        }
        if (elseStmt) {
          const elseScope = this.scopeInside(elseStmt, scope, condFlow.whenFalse);
          this.checkStatement(elseStmt, elseScope);
        }
        // JLS §6.3.2.2: Pattern variables in scope after an `if` statement when one branch cannot complete normally
        const thenEnds = thenStmt === undefined || !this.alwaysReturns(thenStmt);
        const elseEnds = elseStmt === undefined || !this.alwaysReturns(elseStmt);
        if (!thenEnds && elseEnds) this.addBindingsBehind(stmt, scope, condFlow.whenFalse);
        else if (thenEnds && !elseEnds) this.addBindingsBehind(stmt, scope, condFlow.whenTrue);
        return;
      }

      case SyntaxKind.WhileStmt: {
        const children = stmt.children();
        const cond = children[0];
        let condFlow: { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] } = {
          whenTrue: [],
          whenFalse: [],
        };
        if (cond) {
          const condType = this.checkExpression(cond, scope);
          if (!isBooleanType(condType) && !isErrorType(condType)) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, cond.span, this.currentLineIndex, "boolean", typeToString(condType), cond.id),
            );
          }
          condFlow = this.getExprFlow(cond.id);
        }
        if (children[1]) this.checkLoopBody(children[1], this.scopeInside(children[1], scope, condFlow.whenTrue));
        this.addBindingsBehindLoop(stmt, children[1], cond, scope);
        return;
      }

      case SyntaxKind.DoWhileStmt: {
        const children = stmt.children();
        // JLS §6.3.2.1: a body without braces introduces no pattern variables behind itself.
        if (children[0]) this.checkLoopBody(children[0], new LexicalScope(scope));
        const cond = children[1];
        if (cond) {
          const condType = this.checkExpression(cond, scope);
          if (!isBooleanType(condType) && !isErrorType(condType)) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, cond.span, this.currentLineIndex, "boolean", typeToString(condType), cond.id),
            );
          }
        }
        this.addBindingsBehindLoop(stmt, children[0], cond, scope);
        return;
      }

      case SyntaxKind.ForStmt: {
        const forScope = new LexicalScope(scope);
        // Variables of the condition are only known in the body and in the last part of the brackets.
        const passScope = (part: SyntaxNode): LexicalScope =>
          condNode === null ? forScope : this.scopeInside(part, forScope, this.getExprFlow(condNode.id).whenTrue);
        let condNode: SyntaxNode | null = null;
        const elems = stmt.allElements();
        let semiCount = 0;
        let seenRParen = false;
        let bodyNode: SyntaxNode | null = null;
        for (const el of elems) {
          if (el instanceof SyntaxToken) {
            if (el.kind === TokenKind.Semicolon) semiCount++;
            else if (el.kind === TokenKind.RParen) seenRParen = true;
          } else {
            if (seenRParen) {
              bodyNode = el;
            } else if (semiCount === 0) {
              if (el.kind === SyntaxKind.LocalVarDeclStmt) {
                this.checkLocalVarDeclStmt(el, forScope);
              } else {
                this.checkStatementExpression(el, forScope);
              }
            } else if (semiCount === 1) {
              const condType = this.checkExpression(el, forScope);
              if (!isBooleanType(condType) && !isErrorType(condType)) {
                this.diagnostics.push(
                  diagTypeMismatch(this.currentUri, el.span, this.currentLineIndex, "boolean", typeToString(condType), el.id),
                );
              }
              condNode = el;
            } else {
              this.checkStatementExpression(el, passScope(el));
            }
          }
        }
        if (bodyNode) this.checkLoopBody(bodyNode, passScope(bodyNode));
        this.addBindingsBehindLoop(stmt, bodyNode, condNode, scope);
        return;
      }

      case SyntaxKind.EnhancedForStmt: {
        const forScope = new LexicalScope(scope);
        const isFinal = hasModifier(stmt, TokenKind.FinalKeyword);
        const children = stmt.children();
        const typeNode = children.find((c) => isTypeNodeKind(c.kind));
        const varTok = findDirectToken(stmt, TokenKind.Identifier);

        // Find iterable expression (after `:`) and body (after `)`)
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

        const iterType = iterableNode ? this.checkExpression(iterableNode, scope) : TYPE_ERROR;
        let elemType: JavaType = TYPE_ERROR;
        if (iterType.kind === "array") {
          elemType = settledType(iterType.element);
        } else if (!isErrorType(iterType)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, iterableNode?.span ?? stmt.span, this.currentLineIndex, "Array", typeToString(iterType), iterableNode?.id),
          );
        }

        let declaredType: JavaType = elemType;
        if (typeNode) {
          if (this.isVarType(typeNode)) {
            declaredType = this.checkVarDeclaration(stmt, typeNode) ? elemType : TYPE_ERROR;
          } else {
            declaredType = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
            for (let d = countTrailingArrayBrackets(stmt); d > 0; d--) declaredType = makeArrayType(declaredType);
            if (!isAssignable(declaredType, elemType, (a, b) => this.isSubtype(a, b))) {
              this.diagnostics.push(
                diagTypeMismatch(this.currentUri, typeNode.span, this.currentLineIndex, typeToString(declaredType), typeToString(elemType), typeNode.id),
              );
            }
          }
        }

        if (varTok) {
          if (scope.hasInChain(varTok.text)) {
            this.diagnostics.push(
              diagDuplicateDeclaration(
                this.currentUri,
                varTok.span,
                this.currentLineIndex,
                "Variable",
                varTok.text,
                stmt.id,
              ),
            );
          } else {
            const sym: LocalVarSymbol = {
              name: varTok.text,
              type: declaredType,
              isFinal,
              declNodeId: stmt.id,
              span: varTok.span,
            };
            forScope.vars.set(varTok.text, sym);
            this.setNodeType(stmt.id, declaredType);
          }
        }

        if (bodyNode) this.checkLoopBody(bodyNode, forScope);
        return;
      }

      case SyntaxKind.SwitchStmt: {
        const switchBlock = findDirectChild(stmt, SyntaxKind.SwitchBlock);
        const selectorType = this.checkSwitchSelector(stmt, switchBlock, scope);
        if (switchBlock) {
          this.jumpTargets.push({ kind: "switch" });
          const switchScope = new LexicalScope(scope);
          for (const rule of switchBlock.children()) {
            if (rule.kind === SyntaxKind.SwitchRule) {
              this.checkSwitchRule(rule, selectorType, switchScope);
            } else {
              this.checkStatement(rule, switchScope);
            }
          }
          this.jumpTargets.pop();
          this.checkSwitchStructure(switchBlock);
        }
        return;
      }

      case SyntaxKind.ReturnStmt: {
        const expr = stmt.children()[0] ?? null;
        const isInSwitchExpr = this.jumpTargets.some((t) => t.kind === "switchExpression");
        const place = isInSwitchExpr ? "switchExpression" : this.bodyWithoutReturn;
        if (place !== null) {
          this.reportMisplaced(stmt, "return", place);
          return;
        }
        if (isVoidType(this.currentReturnType)) {
          if (expr !== null) {
            const actual = this.checkExpression(expr, scope);
            if (!isErrorType(actual)) {
              this.diagnostics.push(
                diagTypeMismatch(this.currentUri, expr.span, this.currentLineIndex, "void", typeToString(actual), expr.id),
              );
            }
          }
        } else {
          if (expr === null) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, stmt.span, this.currentLineIndex, typeToString(this.currentReturnType), "void", stmt.id),
            );
          } else {
            const actual = this.checkExpressionFor(expr, this.currentReturnType, scope);
            if (!isAssignable(this.currentReturnType, actual, (a, b) => this.isSubtype(a, b))) {
              this.diagnostics.push(
                diagTypeMismatch(
                  this.currentUri,
                  expr.span,
                  this.currentLineIndex,
                  typeToString(this.currentReturnType),
                  typeToString(actual),
                  expr.id,
                ),
              );
            }
          }
        }
        return;
      }

      case SyntaxKind.BreakStmt:
        this.checkJump(stmt, "break");
        return;

      case SyntaxKind.ContinueStmt:
        this.checkJump(stmt, "continue");
        return;

      case SyntaxKind.TryStmt:
        this.checkTryStmt(stmt, scope);
        return;

      case SyntaxKind.ThrowStmt: {
        const value = stmt.children()[0];
        if (!value) return;
        const type = this.checkExpression(value, scope);
        if (!isErrorType(type) && type.kind !== "null" && !this.isThrowable(type)) {
          this.reportException(value, { kind: "notThrowable", type: typeToString(type), place: "throw" });
        }
        return;
      }

      // Rejected by `reportUnsupportedSyntax`.
      case SyntaxKind.ClassDecl:
      case SyntaxKind.InterfaceDecl:
      case SyntaxKind.RecordDecl:
      case SyntaxKind.EnumDecl:
        return;

      case SyntaxKind.LabeledStmt: {
        const inner = stmt.children()[0];
        const nameTok = findDirectToken(stmt, TokenKind.Identifier);
        if (!inner || !nameTok) return;
        if (this.jumpTargets.some((t) => t.kind === "label" && t.name === nameTok.text)) {
          this.diagnostics.push(
            diagDuplicateDeclaration(this.currentUri, nameTok.span, this.currentLineIndex, "Sprungmarke", nameTok.text, stmt.id),
          );
        }
        this.jumpTargets.push({ kind: "label", name: nameTok.text, isLoop: isLoopKind(inner.kind) });
        this.checkStatement(inner, scope);
        this.jumpTargets.pop();
        return;
      }

      case SyntaxKind.YieldStmt: {
        const expr = stmt.children()[0];
        const type = expr ? this.checkExpression(expr, scope) : TYPE_ERROR;
        const results = this.switchResults.at(-1);
        if (results === undefined) this.reportMisplaced(stmt, "yield", "outsideSwitchExpression");
        else if (expr) results.push({ node: expr, type });
        return;
      }

      case SyntaxKind.AssertStmt: {
        const [cond, message] = stmt.children();
        if (cond) this.checkCondition(cond, scope);
        if (message) this.requireValue(message, this.checkExpression(message, scope));
        this.diagnostics.push(
          diagAssertIgnoredWarning(this.currentUri, stmt.span, this.currentLineIndex, stmt.id),
        );
        return;
      }

      case SyntaxKind.SynchronizedStmt: {
        const [lock, block] = stmt.children();
        if (lock) {
          const lockType = this.checkExpression(lock, scope);
          if (!isErrorType(lockType) && lockType.kind !== "class" && lockType.kind !== "array") {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, lock.span, this.currentLineIndex, "Object", typeToString(lockType), lock.id),
            );
          }
        }
        if (block) this.checkBlock(block, scope);
        return;
      }

      // The parser has reported it.
      case SyntaxKind.ErrorNode:
        return;

      default:
        this.diagnostics.push(diagUnsupportedPlace(this.currentUri, stmt, this.currentLineIndex));
    }
  }

  private checkTryStmt(stmt: SyntaxNode, scope: LexicalScope): void {
    if (stmt.children().length < 2) this.reportException(stmt, { kind: "tryAlone" });
    for (const child of stmt.children()) {
      if (child.kind === SyntaxKind.Block) {
        this.checkBlock(child, scope);
      } else if (child.kind === SyntaxKind.CatchClause) {
        this.checkCatchClause(child, scope);
      } else if (child.kind === SyntaxKind.FinallyClause) {
        const finBlock = findDirectChild(child, SyntaxKind.Block);
        if (finBlock) this.checkBlock(finBlock, scope);
      }
    }
  }

  private checkCatchClause(clause: SyntaxNode, scope: LexicalScope): void {
    const typeNodes = catchTypeNodes(clause);
    const types = typeNodes.map((typeNode) => {
      const type = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
      if (type.kind === "class" && type.typeParam !== undefined) {
        const bound = this.isThrowable(type) ? type.name : null;
        this.reportException(typeNode, { kind: "typeParameterCaught", name: type.typeParam, bound });
        return this.setNodeType(typeNode.id, TYPE_ERROR);
      }
      if (isErrorType(type) || this.isThrowable(type)) return this.setNodeType(typeNode.id, type);
      this.reportException(typeNode, { kind: "notThrowable", type: typeToString(type), place: "catch" });
      return this.setNodeType(typeNode.id, TYPE_ERROR);
    });
    const names = types.map((t) => (t.kind === "class" ? t.name : null));
    for (const [i, name] of names.entries()) {
      const superClass = names.find((other, j) => i !== j && name !== null && other !== null && this.isSubtype(name, other));
      if (superClass == null) continue;
      this.reportException(typeNodes[i]!, {
        kind: "relatedAlternatives",
        exception: name!,
        superClass,
      });
      break;
    }

    const catchScope = new LexicalScope(scope);
    const varTok = findDirectToken(clause, TokenKind.Identifier);
    if (varTok !== null && scope.hasInChain(varTok.text)) {
      this.diagnostics.push(
        diagDuplicateDeclaration(this.currentUri, varTok.span, this.currentLineIndex, "Variable", varTok.text, clause.id),
      );
    } else if (varTok !== null) {
      const symbol: LocalVarSymbol = {
        name: varTok.text,
        // What the types share, e.g. their superclass, is the type of `e` in `catch (A | B e)`.
        type: types.length === 0 || types.some(isErrorType) ? TYPE_ERROR : this.commonReferenceType(types),
        // With several types, nothing else may be assigned (JLS §14.20).
        isFinal: types.length > 1 || hasModifier(clause, TokenKind.FinalKeyword),
        declNodeId: clause.id,
        span: varTok.span,
      };
      catchScope.vars.set(varTok.text, symbol);
      this.setResolvedSymbol(clause.id, { kind: "local", symbol });
    }
    const block = findDirectChild(clause, SyntaxKind.Block);
    if (block) this.checkBlock(block, catchScope);
  }

  private checkStatementExpression(expr: SyntaxNode, scope: LexicalScope): void {
    const type = this.checkExpression(expr, scope);
    if (isErrorType(type) || isStatementExpression(expr)) return;
    this.diagnostics.push(diagNotAStatement(this.currentUri, expr.span, this.currentLineIndex, expr.id));
  }

  /**
   * Checks the start value of a constant before it is the turn of its class. Messages about it
   * follow later, when the class itself is checked.
   */
  private checkStartValueEarly(field: FieldSymbol, value: SyntaxNode): void {
    if (this.exprTypes.has(makeNodeKey(field.uri, value.id))) return;
    const { currentUri, currentLineIndex, currentClass, currentIsStatic, currentReturnType } = this;
    const { assignableFinals, inInitializer, bodyWithoutReturn, jumpTargets, fallbackDiagnostic } = this;
    const { inConstructorCall, isBehindThisCall } = this;
    const messageCount = this.diagnostics.length;
    this.checkClassBodies(this.classes.get(field.className)!, () => {
      this.enterBody(field.isStatic, TYPE_VOID);
      this.checkExpression(value, new LexicalScope(null));
    });
    this.diagnostics.length = messageCount;
    Object.assign(this, { currentUri, currentLineIndex, currentClass, currentIsStatic, currentReturnType });
    Object.assign(this, { assignableFinals, inInitializer, bodyWithoutReturn, jumpTargets, fallbackDiagnostic });
    Object.assign(this, { inConstructorCall, isBehindThisCall });
  }

  private checkCondition(cond: SyntaxNode, scope: LexicalScope): void {
    const condType = this.checkExpression(cond, scope);
    if (!isBooleanType(condType) && !isErrorType(condType)) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, cond.span, this.currentLineIndex, "boolean", typeToString(condType), cond.id),
      );
    }
  }

  /** Reports `node` if it is a call without a result. */
  private requireValue(node: SyntaxNode, type: JavaType): void {
    if (!isVoidType(type)) return;
    this.diagnostics.push(
      diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "einen Wert", "void", node.id),
    );
  }

  private checkLoopBody(body: SyntaxNode, scope: LexicalScope): void {
    this.jumpTargets.push({ kind: "loop" });
    this.checkStatement(body, scope);
    this.jumpTargets.pop();
  }

  private reportMisplaced(
    stmt: SyntaxNode,
    keyword: "break" | "continue" | "return" | "yield",
    place: "switchExpression" | "outsideSwitchExpression" | "initializer" | "recordConstructor",
  ): void {
    this.diagnostics.push(
      diagMisplacedStatement(this.currentUri, stmt.span, this.currentLineIndex, keyword, place, stmt.id),
    );
  }

  private checkJump(stmt: SyntaxNode, keyword: "break" | "continue"): void {
    const labelTok = findDirectToken(stmt, TokenKind.Identifier);
    const isTarget = (t: JumpTarget): boolean =>
      labelTok !== null
        ? t.kind === "label" && t.name === labelTok.text
        : t.kind === "loop" || (keyword === "break" && t.kind === "switch");
    const target = this.jumpTargets.findLastIndex(isTarget);
    if (target >= 0 && this.jumpTargets.slice(target).some((t) => t.kind === "switchExpression")) {
      this.reportMisplaced(stmt, keyword, "switchExpression");
      return;
    }
    if (labelTok !== null) {
      const label = this.jumpTargets[target];
      const isNotALoop = keyword === "continue" && label?.kind === "label" && !label.isLoop;
      if (label === undefined || isNotALoop) {
        this.diagnostics.push(
          diagUnknownLabel(this.currentUri, labelTok.span, this.currentLineIndex, keyword, labelTok.text, isNotALoop, stmt.id),
        );
      }
      return;
    }
    if (target < 0) {
      this.diagnostics.push(
        diagBreakContinueOutsideLoop(this.currentUri, stmt.span, this.currentLineIndex, keyword, stmt.id),
      );
    }
  }

  /** Type of the value behind `switch`; reports types Java does not allow there. */
  private checkSwitchSelector(node: SyntaxNode, switchBlock: SyntaxNode | null, scope: LexicalScope): JavaType {
    const selector = node.children()[0];
    if (!selector) return TYPE_ERROR;
    const type = this.checkExpression(selector, scope);
    // Java does not look at the bound of `T extends Farbe`.
    const isTypeParam = type.kind === "class" && type.typeParam !== undefined;
    const isAllowed =
      isErrorType(type) ||
      (!isTypeParam && (isStringType(type) || isIntegerType(type))) ||
      (type.kind === "primitive" && (type.name === "int" || type.name === "char")) ||
      (!isTypeParam && type.kind === "class" && this.classes.get(type.name)?.isEnum === true);
    if (isAllowed) return type;
    const hasTypePattern = switchBlock?.children().some((rule) => {
      const label = findDirectChild(rule, SyntaxKind.SwitchLabel);
      return label !== null && findDirectChild(label, SyntaxKind.TypePattern) !== null;
    });
    if (!hasTypePattern) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, selector.span, this.currentLineIndex, "int, char, String oder Enum", typeToString(type), selector.id),
      );
    }
    return TYPE_ERROR;
  }

  private checkSwitchStructure(switchBlock: SyntaxNode): void {
    const keyOf = (caseExpr: SyntaxNode): string | null => {
      const symbol = this.resolvedSymbols.get(makeNodeKey(this.currentUri, withoutParentheses(caseExpr).id));
      const enumCls = symbol?.kind === "field" ? this.classes.get(symbol.symbol.className) : undefined;
      if (symbol?.kind === "field" && enumCls !== undefined && this.isEnumConstant(caseExpr, enumCls)) return symbol.symbol.name;
      const constant = this.constants.valueOf(this.currentUri, caseExpr);
      return constant === null ? null : String(constant.value);
    };
    for (const problem of findSwitchProblems(switchBlock, keyOf)) {
      this.diagnostics.push(diagNotAllowed(this.currentUri, this.currentLineIndex, problem));
    }
  }

  private checkSwitchCaseLabelExpr(
    caseExpr: SyntaxNode,
    selectorType: JavaType,
    scope: LexicalScope,
  ): void {
    // JLS §14.11.1: the constant of an enum may stand without the name of the enum.
    const selectorClass = selectorType.kind === "class" ? this.classes.get(selectorType.name) : undefined;
    const enumCls = selectorClass?.isEnum === true ? selectorClass : null;
    if (enumCls !== null && caseExpr.kind === SyntaxKind.IdentifierExpr) {
      const identTok = findDirectToken(caseExpr, TokenKind.Identifier);
      if (identTok !== null) {
        const field = enumCls.fields.get(identTok.text);
        if (field && field.isStatic && enumCls.enumConstants?.some((c) => c.name === identTok.text)) {
          this.setResolvedSymbol(caseExpr.id, { kind: "field", symbol: field });
          this.setNodeType(caseExpr.id, selectorType);
          return;
        }
        this.diagnostics.push(
          diagUnresolvedSymbol(
            this.currentUri,
            identTok.span,
            this.currentLineIndex,
            "Enum-Konstante",
            `${enumCls.name}.${identTok.text}`,
            caseExpr.id,
          ),
        );
        this.setNodeType(caseExpr.id, TYPE_ERROR);
        return;
      }
    }
    const caseType = this.checkExpression(caseExpr, scope);
    const fits = isAssignable(selectorType, caseType, (a, b) => this.isSubtype(a, b)) || this.isFittingConstant(caseExpr, selectorType);
    if (!fits) {
      this.diagnostics.push(
        diagTypeMismatch(
          this.currentUri,
          caseExpr.span,
          this.currentLineIndex,
          typeToString(selectorType),
          typeToString(caseType),
          caseExpr.id,
        ),
      );
      return;
    }
    if (isErrorType(caseType) || isErrorType(selectorType)) return;
    if (enumCls !== null) {
      if (this.isEnumConstant(caseExpr, enumCls)) return;
      this.diagnostics.push(diagNotEnumConstant(this.currentUri, caseExpr.span, this.currentLineIndex, enumCls.name, caseExpr.id));
    } else if (this.constants.valueOf(this.currentUri, caseExpr) === null) {
      this.diagnostics.push(diagNotConstant(this.currentUri, caseExpr.span, this.currentLineIndex, caseExpr.id));
    }
  }

  /** `'a'` may also be written as 97 where a `char` is expected (JLS §5.2). */
  private isFittingConstant(node: SyntaxNode, target: JavaType): boolean {
    if (!typesEqual(target, TYPE_CHAR)) return false;
    const constant = this.constants.valueOf(this.currentUri, node);
    return constant?.type === "int" && constant.value >= 0 && constant.value <= 0xffff;
  }

  /** `node`, which is already checked, names a constant of `enumCls`, only `name` if it is given. */
  private isEnumConstant(node: SyntaxNode, enumCls: ClassSymbol, name?: string): boolean {
    const label = withoutParentheses(node);
    const symbolOf = ({ id }: SyntaxNode): ResolvedSymbol | undefined => this.resolvedSymbols.get(makeNodeKey(this.currentUri, id));
    // Only the name of the enum may stand in front, nothing that has a value (JLS §14.11.1).
    const [front] = label.children();
    if (label.kind !== SyntaxKind.IdentifierExpr && (front === undefined || symbolOf(front)?.kind !== "class_ref")) return false;
    const symbol = symbolOf(label);
    if (symbol?.kind !== "field" || symbol.symbol.className !== enumCls.name) return false;
    const constant = enumCls.enumConstants?.find((c) => c.name === symbol.symbol.name);
    return constant !== undefined && (name === undefined || constant.name === name);
  }

  private checkSwitchRule(
    rule: SyntaxNode,
    selectorType: JavaType,
    scope: LexicalScope,
    /** Collects the values of a `switch` expression. */
    results?: SwitchResult[],
  ): void {
    const label = findDirectChild(rule, SyntaxKind.SwitchLabel);
    const isArrow = findDirectToken(rule, TokenKind.Arrow) !== null;
    const ruleScope = isArrow ? new LexicalScope(scope) : scope;
    if (label) {
      const pattern = findDirectChild(label, SyntaxKind.TypePattern);
      if (pattern !== null) {
        // Rejected as a whole; only keep its variable from being reported as unknown.
        const varTok = findDirectToken(pattern, TokenKind.Identifier);
        if (varTok !== null) {
          ruleScope.vars.set(varTok.text, {
            name: varTok.text, type: TYPE_ERROR, isFinal: false, declNodeId: pattern.id, span: varTok.span,
          });
        }
      } else {
        for (const child of label.children()) this.checkSwitchCaseLabelExpr(child, selectorType, scope);
      }
    }
    for (const child of rule.children()) {
      if (child.kind === SyntaxKind.SwitchLabel) continue;
      if (child.kind === SyntaxKind.Block) {
        this.checkBlock(child, ruleScope);
      } else if (isArrow && !this.isStatementKind(child.kind)) {
        if (results === undefined) this.checkStatementExpression(child, ruleScope);
        else results.push({ node: child, type: this.checkExpression(child, ruleScope) });
      } else {
        this.checkStatement(child, ruleScope);
      }
    }
    if (!isArrow) this.checkReachable(rule.children().filter((child) => child !== label));
    // The next `case` knows the variables of this one, but not those of its conditions (JLS §6.3.2.6).
    for (const name of ruleScope.patternNames) ruleScope.vars.delete(name);
    ruleScope.patternNames.clear();
  }

  private isStatementKind(kind: SyntaxKind): boolean {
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
      kind === SyntaxKind.YieldStmt ||
      kind === SyntaxKind.LabeledStmt ||
      kind === SyntaxKind.AssertStmt ||
      kind === SyntaxKind.SynchronizedStmt
    );
  }

  /** Whether the variables get the type of their values. `typeNode` is `var`, or wrongly `var[]`. */
  private isVarType(typeNode: SyntaxNode | undefined): boolean {
    if (typeNode?.kind === SyntaxKind.ArrayType) return this.isVarType(typeNode.children()[0]);
    return typeNode?.kind === SyntaxKind.TypeReference && this.extractTypeReferenceName(typeNode) === "var";
  }

  private checkVarDeclaration(declaration: SyntaxNode, typeNode: SyntaxNode): boolean {
    const problem = findVarProblem(declaration, typeNode);
    if (problem !== null) this.diagnostics.push(diagNotAllowed(this.currentUri, this.currentLineIndex, problem));
    return problem === null;
  }

  private checkLocalVarDeclStmt(node: SyntaxNode, scope: LexicalScope): void {
    const isFinal = hasModifier(node, TokenKind.FinalKeyword);
    const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    const isVar = this.isVarType(typeNode);
    const isValidVar = isVar && this.checkVarDeclaration(node, typeNode!);
    const baseType = isVar
      ? TYPE_ERROR
      : typeNode
        ? this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex)
        : TYPE_ERROR;

    for (const decl of node.children()) {
      if (decl.kind !== SyntaxKind.VariableDeclarator) continue;
      const nameTok = findDirectToken(decl, TokenKind.Identifier);
      if (nameTok === null) continue;
      const varName = nameTok.text;

      let varType = baseType;
      const extraDims = countTrailingArrayBrackets(decl);
      for (let d = 0; d < extraDims; d++) varType = makeArrayType(varType);

      const initNode = decl.children()[0] ?? null;
      if (isVar) {
        if (initNode === null) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, decl.span, this.currentLineIndex, "Initialisierer für 'var'", "ohne Wert", decl.id),
          );
          varType = TYPE_ERROR;
        } else {
          const inferred = initNode.kind === SyntaxKind.ArrayInitializer ? TYPE_ERROR : this.checkExpression(initNode, scope);
          if (inferred.kind === "null" || inferred.kind === "void") {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, initNode.span, this.currentLineIndex, "konkreter Typ für 'var'", typeToString(inferred), initNode.id),
            );
            varType = TYPE_ERROR;
          } else {
            varType = isValidVar ? settledType(inferred) : TYPE_ERROR;
          }
        }
      } else if (initNode !== null) {
        const initType = this.checkInitializer(initNode, varType, scope);
        if (!isAssignable(varType, initType, (a, b) => this.isSubtype(a, b))) {
          this.diagnostics.push(
            diagTypeMismatch(
              this.currentUri,
              initNode.span,
              this.currentLineIndex,
              typeToString(varType),
              typeToString(initType),
              initNode.id,
            ),
          );
        }
      }

      if (scope.hasInChain(varName)) {
        this.diagnostics.push(
          diagDuplicateDeclaration(this.currentUri, nameTok.span, this.currentLineIndex, "Variable", varName, decl.id),
        );
      } else {
        const constant = isFinal && initNode !== null ? this.constants.valueOfVariable(this.currentUri, varType, initNode) : null;
        const sym: LocalVarSymbol = {
          name: varName,
          type: varType,
          isFinal,
          ...(constant !== null ? { constant } : {}),
          declNodeId: decl.id,
          span: nameTok.span,
        };
        scope.vars.set(varName, sym);
        this.setNodeType(decl.id, varType);
        this.setResolvedSymbol(decl.id, { kind: "local", symbol: sym });
      }
    }
  }

  private checkInitializer(
    initNode: SyntaxNode,
    expectedType: JavaType,
    scope: LexicalScope,
  ): JavaType {
    if (initNode.kind === SyntaxKind.ArrayInitializer) {
      if (expectedType.kind !== "array" && !isErrorType(expectedType)) {
        const type = typeToString(expectedType);
        this.diagnostics.push(
          diagNotAllowed(this.currentUri, this.currentLineIndex, {
            span: initNode.span,
            nodeId: initNode.id,
            headline: "Eine Liste in geschweiften Klammern passt nur zu einem Array.",
            message: `Hier ist nur Platz für einen Wert vom Typ '${type}'. Soll es ein Array sein, schreibe '${type}[]'.`,
            jlsRef: "JLS §10.6",
          }),
        );
        return TYPE_ERROR;
      }
      const elemExpected = expectedType.kind === "array" ? expectedType.element : TYPE_ERROR;
      for (const child of initNode.children()) {
        const childType = this.checkInitializer(child, elemExpected, scope);
        if (
          elemExpected.kind !== "error" &&
          !isAssignable(elemExpected, childType, (a, b) => this.isSubtype(a, b))
        ) {
          this.diagnostics.push(
            diagTypeMismatch(
              this.currentUri,
              child.span,
              this.currentLineIndex,
              typeToString(elemExpected),
              typeToString(childType),
              child.id,
            ),
          );
        }
      }
      this.setNodeType(initNode.id, expectedType);
      return expectedType;
    }
    return this.checkExpressionFor(initNode, expectedType, scope);
  }

  // -------------------------------------------------------------------------
  // Expressions
  // -------------------------------------------------------------------------

  private setNodeType(nodeId: number, type: JavaType): JavaType {
    this.exprTypes.set(makeNodeKey(this.currentUri, nodeId), settledType(type));
    return type;
  }

  private setResolvedSymbol(nodeId: number, sym: ResolvedSymbol): void {
    this.resolvedSymbols.set(makeNodeKey(this.currentUri, nodeId), sym);
  }

  /** Like `checkExpression`, for a value that goes to a place of type `target`. */
  private checkExpressionFor(node: SyntaxNode, target: JavaType, scope: LexicalScope): JavaType {
    return this.fitToTarget(node, this.checkExpression(node, scope), target);
  }

  /**
   * The values of a `switch` or `c ? a : b` go to the place of the whole themselves: an `Integer`
   * stays the same object there, and the classes may differ (JLS §15.25.3, §15.28.1). Returns the
   * type for this place, or `type` if it does not fit.
   */
  private fitToTarget(node: SyntaxNode, type: JavaType, target: JavaType): JavaType {
    if (isErrorType(type) || isErrorType(target)) return type;
    // An `Integer` that is needed as an `int` is unpacked at the end.
    if (target.kind === "primitive" && type.kind !== "primitive") return type;
    if (node.kind === SyntaxKind.ParenthesizedExpr) {
      return this.setNodeType(node.id, this.fitToTarget(node.children()[0]!, type, target));
    }
    const branches = this.branchesOf.get(makeNodeKey(this.currentUri, node.id));
    if (branches === undefined || !isAssignable(target, type, (a, b) => this.isSubtype(a, b))) return type;
    for (const branch of branches) this.fitToTarget(branch.node, branch.type, target);
    return this.setNodeType(node.id, target);
  }

  /** The arguments of a call go to its parameters. */
  private fitArguments(argNodes: readonly SyntaxNode[], argTypes: readonly JavaType[], params: readonly JavaType[]): void {
    params.forEach((param, i) => {
      if (argNodes[i] !== undefined) this.fitToTarget(argNodes[i], argTypes[i]!, param);
    });
  }

  private checkExpression(node: SyntaxNode, scope: LexicalScope): JavaType {
    const type = this.checkExpressionNode(node, scope);
    if (isErrorType(type)) {
      this.fallbackDiagnostic ??= diagUnsupportedPlace(this.currentUri, node, this.currentLineIndex);
    }
    return type;
  }

  private checkExpressionNode(node: SyntaxNode, scope: LexicalScope): JavaType {
    switch (node.kind) {
      case SyntaxKind.LiteralExpr:
        return this.setNodeType(node.id, this.checkLiteral(node));

      case SyntaxKind.ParenthesizedExpr: {
        const inner = node.children()[0];
        const t = inner ? this.checkExpression(inner, scope) : TYPE_ERROR;
        if (inner) {
          const innerFlow = this.getExprFlow(inner.id);
          if (innerFlow.whenTrue.length > 0 || innerFlow.whenFalse.length > 0) {
            this.setExprFlow(node.id, innerFlow);
          }
        }
        return this.setNodeType(node.id, t);
      }

      case SyntaxKind.ThisExpr: {
        if (this.currentIsStatic || this.currentClass === null) {
          this.reportNotInStatic(node.span, "Referenz", "this (nicht verfügbar in static-Kontext)", "this", node.id);
          return this.setNodeType(node.id, TYPE_ERROR);
        }
        return this.setNodeType(node.id, makeClassType(this.currentClass.name));
      }

      case SyntaxKind.SuperExpr: {
        if (this.currentIsStatic || this.currentClass === null) {
          this.reportNotInStatic(node.span, "Referenz", "super (nicht verfügbar in static-Kontext)", "super", node.id);
          return this.setNodeType(node.id, TYPE_ERROR);
        }
        if (this.reportLoneSuper(node)) return this.setNodeType(node.id, TYPE_ERROR);
        return this.setNodeType(node.id, this.superclassType(this.currentClass, node));
      }

      case SyntaxKind.IdentifierExpr:
        return this.setNodeType(node.id, this.checkIdentifier(node, scope));

      case SyntaxKind.MemberAccessExpr:
        return this.setNodeType(node.id, this.checkMemberAccess(node, scope));

      case SyntaxKind.CallExpr:
        return this.setNodeType(node.id, this.checkCallExpr(node, scope));

      case SyntaxKind.NewExpr:
        return this.setNodeType(node.id, this.checkNewExpr(node, scope));

      case SyntaxKind.ArrayCreationExpr:
        return this.setNodeType(node.id, this.checkArrayCreationExpr(node, scope));

      case SyntaxKind.ArrayAccessExpr:
        return this.setNodeType(node.id, this.checkArrayAccessExpr(node, scope));

      case SyntaxKind.UnaryExpr:
        return this.setNodeType(node.id, this.checkUnaryExpr(node, scope));

      case SyntaxKind.PostfixExpr:
        return this.setNodeType(node.id, this.checkPostfixExpr(node, scope));

      case SyntaxKind.BinaryExpr:
        return this.setNodeType(node.id, this.checkBinaryExpr(node, scope));

      case SyntaxKind.AssignmentExpr:
        return this.setNodeType(node.id, this.checkAssignmentExpr(node, scope));

      case SyntaxKind.TernaryExpr:
        return this.setNodeType(node.id, this.checkTernaryExpr(node, scope));

      case SyntaxKind.CastExpr:
        return this.setNodeType(node.id, this.checkCastExpr(node, scope));

      case SyntaxKind.InstanceofExpr:
        return this.setNodeType(node.id, this.checkInstanceofExpr(node, scope));

      case SyntaxKind.SwitchExpr:
        return this.setNodeType(node.id, this.checkSwitchExpr(node, scope));

      default:
        return this.setNodeType(node.id, TYPE_ERROR);
    }
  }

  private checkLiteral(node: SyntaxNode): JavaType {
    const tok = node.tokens()[0];
    if (!tok) return TYPE_ERROR;
    if (tok.kind === TokenKind.IntLiteral || tok.kind === TokenKind.LongLiteral || tok.kind === TokenKind.DoubleLiteral) {
      const isNegated = node.parent?.kind === SyntaxKind.UnaryExpr && node.parent.tokens()[0]?.kind === TokenKind.Minus;
      const problem = findNumberProblem(tok.kind, tok.text, isNegated);
      if (problem !== null) {
        this.diagnostics.push(diagInvalidLiteral(this.currentUri, tok.span, this.currentLineIndex, problem));
        return TYPE_ERROR;
      }
    }
    switch (tok.kind) {
      case TokenKind.IntLiteral:
        return TYPE_INT;
      case TokenKind.LongLiteral:
        return TYPE_LONG;
      case TokenKind.DoubleLiteral:
      case TokenKind.FloatLiteral:
        return TYPE_DOUBLE;
      case TokenKind.CharLiteral:
        return TYPE_CHAR;
      case TokenKind.StringLiteral:
      case TokenKind.TextBlockLiteral:
        return TYPE_STRING;
      case TokenKind.TrueKeyword:
      case TokenKind.FalseKeyword:
        return TYPE_BOOLEAN;
      case TokenKind.NullKeyword:
        return TYPE_NULL;
      default:
        return TYPE_ERROR;
    }
  }

  /** Reports a field of the current class that cannot have its value yet. */
  private checkFieldIsReady(field: FieldSymbol, node: SyntaxNode): void {
    const cls = this.currentClass;
    if (cls === null || field.className !== cls.name) return;
    const isStaticOfEnum = cls.isEnum === true && field.isStatic && this.constants.valueOfField(field) === null;
    // The constants of an enum are created before its other static fields get their values (JLS §8.9.2).
    if (isStaticOfEnum && this.assignableFinals === "instance") {
      this.diagnostics.push(diagStaticFieldInEnum(this.currentUri, node.span, this.currentLineIndex, field.name, node.id));
      return;
    }
    // Start values may only read the fields above them (JLS §8.3.3), `Main.x` is allowed.
    if (!this.inInitializer || field.isStatic !== this.currentIsStatic) return;
    if (node.kind !== SyntaxKind.IdentifierExpr && !isStaticOfEnum) return;
    let use = node;
    while (use.parent?.kind === SyntaxKind.ParenthesizedExpr) use = use.parent;
    const assignment = use.parent?.kind === SyntaxKind.AssignmentExpr ? use.parent : null;
    const isTarget = assignment?.children()[0] === use && assignment.tokens()[0]?.kind === TokenKind.Assign;
    // `ONE(ONE)`: the arguments belong to the start value.
    const enumConstant = cls.enumConstants?.find((c) => c.name === field.name);
    if (isTarget || node.span.from >= (field.initializerNode ?? enumConstant?.argListNode ?? field).span.to) return;
    this.diagnostics.push(diagFieldTooEarly(this.currentUri, node.span, this.currentLineIndex, field.name, node.id));
  }

  /** Reports something of an object where there is no object. `kind` and `description` are for static methods. */
  private reportNotInStatic(span: TextSpan, kind: string, description: string, name: string, nodeId: number): void {
    this.diagnostics.push(
      this.inConstructorCall
        ? diagBeforeObjectExists(this.currentUri, span, this.currentLineIndex, name, nodeId)
        : diagUnresolvedSymbol(this.currentUri, span, this.currentLineIndex, kind, description, nodeId),
    );
  }

  private checkIdentifier(node: SyntaxNode, scope: LexicalScope): JavaType {
    const tok = node.tokens()[0];
    if (!tok) return TYPE_ERROR;
    const name = tok.text;

    // 1. Local variable / parameter
    const local = scope.lookup(name);
    if (local !== null) {
      this.setResolvedSymbol(node.id, { kind: "local", symbol: local });
      return local.type;
    }

    // 2. Field in current class or superclass
    if (this.currentClass !== null) {
      const field = this.lookupField(makeClassType(this.currentClass.name), name, node, node.span);
      if (field === "reported") return TYPE_ERROR;
      if (field !== null) {
        if (!field.isStatic && this.currentIsStatic) {
          this.reportNotInStatic(node.span, "Instanzfeld in static-Kontext", name, name, node.id);
          return TYPE_ERROR;
        }
        this.checkFieldIsReady(field, node);
        this.setResolvedSymbol(node.id, { kind: "field", symbol: field });
        return this.methodResolver.typeSeenFrom(this.currentClass.name, field.className, field.type);
      }
    }

    // 3. Class name (only for static member access like `Foo.x`, `Math.abs`, `System.out`, `IO.println`)
    const isInFrontOfDot = node.parent?.kind === SyntaxKind.MemberAccessExpr;
    if (!isInFrontOfDot && (this.classes.has(name) || BUILTIN_CLASS_NAMES.has(name))) {
      this.diagnostics.push(
        diagUnresolvedSymbol(this.currentUri, node.span, this.currentLineIndex, "Variable", name, node.id),
      );
      return TYPE_ERROR;
    }
    if (isInFrontOfDot && this.reportTypeParameter(node, this.currentUri, this.currentLineIndex)) return TYPE_ERROR;
    if (this.classes.has(name)) {
      this.setResolvedSymbol(node.id, { kind: "class_ref", className: name });
      return makeClassType(name);
    }
    if (BUILTIN_CLASS_NAMES.has(name)) {
      this.setResolvedSymbol(node.id, { kind: "builtin_class", className: name as BuiltinClassName });
      return makeClassType(name);
    }

    this.diagnostics.push(
      isJavaApiClass(name)
        ? diagUnsupportedJavaClass(this.currentUri, node.span, this.currentLineIndex, name, null, node.id)
        : diagUnresolvedSymbol(this.currentUri, node.span, this.currentLineIndex, "Variable", name, node.id),
    );
    return TYPE_ERROR;
  }

  /** The field `fieldName` of the object. `"reported"`: Java forbids to use the name there. */
  private lookupField(
    receiver: JavaType,
    fieldName: string,
    node: SyntaxNode,
    span: TextSpan,
  ): FieldSymbol | "reported" | null {
    const fields = new Set(classNamesOf(receiver).flatMap((name) => this.findFields(name, fieldName)));
    const [field, other] = [...fields].filter((f) => f.isPrivate !== true || isClassItself(receiver));
    if (field !== undefined && other !== undefined) {
      this.diagnostics.push(
        diagAmbiguousField(this.currentUri, span, this.currentLineIndex, fieldName, field.className, other.className, node.id),
      );
      return "reported";
    }
    if (field !== undefined && (field.isPrivate !== true || this.canAccessPrivate(field.className))) return field;
    const hidden = field ?? this.findInSuperclasses(receiver, (c) => c.fields.get(fieldName));
    if (hidden === undefined) return null;
    this.reportPrivate(node, span, `Das Attribut '${fieldName}'`, hidden.className);
    return "reported";
  }

  /** The field a class declares itself, otherwise all it inherits (JLS §8.3, §9.3). */
  private findFields(className: string, fieldName: string): readonly FieldSymbol[] {
    const cls = this.classes.get(className);
    const own = cls?.fields.get(fieldName);
    if (own !== undefined) return [own];
    if (cls === undefined || cls.hasCyclicInheritance) return [];
    const superNames = [...(cls.superClassName !== null ? [cls.superClassName] : []), ...cls.interfaceNames];
    const inherited = superNames.flatMap((name) => this.findFields(name, fieldName));
    return [...new Set(inherited.filter((f) => f.isPrivate !== true))];
  }

  private findInSuperclasses<T>(type: JavaType, find: (cls: ClassSymbol) => T | undefined): T | undefined {
    for (const name of this.superTypesOf(type)) {
      const cls = this.classes.get(name);
      const found = cls && find(cls);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private reportPrivate(node: SyntaxNode, span: TextSpan, member: string, className: string): void {
    this.diagnostics.push(diagPrivateMember(this.currentUri, span, this.currentLineIndex, member, className, node.id));
  }

  /** Superclass or interface with the types behind its name, e.g. `Box<String>`. */
  private superType(cls: ClassSymbol, name: string | null): JavaType {
    return name === null ? TYPE_OBJECT : makeClassType(name, cls.superTypeArgs.get(name));
  }

  /** The type of `super` in `cls`. */
  private superclassType(cls: ClassSymbol, node: SyntaxNode): JavaType {
    if (!cls.isInterface) return this.superType(cls, cls.superClassName);
    this.diagnostics.push(
      diagNotAllowed(this.currentUri, this.currentLineIndex, {
        span: node.span,
        nodeId: node.id,
        headline: `'super' gibt es im Interface '${cls.name}' nicht.`,
        message: "Ein Interface hat keine Oberklasse. Die default-Methode eines anderen Interfaces rufst du mit 'Name.super.methode()' auf.",
        jlsRef: "JLS §15.11.2",
      }),
    );
    return TYPE_ERROR;
  }

  /** `super` is no value, it only stands in front of a dot or of the arguments for a constructor. */
  private reportLoneSuper(node: SyntaxNode): boolean {
    if (node.parent?.kind === SyntaxKind.MemberAccessExpr || node.parent?.kind === SyntaxKind.CallExpr) return false;
    this.diagnostics.push(
      diagUnsupportedSyntax(
        this.currentUri, node.span, this.currentLineIndex, "'super' ohne einen Punkt dahinter",
        "Schreibe 'this', wenn du das Objekt selbst meinst.", node.id,
      ),
    );
    return true;
  }

  /** `Name.this` for the class itself and `Name.super` for its superclass or one of its interfaces. */
  private checkQualifiedSelf(node: SyntaxNode, targetNode: SyntaxNode, keyword: SyntaxToken): JavaType {
    const name = targetNode.kind === SyntaxKind.IdentifierExpr ? targetNode.tokens()[0]!.text : "";
    const cls = this.currentClass;
    if (keyword.kind === TokenKind.SuperKeyword && this.reportLoneSuper(node)) return TYPE_ERROR;
    if (cls !== null && !this.currentIsStatic) {
      if (name === cls.name) {
        return keyword.kind === TokenKind.ThisKeyword ? makeClassType(name) : this.superclassType(cls, node);
      }
      // An interface another superclass or interface already extends does not count (JLS §15.12.1).
      const isDirect =
        cls.interfaceNames.includes(name) &&
        ![cls.superClassName, ...cls.interfaceNames].some((n) => n !== null && n !== name && this.isSubtype(n, name));
      if (keyword.kind === TokenKind.SuperKeyword && isDirect) {
        const member = node.parent!;
        if (member.parent?.kind === SyntaxKind.CallExpr && member.parent.children()[0] === member) return this.superType(cls, name);
        const field = findDirectToken(member, TokenKind.Identifier)?.text ?? "";
        this.diagnostics.push(
          diagNotAllowed(this.currentUri, this.currentLineIndex, {
            span: node.span,
            nodeId: node.id,
            headline: `Hinter '${name}.super' kann nur ein Methodenaufruf stehen.`,
            message: `Schreibe '${name}.${field}'.`,
            jlsRef: "JLS §15.11.2",
          }),
        );
        return TYPE_ERROR;
      }
    }
    if (this.inConstructorCall && name === cls?.name) {
      this.reportNotInStatic(node.span, "Referenz", name, `${name}.${keyword.text}`, node.id);
      return TYPE_ERROR;
    }
    this.diagnostics.push(
      keyword.kind === TokenKind.ThisKeyword
        ? diagUnsupportedSyntax(
            this.currentUri, node.span, this.currentLineIndex, `'${name}.this' an dieser Stelle`,
            `Übergib das Objekt der Klasse '${name}' im Konstruktor und speichere es in einem Attribut.`, node.id,
          )
        : diagUnresolvedSymbol(
            this.currentUri, node.span, this.currentLineIndex, "Direkt implementiertes Interface", name, node.id,
          ),
    );
    return TYPE_ERROR;
  }

  private checkMemberAccess(node: SyntaxNode, scope: LexicalScope): JavaType {
    const targetNode = node.children()[0];
    const selfTok = qualifiedSelfKeyword(node);
    if (targetNode && selfTok !== null) return this.checkQualifiedSelf(node, targetNode, selfTok);
    const memberTok = findDirectToken(node, TokenKind.Identifier);
    if (!targetNode || !memberTok) return TYPE_ERROR;
    const memberName = memberTok.text;

    const targetType = this.checkExpression(targetNode, scope);
    const targetSym = this.resolvedSymbols.get(makeNodeKey(this.currentUri, targetNode.id));

    // Built-in static fields / `System.out` & `System.in`
    if (targetSym?.kind === "builtin_class") {
      if (targetSym.className === "System" && memberName === "out") {
        if (node.parent?.kind !== SyntaxKind.MemberAccessExpr) {
          this.fallbackDiagnostic ??= diagUnsupportedSyntax(
            this.currentUri, node.span, this.currentLineIndex, "'System.out' als Wert",
            "Rufe die Methoden direkt auf, zum Beispiel System.out.println(...).", node.id,
          );
        }
        this.setResolvedSymbol(node.id, { kind: "system_out" });
        // The learner's own `PrintStream` is a different class.
        return makeClassType(this.ownClassNames.has("PrintStream") ? "java.io.PrintStream" : "PrintStream");
      }
      if (targetSym.className === "System" && memberName === "in") {
        this.setResolvedSymbol(node.id, { kind: "system_in" });
        return makeClassType(this.ownClassNames.has("InputStream") ? "java.io.InputStream" : "InputStream");
      }
      if (targetSym.className === "Math") {
        if (memberName === "PI") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Math.PI", type: TYPE_DOUBLE, value: Math.PI });
          return TYPE_DOUBLE;
        }
        if (memberName === "E") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Math.E", type: TYPE_DOUBLE, value: Math.E });
          return TYPE_DOUBLE;
        }
      }
      if (targetSym.className === "Integer") {
        if (memberName === "MAX_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Integer.MAX_VALUE", type: TYPE_INT, value: 2147483647 });
          return TYPE_INT;
        }
        if (memberName === "MIN_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Integer.MIN_VALUE", type: TYPE_INT, value: -2147483648 });
          return TYPE_INT;
        }
      }
      if (targetSym.className === "Long") {
        if (memberName === "MAX_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Long.MAX_VALUE", type: TYPE_LONG, value: 9223372036854775807n });
          return TYPE_LONG;
        }
        if (memberName === "MIN_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Long.MIN_VALUE", type: TYPE_LONG, value: -9223372036854775808n });
          return TYPE_LONG;
        }
      }
      if (targetSym.className === "Double") {
        if (memberName === "NaN") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Double.NaN", type: TYPE_DOUBLE, value: Number.NaN });
          return TYPE_DOUBLE;
        }
        if (memberName === "POSITIVE_INFINITY") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Double.POSITIVE_INFINITY", type: TYPE_DOUBLE, value: Number.POSITIVE_INFINITY });
          return TYPE_DOUBLE;
        }
        if (memberName === "NEGATIVE_INFINITY") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Double.NEGATIVE_INFINITY", type: TYPE_DOUBLE, value: Number.NEGATIVE_INFINITY });
          return TYPE_DOUBLE;
        }
        if (memberName === "MAX_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Double.MAX_VALUE", type: TYPE_DOUBLE, value: Number.MAX_VALUE });
          return TYPE_DOUBLE;
        }
        if (memberName === "MIN_VALUE") {
          this.setResolvedSymbol(node.id, { kind: "static_const", name: "Double.MIN_VALUE", type: TYPE_DOUBLE, value: Number.MIN_VALUE });
          return TYPE_DOUBLE;
        }
      }
    }

    if (isErrorType(targetType)) return TYPE_ERROR;

    // Array `.length`
    if (targetType.kind === "array" && memberName === "length") {
      this.setResolvedSymbol(node.id, { kind: "array_length" });
      return TYPE_INT;
    }

    // Class field (static or instance)
    if (targetType.kind === "class") {
      const field = this.lookupField(targetType, memberName, node, memberTok.span);
      if (field === "reported") return TYPE_ERROR;
      if (field !== null) {
        if (targetSym?.kind === "class_ref" && !field.isStatic) {
          this.diagnostics.push(
            diagUnresolvedSymbol(
              this.currentUri,
              memberTok.span,
              this.currentLineIndex,
              "Statisches Feld",
              `${targetType.name}.${memberName}`,
              node.id,
            ),
          );
          return TYPE_ERROR;
        }
        this.checkFieldIsReady(field, node);
        this.setResolvedSymbol(node.id, { kind: "field", symbol: field });
        return this.memberType(targetType, field.className, field.type);
      }
    }

    this.diagnostics.push(
      diagUnresolvedSymbol(
        this.currentUri,
        memberTok.span,
        this.currentLineIndex,
        "Feld",
        `${typeToString(targetType)}.${memberName}`,
        node.id,
      ),
    );
    return TYPE_ERROR;
  }

  private checkCallExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const callee = node.children()[0];
    const argListNode = findDirectChild(node, SyntaxKind.ArgumentList);
    if (!callee) return TYPE_ERROR;

    const argNodes = argListNode ? argListNode.children() : [];
    if (argNodes[0]?.kind === SyntaxKind.ClassLiteralExpr) {
      const type = this.checkAssertThrows(node, callee, argNodes, scope);
      if (type !== null) return type;
    }
    const isConstructorCall = callee.kind === SyntaxKind.ThisExpr || callee.kind === SyntaxKind.SuperExpr;
    // The object does not exist yet when Java works out these arguments (JLS §8.8.7.1).
    const outer = { currentIsStatic: this.currentIsStatic, inConstructorCall: this.inConstructorCall };
    if (isConstructorCall && !this.currentIsStatic) Object.assign(this, { currentIsStatic: true, inConstructorCall: true });
    const argTypes = argNodes.map((a) => this.checkExpression(a, scope));
    Object.assign(this, outer);

    // 1. Constructor chaining: `this(...)` or `super(...)`
    if (isConstructorCall) {
      const isSuper = callee.kind === SyntaxKind.SuperExpr;
      const targetClassName = isSuper
        ? this.currentClass?.superClassName ?? null
        : this.currentClass?.name ?? null;
      if (targetClassName === null || targetClassName === "Object") {
        // The constructor of `Object` takes nothing.
        if (argTypes.length > 0) return this.reportArgumentMismatch(node, "()", argTypes, callee.span);
        this.setResolvedSymbol(node.id, { kind: "ctor_chain", kindName: isSuper ? "super" : "this", symbol: null });
        return TYPE_VOID;
      }
      const cls = this.classes.get(targetClassName);
      if (!cls) return TYPE_VOID;
      if (this.reportJavaOnlyOverload(node, `new ${targetClassName}`, cls.constructors, argTypes, callee.span)) {
        return TYPE_VOID;
      }
      const constructors = this.usableConstructors(node, cls, callee.span);
      if (constructors === null) return TYPE_VOID;
      const calledType = isSuper ? this.superType(this.currentClass!, cls.name) : makeClassType(cls.name);
      const resolvedCtor = this.resolveOverload(
        constructors,
        argNodes,
        argTypes,
        (c) => c.params.map((p) => this.memberType(calledType, cls.name, p.type)),
        callee.span,
        isSuper ? "super" : "this",
        node.id,
      );
      this.setResolvedSymbol(node.id, {
        kind: "ctor_chain",
        kindName: isSuper ? "super" : "this",
        symbol: resolvedCtor,
      });
      return TYPE_VOID;
    }

    // 2. Unqualified call: `foo(args)` -> method on current class (or superclass)
    if (callee.kind === SyntaxKind.IdentifierExpr) {
      const nameTok = callee.tokens()[0];
      if (!nameTok) return TYPE_ERROR;
      const methodName = nameTok.text;

      if (this.currentClass !== null) {
        const thisType = makeClassType(this.currentClass.name);
        const candidates = this.collectMethods(thisType, methodName);
        if (candidates.length > 0 && !this.meansObjectMethod(thisType, methodName, candidates, argTypes)) {
          const libraryName = `${candidates[0]!.className}.${methodName}`;
          if (this.reportJavaOnlyOverload(node, libraryName, candidates, argTypes, nameTok.span)) {
            return TYPE_ERROR;
          }
          const resolved = this.resolveOverload(
            candidates,
            argNodes,
            argTypes,
            (m) => this.paramTypes(thisType, m),
            nameTok.span,
            methodName,
            node.id,
          );
          if (resolved !== null) {
            if (!resolved.isStatic && this.currentIsStatic) {
              this.reportNotInStatic(nameTok.span, "Instanzmethode in static-Kontext", methodName, `${methodName}()`, node.id);
              return TYPE_ERROR;
            }
            this.setResolvedSymbol(node.id, { kind: "method", symbol: resolved, isSuperCall: false });
            return settledType(this.memberType(thisType, resolved.className, resolved.returnType));
          }
          return TYPE_ERROR;
        }
      }

      // Check static imports for unqualified calls (e.g. `import static org.junit.jupiter.api.Assertions.*;`)
      const staticImports = this.staticImportsByUri.get(this.currentUri);
      if (staticImports !== undefined) {
        const importedCandidates: MethodSymbol[] = [];
        for (const imp of staticImports) {
          if (imp.memberName !== null && imp.memberName !== methodName) continue;
          const methods = this.collectMethods(makeClassType(imp.className), methodName).filter((m) => m.isStatic);
          for (const m of methods) importedCandidates.push(m);
        }
        if (importedCandidates.length > 0) {
          const resolved = this.resolveOverload(
            importedCandidates,
            argNodes,
            argTypes,
            (m) => m.params.map((p) => p.type),
            nameTok.span,
            methodName,
            node.id,
          );
          if (resolved !== null) {
            this.setResolvedSymbol(node.id, { kind: "method", symbol: resolved, isSuperCall: false });
            return resolved.returnType;
          }
          return TYPE_ERROR;
        }
      }

      if (this.currentClass !== null && this.reportPrivateMethod(node, makeClassType(this.currentClass.name), methodName, nameTok.span)) {
        return TYPE_ERROR;
      }
      return this.checkInheritedJavaCall(node, methodName, argNodes, argTypes, nameTok.span);
    }

    // 3. Qualified call: `recv.method(args)`
    if (callee.kind === SyntaxKind.MemberAccessExpr) {
      const recvNode = callee.children()[0];
      const memberTok = findDirectToken(callee, TokenKind.Identifier);
      if (!recvNode || !memberTok) return TYPE_ERROR;
      const methodName = memberTok.text;

      const recvType = this.checkExpression(recvNode, scope);
      const recvSym = this.resolvedSymbols.get(makeNodeKey(this.currentUri, recvNode.id));

      // `System.out.println(...)` / `System.out.print(...)`
      if (recvSym?.kind === "system_out") {
        const fullName = `System.out.${methodName}`;
        if (isValueMethod(fullName)) {
          return this.checkValueCall(node, fullName, argNodes, argTypes, memberTok.span);
        }
        if (methodName === "printf" || methodName === "format") {
          return this.checkFormatCall(node, "System.out.printf", TYPE_VOID, argNodes, argTypes, memberTok.span);
        }
      }

      // Built-in static classes: `IO`, `Math`, `Integer`, `Double`, `String`
      if (recvSym?.kind === "builtin_class") {
        const returnType = this.checkStaticBuiltinCall(node, recvSym.className, methodName, argNodes, argTypes, memberTok.span);
        if (returnType !== null) return returnType;
        if (recvSym.className === "OideInternal") {
          const specs = OIDE_INTERNAL_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OideInternal.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OideDb") {
          const specs = OIDE_DB_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OideDb.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OideTurtle") {
          const specs = OIDE_TURTLE_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OideTurtle.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OideGrid") {
          const specs = OIDE_GRID_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OideGrid.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OidePixel") {
          const specs = OIDE_PIXEL_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OidePixel.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OidePlot") {
          const specs = OIDE_PLOT_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OidePlot.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }

        if (recvSym.className === "OideInput") {
          const specs = OIDE_INPUT_METHODS[methodName];
          if (specs) {
            const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, memberTok.span, `OideInput.${methodName}`, node.id);
            if (matched) {
              this.setResolvedSymbol(node.id, {
                kind: "builtin_call",
                builtin: matched.builtin,
                argTypes: matched.params,
                returnType: matched.returnType,
              });
              return matched.returnType;
            }
            return TYPE_ERROR;
          }
        }
      }

      if (isErrorType(recvType)) return TYPE_ERROR;

      // `Integer` instance methods
      if (isIntegerType(recvType) && recvSym?.kind !== "builtin_class") {
        const specs = findBuiltinSpecs(INTEGER_OBJECT_METHODS, methodName);
        if (specs) {
          return this.checkBuiltinOverloads(node, `Integer.${methodName}`, specs, argNodes, argTypes, memberTok.span);
        }
      }

      // `String` instance methods
      if (isStringType(recvType) && recvSym?.kind !== "builtin_class") {
        const specs = findBuiltinSpecs(STRING_METHODS, methodName);
        if (specs) {
          return this.checkBuiltinOverloads(node, `String.${methodName}`, specs, argNodes, argTypes, memberTok.span);
        }
      }

      // User class methods (static or instance)
      if (recvType.kind === "class") {
        const candidates = this.collectMethods(recvType, methodName);
        if (candidates.length > 0 && !this.meansObjectMethod(recvType, methodName, candidates, argTypes)) {
          if (recvSym?.kind === "class_ref" && !candidates.some((m) => m.isStatic)) {
            this.reportMissingStaticMethod(node, `${recvType.name}.${methodName}`, memberTok.span);
            return TYPE_ERROR;
          }
          const name = `${candidates[0]!.className}.${methodName}`;
          if (this.reportJavaOnlyOverload(node, name, candidates, argTypes, memberTok.span)) {
            return TYPE_ERROR;
          }
          const resolved = this.resolveOverload(
            candidates,
            argNodes,
            argTypes,
            (m) => this.paramTypes(recvType, m),
            memberTok.span,
            `${typeToString(recvType)}.${methodName}`,
            node.id,
          );
          if (resolved !== null) {
            if (recvSym?.kind === "class_ref" && !resolved.isStatic) {
              this.diagnostics.push(
                diagUnresolvedSymbol(
                  this.currentUri,
                  memberTok.span,
                  this.currentLineIndex,
                  "Statische Methode",
                  `${recvType.name}.${methodName}`,
                  node.id,
                ),
              );
              return TYPE_ERROR;
            }
            if (resolved.isStatic && recvSym?.kind !== "class_ref" && this.classes.get(resolved.className)?.isInterface) {
              this.diagnostics.push(
                diagInterfaceMethodOnObject(
                  this.currentUri, memberTok.span, this.currentLineIndex, resolved.className, methodName, node.id,
                ),
              );
              return TYPE_ERROR;
            }
            const isSuperCall =
              recvNode.kind === SyntaxKind.SuperExpr ||
              qualifiedSelfKeyword(recvNode)?.kind === TokenKind.SuperKeyword;
            const target = isSuperCall ? (this.methodResolver.resolve(recvType.name, resolved) ?? resolved) : resolved;
            if (isSuperCall && !hasBody(target)) {
              this.diagnostics.push(
                diagSuperWithoutBody(
                  this.currentUri, memberTok.span, this.currentLineIndex, target.className, displaySignature(target), node.id,
                ),
              );
              return TYPE_ERROR;
            }
            this.setResolvedSymbol(node.id, { kind: "method", symbol: target, isSuperCall });
            return settledType(this.memberType(recvType, resolved.className, resolved.returnType));
          }
          return TYPE_ERROR;
        }
        if (this.reportPrivateMethod(node, recvType, methodName, memberTok.span)) return TYPE_ERROR;

        const signature = [...PUBLIC_OBJECT_METHODS].find((key) => key.startsWith(`${methodName}(`));
        const isQualifiedSuper = qualifiedSelfKeyword(recvNode)?.kind === TokenKind.SuperKeyword;
        const isInterfaceSuper = isQualifiedSuper && this.classes.get(recvType.name)?.isInterface === true;
        const isSuper = isQualifiedSuper || recvNode.kind === SyntaxKind.SuperExpr;
        if (isSuper && !isInterfaceSuper && this.currentClass?.isRecord === true && signature !== undefined) {
          // `Record` declares these methods without a body.
          this.diagnostics.push(
            diagSuperWithoutBody(this.currentUri, memberTok.span, this.currentLineIndex, "Record", signature, node.id),
          );
          return TYPE_ERROR;
        }
        const withoutBody = isInterfaceSuper
          ? this.findInSuperclasses(recvType, (c) =>
              c.methods.find((m) => m.name === methodName && PUBLIC_OBJECT_METHODS.has(methodSignatureKey(m.name, m.params))),
            )
          : undefined;
        if (withoutBody !== undefined) {
          this.diagnostics.push(
            diagSuperWithoutBody(
              this.currentUri, memberTok.span, this.currentLineIndex, withoutBody.className, displaySignature(withoutBody), node.id,
            ),
          );
          return TYPE_ERROR;
        }
        const specs = findBuiltinSpecs(OBJECT_METHODS, methodName);
        const isObject = !["builtin_class", "class_ref", "system_out"].includes(recvSym?.kind ?? "");
        if (specs && isObject) {
          // `zahl.toString(5)` means the method of the class `Integer`.
          const isStaticVariant = findBuiltinSpecs(STATIC_METHOD_TABLES[recvType.name] ?? {}, methodName)?.some(
            (spec) => isParamsApplicable(spec.params, argTypes, (a, b) => this.isSubtype(a, b)),
          );
          if (
            isStaticVariant &&
            this.reportStaticCallOnObject(node, recvType.name, methodName, argNodes, argTypes, memberTok.span)
          ) {
            return TYPE_ERROR;
          }
          const name = `${typeToString(recvType)}.${methodName}`;
          return this.checkBuiltinOverloads(node, name, specs, argNodes, argTypes, memberTok.span);
        }
      }

      this.reportUnknownMethod(node, recvType, recvSym, methodName, argNodes, argTypes, memberTok.span);
      return TYPE_ERROR;
    }

    return TYPE_ERROR;
  }

  /** Whether `name` or `Assertions.name` means the class of JUnit here (JLS §6.4.1, §6.5). */
  private isAssertionsMethod(callee: SyntaxNode, name: string, scope: LexicalScope): boolean {
    const className = this.currentClass?.name;
    if (callee.kind === SyntaxKind.IdentifierExpr) {
      if (className !== undefined && this.isSubtype(className, "Assertions")) return true;
      if (className !== undefined && this.collectMethods(makeClassType(className), name).length > 0) return false;
      const imports = this.staticImportsByUri.get(this.currentUri) ?? [];
      return imports.some((i) => i.className === "Assertions" && (i.memberName ?? name) === name);
    }
    const first = callee.text().match(/\w+/)![0];
    if (this.activeTypeParams.has(first) || (first !== "Assertions" && this.ownClassNames.has(first))) return false;
    return scope.lookup(first) === null && (className === undefined || this.findFields(className, first).length === 0);
  }

  /** `assertThrows(IOException.class, code)` of JUnit; `null` if the call means another method. */
  private checkAssertThrows(
    node: SyntaxNode,
    callee: SyntaxNode,
    argNodes: readonly SyntaxNode[],
    scope: LexicalScope,
  ): JavaType | null {
    const [literal, code, message, ...others] = argNodes;
    const name = callee.tokens().findLast((t) => t.kind === TokenKind.Identifier)?.text;
    const methods = this.classes.get("Assertions")?.methods ?? [];
    const run = methods.find((m) => m.name === "$thrownBy");
    const fail = methods.find((m) => m.name === "$failThrows");
    if (!isClassLiteralOfAssertThrows(literal!) || run === undefined || fail === undefined) return null;
    if (!this.isAssertionsMethod(callee, name!, scope)) return null;

    const typeNode = literal!.children()[0]!;
    const className = this.resolveClassName(dottedName(typeNode)?.split(".") ?? []);
    const typeParamBound = this.activeTypeParams.get(typeNode.text().trim());
    if (typeParamBound !== undefined) {
      const bound = this.isThrowable(makeClassType(typeParamBound)) ? typeParamBound : null;
      this.reportException(literal!, { kind: "typeParameterCaught", name: className, bound });
      return TYPE_ERROR;
    }
    if (this.reportTypeParameter(typeNode, this.currentUri, this.currentLineIndex)) return TYPE_ERROR;
    if (className === "" || BUILTIN_CLASS_NAMES.has(className)) {
      this.reportException(literal!, { kind: "notThrowable", type: typeNode.text().trim(), place: "catch" });
      return TYPE_ERROR;
    }
    if (!this.classes.has(className)) {
      this.diagnostics.push(
        isJavaApiClass(className)
          ? diagUnsupportedJavaClass(this.currentUri, literal!.span, this.currentLineIndex, className, null, node.id)
          : diagUnresolvedSymbol(this.currentUri, literal!.span, this.currentLineIndex, "Klasse", className, node.id),
      );
      return TYPE_ERROR;
    }
    const expected = makeClassType(className);
    if (!this.isThrowable(expected)) {
      this.reportException(literal!, { kind: "notThrowable", type: className, place: "catch" });
      return TYPE_ERROR;
    }
    const argTypes = [code, message].flatMap((a) => (a !== undefined ? [this.checkExpression(a, scope)] : []));
    const paramTypes = [run.params[0]!.type, TYPE_STRING].slice(0, Math.max(1, argTypes.length));
    const fits =
      others.length === 0 &&
      argTypes.length > 0 &&
      paramTypes.every((p, i) => isErrorType(argTypes[i]!) || isAssignable(p, argTypes[i]!, (a, b) => this.isSubtype(a, b)));
    if (!fits) {
      return this.reportArgumentMismatch(node, `(Class, ${typeToString(run.params[0]!.type)})`, [makeClassType("Class"), ...argTypes], callee.span);
    }
    if (argTypes.some(isErrorType)) return TYPE_ERROR;
    this.setResolvedSymbol(node.id, {
      kind: "assert_throws",
      expected: className,
      isExact: name === "assertThrowsExactly",
      run,
      fail,
    });
    return expected;
  }

  /** `toString()` or `getClass()` without a receiver: methods every class inherits in Java. */
  private checkInheritedJavaCall(
    node: SyntaxNode,
    methodName: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    const thisType = makeClassType(this.currentClass?.name ?? "Object");
    const isInherited = this.findJavaClassWithMethod(thisType, methodName, "ofObjects") !== null;
    const isStaticInJava = this.findJavaClassWithMethod(thisType, methodName, "ofClass") !== null;
    const specs = findBuiltinSpecs(OBJECT_METHODS, methodName);
    if (specs && !this.currentIsStatic) {
      return this.checkBuiltinOverloads(node, methodName, specs, argNodes, argTypes, span);
    }
    if (isInherited && this.inConstructorCall) {
      this.reportNotInStatic(span, "Instanzmethode in static-Kontext", methodName, `${methodName}()`, node.id);
      return TYPE_ERROR;
    }
    this.diagnostics.push(
      isStaticInJava || (isInherited && !this.currentIsStatic)
        ? diagUnsupportedJavaMethod(this.currentUri, span, this.currentLineIndex, methodName, node.id)
        : diagUnresolvedSymbol(
            this.currentUri,
            span,
            this.currentLineIndex,
            isInherited ? "Instanzmethode in static-Kontext" : "Methode",
            methodName,
            node.id,
          ),
    );
    return TYPE_ERROR;
  }

  /** A static method of a built-in class; `null` if the workshop has none of that name. */
  private checkStaticBuiltinCall(
    node: SyntaxNode,
    className: string,
    methodName: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType | null {
    const fullName = `${className}.${methodName}`;
    if (isValueMethod(fullName)) return this.checkValueCall(node, fullName, argNodes, argTypes, span);
    if (fullName === "String.join") return this.checkJoinCall(node, argTypes, span);
    if (fullName === "String.format") {
      return this.checkFormatCall(node, fullName, TYPE_STRING, argNodes, argTypes, span);
    }
    const specs = findBuiltinSpecs(STATIC_METHOD_TABLES[className] ?? {}, methodName);
    return specs ? this.checkBuiltinOverloads(node, fullName, specs, argNodes, argTypes, span) : null;
  }

  /**
   * Java allows `zahl.parseInt("5")`, the workshop only `Integer.parseInt("5")`. Reports the
   * call, or its arguments if they fit neither way. Returns `false` if there is no such method.
   */
  private reportStaticCallOnObject(
    node: SyntaxNode,
    className: string,
    methodName: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): boolean {
    if (this.ownClassNames.has(className)) return false;
    const reported = this.diagnostics.length;
    if (this.checkStaticBuiltinCall(node, className, methodName, argNodes, argTypes, span) === null) {
      return false;
    }
    if (this.diagnostics.length === reported && !argTypes.some(isErrorType)) {
      this.diagnostics.push(
        diagStaticMethodOnObject(this.currentUri, span, this.currentLineIndex, className, methodName, node.id),
      );
    }
    return true;
  }

  /** `println(x)`, `String.valueOf(x)` and the like: one value of any type except `void`. */
  private checkValueCall(
    node: SyntaxNode,
    name: ValueMethod,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    const { isOptional, returnType } = VALUE_METHODS[name];
    if (argTypes.length > 1 || (argTypes.length === 0 && !isOptional)) {
      if (this.isJavaOnlyOverload(name, argTypes)) {
        this.reportUnsupportedOverload(node, name, argTypes, span);
        return TYPE_ERROR;
      }
      this.diagnostics.push(
        diagWrongValueCount(this.currentUri, span, this.currentLineIndex, name, isOptional, argTypes.length, node.id),
      );
      return TYPE_ERROR;
    }
    if (argTypes.length === 1 && isVoidType(argTypes[0]!)) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, argNodes[0]!.span, this.currentLineIndex, "einen Wert", "void", argNodes[0]!.id),
      );
      return TYPE_ERROR;
    }
    const choices = argTypes[0]?.kind === "primitive" ? argTypes[0].choices : undefined;
    // `print` has variants for `char[]` and `String`, and `null` fits both. A `switch` that gives
    // an `int` or an `Integer` fits `int` as well as `Object`.
    if ((name.startsWith("System.out.") && argTypes[0]?.kind === "null") || choices?.some((t) => t.kind === "class")) {
      return this.reportAmbiguousNull(node, name, argTypes, span);
    }
    const [type] = argTypes;
    if (type?.kind === "class" && !isStringType(type)) this.fitToTarget(argNodes[0]!, type, TYPE_OBJECT);
    this.setResolvedSymbol(node.id, { kind: "builtin_call", builtin: name, argTypes, returnType });
    return returnType;
  }

  private reportAmbiguousNull(
    node: SyntaxNode,
    name: string,
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    this.diagnostics.push(
      diagOverloadAmbiguous(
        this.currentUri,
        span,
        this.currentLineIndex,
        name,
        argTypes.map(typeToString).join(", "),
        node.id,
      ),
    );
    return TYPE_ERROR;
  }

  private isJavaOnlyOverload(name: string, argTypes: readonly JavaType[]): boolean {
    const isSubtype = (a: string, b: string): boolean =>
      b === CHAR_SEQUENCE
        ? a === "String" || (a === "StringBuilder" && this.isLibraryClass(a))
        : this.isSubtype(a, b);
    return (JAVA_ONLY_OVERLOADS.get(name) ?? []).some(
      (params) =>
        params.length === argTypes.length &&
        params.every((param, i) => {
          const argType = argTypes[i]!;
          // Java turns every simple value into an object, the workshop only `int`.
          if (typesEqual(param, TYPE_OBJECT)) return !isVoidType(argType);
          return isAssignable(param, argType, isSubtype);
        }),
    );
  }

  /**
   * Reports a call to a library class written in Java that only the JDK has a variant for.
   * `candidates` are the workshop's variants.
   */
  private reportJavaOnlyOverload(
    node: SyntaxNode,
    name: string,
    candidates: readonly (MethodSymbol | ConstructorSymbol)[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): boolean {
    if (candidates.some(({ uri }) => !uri.startsWith("stdlib:"))) return false;
    // `append(Object)` would take a `char[]`, too, but print it differently.
    const isExact = JAVA_ONLY_OVERLOADS.get(name)?.some(
      (params) => params.length === argTypes.length && params.every((param, i) => typesEqual(param, argTypes[i]!)),
    );
    const isImplemented = candidates.some(({ params }) =>
      isParamsApplicable(params.map((p) => p.type), argTypes, (a, b) => this.isSubtype(a, b)),
    );
    if (!isExact && (isImplemented || !this.isJavaOnlyOverload(name, argTypes))) return false;
    this.reportUnsupportedOverload(node, name, argTypes, span);
    return true;
  }

  /** Resolves a call to one of the workshop's built-in Java methods and records the result. */
  private checkBuiltinOverloads(
    node: SyntaxNode,
    name: string,
    specs: readonly BuiltinMethodSpec[],
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    const isApplicable = (params: readonly JavaType[]): boolean =>
      isParamsApplicable(params, argTypes, (a, b) => this.isSubtype(a, b));
    if (
      !specs.some((spec) => isApplicable(spec.params)) &&
      this.isJavaOnlyOverload(name, argTypes)
    ) {
      this.reportUnsupportedOverload(node, name, argTypes, span);
      return TYPE_ERROR;
    }
    if (
      !specs.some((spec) => isApplicable(spec.params)) &&
      this.reportCharInsteadOfString(node, name, specs, argTypes)
    ) {
      return TYPE_ERROR;
    }
    const matched = this.resolveOverload(specs, argNodes, argTypes, (s) => s.params, span, name, node.id);
    if (!matched) return TYPE_ERROR;
    this.setResolvedSymbol(node.id, {
      kind: "builtin_call",
      builtin: matched.builtin,
      argTypes: matched.params,
      returnType: matched.returnType,
    });
    return matched.returnType;
  }

  private reportUnsupportedOverload(
    node: SyntaxNode,
    name: string,
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): void {
    // An argument of unknown type has its own message.
    if (argTypes.some(isErrorType)) return;
    this.diagnostics.push(
      diagUnsupportedJavaOverload(
        this.currentUri,
        span,
        this.currentLineIndex,
        name,
        argTypes.map(typeToString).join(", "),
        node.id,
      ),
    );
  }

  /** `format(String format, Object... args)`: every type is allowed as an argument. */
  private checkFormatCall(
    node: SyntaxNode,
    builtin: "String.format" | "System.out.printf",
    returnType: JavaType,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    const formatType = argTypes[0];
    if (formatType === undefined || !this.isStringArgument(formatType)) {
      return this.reportArgumentMismatch(node, "(String, Object...)", argTypes, span);
    }
    const voidIndex = argTypes.findIndex(isVoidType);
    if (voidIndex >= 0) {
      const argNode = argNodes[voidIndex]!;
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, argNode.span, this.currentLineIndex, "einen Wert", "void", argNode.id),
      );
      return TYPE_ERROR;
    }
    // Java turns every value into an object, for a `switch` each case on its own.
    argTypes = argTypes.map((type, i) => (i > 0 && choicesOf(type) ? this.fitToTarget(argNodes[i]!, type, TYPE_OBJECT) : type));
    const mixedIndex = argTypes.findIndex(
      (type) => type.kind === "primitive" && type.choices?.some((t) => t.kind === "primitive" && t.name !== "int"),
    );
    if (mixedIndex >= 0) {
      const argNode = argNodes[mixedIndex]!;
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, argNode.span, this.currentLineIndex, "Object", "switch", argNode.id),
      );
      return TYPE_ERROR;
    }
    this.setResolvedSymbol(node.id, { kind: "builtin_call", builtin, argTypes, returnType });
    return returnType;
  }

  /** `String.join(delimiter, elements...)` or `String.join(delimiter, listOrArray)`. */
  private checkJoinCall(node: SyntaxNode, argTypes: readonly JavaType[], span: TextSpan): JavaType {
    const [delimiter, ...elements] = argTypes;
    const only = elements.length === 1 ? elements[0]! : null;
    const isStringArray = only?.kind === "array" && isStringType(only.element);
    const areStrings = elements.every((type) => this.isStringArgument(type));
    if (delimiter !== undefined && this.isStringArgument(delimiter) && only?.kind === "null") {
      return this.reportAmbiguousNull(node, "String.join", argTypes, span);
    }
    const isList = isStringArray || (only !== null && this.isStringList(only));
    if (delimiter === undefined || !this.isStringArgument(delimiter) || !(areStrings || isList)) {
      const isText = (type: JavaType): boolean =>
        this.isStringArgument(type) || this.isStringBuilder(type);
      if (delimiter !== undefined && isText(delimiter) && (elements.every(isText) || isList)) {
        this.reportUnsupportedOverload(node, "String.join", argTypes, span);
        return TYPE_ERROR;
      }
      return this.reportArgumentMismatch(node, "(String, String...)", argTypes, span);
    }
    this.setResolvedSymbol(node.id, {
      kind: "builtin_call",
      builtin: "String.join",
      argTypes,
      returnType: TYPE_STRING,
    });
    return TYPE_STRING;
  }

  private isStringArgument(type: JavaType): boolean {
    return isStringType(type) || type.kind === "null" || isErrorType(type);
  }

  /** Whether `name` means the workshop's class and not one the learner wrote. */
  private isLibraryClass(name: string): boolean {
    return this.classes.get(name)?.uri.startsWith("stdlib:") ?? false;
  }

  private isStringBuilder(type: JavaType): boolean {
    return type.kind === "class" && type.name === "StringBuilder" && this.isLibraryClass(type.name);
  }

  /** The workshop's own `ArrayList`, holding strings. */
  private isStringList(type: JavaType): boolean {
    if (type.kind !== "class" || type.name !== "ArrayList") return false;
    const elementType = type.typeArgs?.[0];
    return this.isLibraryClass(type.name) && (elementType === undefined || isStringType(elementType));
  }

  private reportArgumentMismatch(
    node: SyntaxNode,
    expected: string,
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): JavaType {
    this.diagnostics.push(
      diagTypeMismatch(
        this.currentUri,
        span,
        this.currentLineIndex,
        expected,
        `(${argTypes.map(typeToString).join(", ")})`,
        node.id,
      ),
    );
    return TYPE_ERROR;
  }

  /**
   * A `char` where the method takes a `String` (`split(',')`) is reported as such.
   * Returns `false` when a text in its place would not help.
   */
  private reportCharInsteadOfString(
    node: SyntaxNode,
    name: string,
    specs: readonly BuiltinMethodSpec[],
    argTypes: readonly JavaType[],
  ): boolean {
    const isSubtype = (a: string, b: string): boolean => this.isSubtype(a, b);
    const index = argTypes.findIndex((argType, i) => {
      if (argType.kind !== "primitive" || argType.name !== "char") return false;
      const withText = argTypes.map((type, j) => (j === i ? TYPE_STRING : type));
      return specs.some((spec) => isParamsApplicable(spec.params, withText, isSubtype));
    });
    const argNode = findDirectChild(node, SyntaxKind.ArgumentList)?.children()[index];
    if (argNode === undefined) return false;
    const source = argNode.text().trim();
    this.diagnostics.push(
      diagCharInsteadOfString(
        this.currentUri,
        argNode.span,
        this.currentLineIndex,
        name,
        argNode.kind === SyntaxKind.LiteralExpr
          ? `Schreibe hier einen Text in doppelten Anführungszeichen: ${charLiteralAsText(source, name === "String.split")}`
          : `Wandle das Zeichen in einen Text um: String.valueOf(${source})`,
        argNode.id,
      ),
    );
    return true;
  }

  private reportMissingStaticMethod(node: SyntaxNode, name: string, span: TextSpan): void {
    this.diagnostics.push(
      diagUnresolvedSymbol(this.currentUri, span, this.currentLineIndex, "Statische Methode", name, node.id),
    );
  }

  /**
   * Tells a method Java has but the workshop lacks from one that does not exist at all, and
   * a method of objects from one of the class.
   */
  private reportUnknownMethod(
    node: SyntaxNode,
    recvType: JavaType,
    recvSym: ResolvedSymbol | undefined,
    methodName: string,
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    span: TextSpan,
  ): void {
    const typeName = typeToString(recvType);
    const name = `${recvSym?.kind === "system_out" ? "System.out" : typeName}.${methodName}`;
    const isOnClass = recvSym?.kind === "builtin_class" || recvSym?.kind === "class_ref";
    const objectMethodOf = this.findJavaClassWithMethod(recvType, methodName, "ofObjects");
    const isStaticInJava = this.findJavaClassWithMethod(recvType, methodName, "ofClass") !== null;
    const overloadName = isOnClass ? name : `${typeName} object.${methodName}`;
    if (
      !this.ownClassNames.has(typeName) &&
      (!isOnClass || isStaticInJava) &&
      this.isJavaOnlyOverload(overloadName, argTypes)
    ) {
      this.reportUnsupportedOverload(node, name, argTypes, span);
      return;
    }
    if (isOnClass) {
      if (isStaticInJava) {
        const objectSpecs = findBuiltinSpecs(OBJECT_METHODS, methodName);
        if (objectSpecs?.some((spec) => spec.params.length === argTypes.length)) {
          this.reportMissingStaticMethod(node, name, span);
          return;
        }
        if (JAVA_ONLY_OVERLOADS.has(name)) {
          this.reportArgumentMismatch(node, `passende Argumente für ${name}`, argTypes, span);
          return;
        }
        this.diagnostics.push(
          diagUnsupportedJavaMethod(this.currentUri, span, this.currentLineIndex, name, node.id),
        );
        return;
      }
      if (objectMethodOf !== null) {
        this.reportMissingStaticMethod(node, name, span);
        return;
      }
    } else {
      if (this.reportStaticCallOnObject(node, typeName, methodName, argNodes, argTypes, span)) return;
      const nrwName = objectMethodOf === null ? null : nrwNameForJavaMethod(objectMethodOf, methodName);
      if (nrwName !== null) {
        this.diagnostics.push(
          diagRenamedNrwMethod(this.currentUri, span, this.currentLineIndex, objectMethodOf!, methodName, nrwName, node.id),
        );
        return;
      }
      if (objectMethodOf !== null || isStaticInJava) {
        this.diagnostics.push(
          diagUnsupportedJavaMethod(this.currentUri, span, this.currentLineIndex, name, node.id),
        );
        return;
      }
    }
    this.diagnostics.push(
      diagUnresolvedSymbol(this.currentUri, span, this.currentLineIndex, "Methode", name, node.id),
    );
  }

  /**
   * The Java class that has `methodName`: the type itself or a superclass, but only library
   * classes, not the learner's own.
   */
  private findJavaClassWithMethod(
    type: JavaType,
    methodName: string,
    kind: "ofObjects" | "ofClass",
  ): string | null {
    if (type.kind !== "class" && type.kind !== "array") return null;
    if (type.kind === "array" && kind === "ofObjects" && methodName === "clone") return "Object";
    const visited = new Set<string>();
    let current: string | null = type.kind === "class" ? type.name : null;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const cls = this.classes.get(current);
      const isLibraryClass = cls === undefined || cls.uri.startsWith("stdlib:");
      if (isLibraryClass && isJavaApiMethod(current, methodName, kind)) return current;
      if (cls?.isEnum && isJavaApiMethod("Enum", methodName, kind)) return "Enum";
      current = this.superClassOf(current);
    }
    return isJavaApiMethod("Object", methodName, kind) ? "Object" : null;
  }

  /** What `type` in a member of the class `declaring` means for the object, e.g. `String` for `T` in a `Box<String>`. */
  private memberType(receiver: JavaType, declaring: string, type: JavaType): JavaType {
    const owner = typeWithMembersOf(receiver, declaring, (a, b) => this.isSubtype(a, b));
    if (owner === undefined) return type;
    const cls = this.classes.get(owner.name);
    const seen = this.methodResolver.typeSeenFrom(owner.name, declaring, type);
    const typeArgs = owner.typeArgs ?? [];
    if (cls === undefined || typeArgs.length === 0) return seen;
    return substituteTypeParams(
      seen,
      new Map(cls.typeParams.slice(0, typeArgs.length).map((tp, i) => [tp.name, typeArgs[i]!])),
    );
  }

  /** The type arguments of `type` as its superclass or interface `name`, e.g. `[String]` for `Dog extends Box<String>`. */
  private typeArgsAs(value: JavaType, name: string): readonly JavaType[] | undefined {
    const type = typeWithMembersOf(value, name, (a, b) => this.isSubtype(a, b));
    if (type === undefined) return undefined;
    if (type.name === name) return type.typeArgs;
    const cls = this.classes.get(type.name);
    const subst = new Map(cls?.typeParams.map((tp, i) => [tp.name, type.typeArgs?.[i] ?? makeClassType(tp.boundName)]));
    return this.methodResolver.typeArgsSeenFrom(type.name, name)?.map((arg) => substituteTypeParams(arg, subst));
  }

  private paramTypes(receiver: JavaType, method: MethodSymbol): readonly JavaType[] {
    return method.params.map((p) => this.memberType(receiver, method.className, p.type));
  }

  /** The methods with this name that can be called on the object from here, without overridden ones. */
  private collectMethods(receiver: JavaType, methodName: string): readonly MethodSymbol[] {
    if (receiver.kind !== "class") return [];
    const result = new Map<string, MethodSymbol>();
    const visited = new Set<string>();
    const queue = [...classNamesOf(receiver)];
    while (queue.length > 0) {
      const curName = queue.shift()!;
      if (visited.has(curName)) continue;
      visited.add(curName);
      const cur = this.classes.get(curName);
      if (cur === undefined) continue;
      for (const m of cur.methods) {
        if (m.name !== methodName) continue;
        // Subclasses inherit neither `private` methods nor the `static` ones of an interface (JLS §8.4.8).
        const isOwn = curName === receiver.name && isClassItself(receiver);
        if (!isOwn && (m.isPrivate === true || (cur.isInterface && m.isStatic))) continue;
        if (m.isPrivate === true && !this.canAccessPrivate(curName)) continue;
        // `String toString();` in an interface adds nothing to the method every object has (JLS §9.2).
        if (cur.isInterface && !hasBody(m) && PUBLIC_OBJECT_METHODS.has(methodSignatureKey(m.name, m.params))) continue;
        const sig = this.paramTypes(receiver, m).map(typeToString).join(",");
        const known = result.get(sig);
        if (known === undefined || this.isSubtype(curName, known.className) || this.isPreferred(receiver, m, known)) {
          result.set(sig, m);
        }
      }
      if (cur.superClassName !== null) queue.push(cur.superClassName);
      for (const iface of cur.interfaceNames) queue.push(iface);
    }
    return [...result.values()];
  }

  /** Two unrelated types declare the same method; code in a class counts, then the more exact return type (JLS §15.12.2.5). */
  private isPreferred(receiver: JavaType, method: MethodSymbol, known: MethodSymbol): boolean {
    if (this.isSubtype(known.className, method.className)) return false;
    const [isOwnCode, isKnownCode] = [method, known].map((m) => hasBody(m) && !this.classes.get(m.className)?.isInterface);
    if (isOwnCode !== isKnownCode) return isOwnCode === true;
    const own = this.memberType(receiver, method.className, method.returnType);
    const other = this.memberType(receiver, known.className, known.returnType);
    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    return canReplaceReturnType(own, other, isSub) && !canReplaceReturnType(other, own, isSub);
  }

  /** None of the class' own methods fits the call as well as the one from `Object`, e.g. next to `equals(Punkt p)`. */
  private meansObjectMethod(
    receiver: JavaType,
    methodName: string,
    candidates: readonly MethodSymbol[],
    argTypes: readonly JavaType[],
  ): boolean {
    const specs = findBuiltinSpecs(OBJECT_METHODS, methodName);
    if (!specs || argTypes.some(isErrorType)) return false;
    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    for (const isApplicable of [isParamsApplicableStrict, isParamsApplicable]) {
      if (candidates.some((m) => isApplicable(this.paramTypes(receiver, m), argTypes, isSub))) return false;
      if (specs.some((spec) => isApplicable(spec.params, argTypes, isSub))) return true;
    }
    return false;
  }

  /** Explains why a method that exists cannot be called from here. */
  private reportPrivateMethod(node: SyntaxNode, receiver: JavaType, methodName: string, span: TextSpan): boolean {
    const method = this.findInSuperclasses(receiver, (c) =>
      c.methods.find((m) => m.name === methodName && m.isPrivate === true),
    );
    if (method === undefined || findBuiltinSpecs(OBJECT_METHODS, methodName)) return false;
    // What the library of the workshop needs for itself does not exist in Java.
    if (method.uri.startsWith("stdlib:")) return false;
    this.reportPrivate(node, span, `Die Methode '${methodName}'`, method.className);
    return true;
  }

  private resolveOverload<T>(
    candidates: readonly T[],
    argNodes: readonly SyntaxNode[],
    argTypes: readonly JavaType[],
    getParams: (c: T) => readonly JavaType[],
    span: TextSpan,
    displayName: string,
    nodeId: number,
  ): T | null {
    if (argTypes.some(isErrorType)) {
      const sameArity = candidates.find((c) => getParams(c).length === argTypes.length);
      return sameArity ?? candidates[0] ?? null;
    }

    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    // JLS §15.12.2.2 Phase 1 (strict invocation without boxing/unboxing) before Phase 2 (loose invocation)
    const strictApplicable = candidates.filter((c) => isParamsApplicableStrict(getParams(c), argTypes, isSub));
    const applicable =
      strictApplicable.length > 0
        ? strictApplicable
        : candidates.filter((c) => isParamsApplicable(getParams(c), argTypes, isSub));

    if (applicable.length === 1) {
      this.fitArguments(argNodes, argTypes, getParams(applicable[0]!));
      return applicable[0]!;
    }

    if (applicable.length > 1) {
      // JLS §15.12.2.5: select the unique candidate that is more specific than all other applicable candidates
      const maximallySpecific: T[] = [];
      for (let i = 0; i < applicable.length; i++) {
        const ci = applicable[i]!;
        const pi = getParams(ci);
        let dominatesAll = true;
        for (let j = 0; j < applicable.length; j++) {
          if (i === j) continue;
          const pj = getParams(applicable[j]!);
          if (!isParamsMoreSpecific(pi, pj, isSub)) {
            dominatesAll = false;
            break;
          }
        }
        if (dominatesAll) {
          maximallySpecific.push(ci);
        }
      }

      if (maximallySpecific.length === 1) {
        this.fitArguments(argNodes, argTypes, getParams(maximallySpecific[0]!));
        return maximallySpecific[0]!;
      }

      this.diagnostics.push(
        diagOverloadAmbiguous(
          this.currentUri,
          span,
          this.currentLineIndex,
          displayName,
          argTypes.map(typeToString).join(", "),
          nodeId,
        ),
      );
      return null;
    }

    // No applicable overload -> emit TYPE_MISMATCH
    const expectedSig =
      candidates.length === 1
        ? `(${getParams(candidates[0]!).map(typeToString).join(", ")})`
        : `passende Argumente für ${displayName}`;
    this.diagnostics.push(
      diagTypeMismatch(
        this.currentUri,
        span,
        this.currentLineIndex,
        expectedSig,
        `(${argTypes.map(typeToString).join(", ")})`,
        nodeId,
      ),
    );
    return null;
  }

  private checkNewExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const typeNode = node.children().find((c) => c.kind === SyntaxKind.TypeReference);
    const argListNode = findDirectChild(node, SyntaxKind.ArgumentList);
    const argNodes = argListNode ? argListNode.children() : [];
    const argTypes = argNodes.map((a) => this.checkExpression(a, scope));

    if (!typeNode) return TYPE_ERROR;
    const className = this.extractTypeReferenceName(typeNode);
    if (this.reportTypeParameter(typeNode, this.currentUri, this.currentLineIndex)) return TYPE_ERROR;
    const typeArgs = this.resolveTypeArguments(typeNode, this.currentUri, this.currentLineIndex);

    if (className === "String") {
      const [textType, ...furtherTypes] = argTypes;
      const isSupported =
        textType === undefined ||
        (furtherTypes.length === 0 &&
          (this.isStringArgument(textType) || isCharArrayType(textType) || this.isStringBuilder(textType)));
      if (furtherTypes.length === 0 && textType?.kind === "null") {
        return this.reportAmbiguousNull(node, "new String", argTypes, typeNode.span);
      }
      if (!isSupported) {
        if (this.isJavaOnlyOverload("new String", argTypes)) {
          this.reportUnsupportedOverload(node, "new String", argTypes, typeNode.span);
          return TYPE_ERROR;
        }
        return this.reportArgumentMismatch(node, "(String)", argTypes, typeNode.span);
      }
      return TYPE_STRING;
    }

    const cls = this.classes.get(className);
    if (
      (cls !== undefined || className === "Object") &&
      this.reportJavaOnlyOverload(node, `new ${className}`, cls?.constructors ?? [], argTypes, typeNode.span)
    ) {
      return TYPE_ERROR;
    }
    if (className === "Object" && !cls) {
      return this.reportArgumentMismatch(node, "()", argTypes, typeNode.span);
    }
    if (!cls) {
      this.diagnostics.push(
        isJavaApiClass(className)
          ? diagUnsupportedJavaClass(this.currentUri, typeNode.span, this.currentLineIndex, className, null, node.id)
          : diagUnresolvedSymbol(this.currentUri, typeNode.span, this.currentLineIndex, "Klasse", className, node.id),
      );
      return TYPE_ERROR;
    }

    if (findDirectChild(node, SyntaxKind.ClassBody) !== null) return makeClassType(className);
    if (cls.isInterface || cls.isAbstract === true || cls.isEnum === true) {
      const kindLabel = cls.isInterface ? "Das Interface" : cls.isEnum === true ? "Das Enum" : "Die abstrakte Klasse";
      this.diagnostics.push(
        diagAbstractInstantiation(this.currentUri, typeNode.span, this.currentLineIndex, kindLabel, className, node.id),
      );
      return makeClassType(className);
    }

    const type = makeClassType(className, typeArgs);
    const constructors = this.usableConstructors(node, cls, typeNode.span);
    if (constructors === null) return type;
    const ctor = this.resolveOverload(
      constructors,
      argNodes,
      argTypes,
      (c) => c.params.map((p) => this.memberType(type, className, p.type)),
      typeNode.span,
      `new ${className}`,
      node.id,
    );
    if (ctor) {
      this.setResolvedSymbol(node.id, { kind: "constructor", symbol: ctor });
    }
    return type;
  }

  /** Constructors that are not `private` for this place; reports it if there are none. */
  private usableConstructors(node: SyntaxNode, cls: ClassSymbol, span: TextSpan): readonly ConstructorSymbol[] | null {
    if (this.canAccessPrivate(cls.name)) return cls.constructors;
    const usable = cls.constructors.filter((c) => c.isPrivate !== true);
    if (usable.length > 0) return usable;
    this.reportPrivate(node, span, "Der Konstruktor", cls.name);
    return null;
  }

  private checkArrayCreationExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const baseTypeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    if (!baseTypeNode) return TYPE_ERROR;
    const baseType = this.resolveTypeNode(baseTypeNode, this.currentUri, this.currentLineIndex);

    let dims = 0;
    for (const tok of node.tokens()) {
      if (tok.kind === TokenKind.LBracket) dims++;
    }

    let arrType = baseType;
    for (let i = 0; i < dims; i++) arrType = makeArrayType(arrType);

    for (const child of node.children()) {
      if (child === baseTypeNode) continue;
      if (child.kind === SyntaxKind.ArrayInitializer) {
        this.checkInitializer(child, arrType, scope);
      } else {
        const sizeType = this.checkExpression(child, scope);
        if (!isAssignable(TYPE_INT, sizeType, (a, b) => this.isSubtype(a, b))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, child.span, this.currentLineIndex, "int", typeToString(sizeType), child.id),
          );
        }
      }
    }
    return arrType;
  }

  private checkArrayAccessExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const arrNode = children[0];
    const idxNode = children[1];
    if (!arrNode || !idxNode) return TYPE_ERROR;

    const arrType = this.checkExpression(arrNode, scope);
    const idxType = this.checkExpression(idxNode, scope);

    if (!isAssignable(TYPE_INT, idxType, (a, b) => this.isSubtype(a, b))) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, idxNode.span, this.currentLineIndex, "int", typeToString(idxType), idxNode.id),
      );
    }

    if (isErrorType(arrType)) return TYPE_ERROR;
    if (arrType.kind !== "array") {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, arrNode.span, this.currentLineIndex, "Array", typeToString(arrType), arrNode.id),
      );
      return TYPE_ERROR;
    }
    return arrType.element;
  }

  private checkUnaryExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const opTok = node.tokens()[0];
    const operand = node.children()[0];
    if (!opTok || !operand) return TYPE_ERROR;

    const t = this.checkExpression(operand, scope);
    if (isErrorType(t)) return TYPE_ERROR;

    switch (opTok.kind) {
      case TokenKind.Bang: {
        if (!isBooleanType(t)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "boolean", typeToString(t), operand.id),
          );
          return TYPE_ERROR;
        }
        const innerFlow = this.getExprFlow(operand.id);
        if (innerFlow.whenTrue.length > 0 || innerFlow.whenFalse.length > 0) {
          this.setExprFlow(node.id, {
            whenTrue: innerFlow.whenFalse,
            whenFalse: innerFlow.whenTrue,
          });
        }
        return TYPE_BOOLEAN;
      }

      case TokenKind.Plus:
      case TokenKind.Minus:
        if (!isNumericType(t)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", typeToString(t), operand.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(t);

      case TokenKind.Tilde:
        if (!isIntegralType(t)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Ganzzahltyp", typeToString(t), operand.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(t);

      case TokenKind.PlusPlus:
      case TokenKind.MinusMinus:
        if (!this.checkMutationAllowed(operand)) return TYPE_ERROR;
        if (!isNumericType(t)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", typeToString(t), operand.id),
          );
          return TYPE_ERROR;
        }
        return t;

      default:
        return TYPE_ERROR;
    }
  }

  private checkPostfixExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const operand = node.children()[0];
    if (!operand) return TYPE_ERROR;
    const t = this.checkExpression(operand, scope);
    if (!this.checkMutationAllowed(operand)) return TYPE_ERROR;
    if (!isErrorType(t) && !isNumericType(t)) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, operand.span, this.currentLineIndex, "Zahlentyp", typeToString(t), operand.id),
      );
      return TYPE_ERROR;
    }
    return t;
  }

  private checkBinaryExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const lhsNode = children[0];
    const rhsNode = children[1];
    const opTok = node.tokens()[0];
    if (!lhsNode || !rhsNode || !opTok) return TYPE_ERROR;

    const lhs = settledType(this.checkExpression(lhsNode, scope));
    const lhsFlow = this.getExprFlow(lhsNode.id);
    let rhsScope = scope;
    if (opTok.kind === TokenKind.AmpAmp) rhsScope = this.scopeInside(rhsNode, scope, lhsFlow.whenTrue);
    else if (opTok.kind === TokenKind.PipePipe) rhsScope = this.scopeInside(rhsNode, scope, lhsFlow.whenFalse);
    const rhs = settledType(this.checkExpression(rhsNode, rhsScope));
    const rhsFlow = this.getExprFlow(rhsNode.id);
    if (opTok.kind === TokenKind.AmpAmp) {
      if (lhsFlow.whenTrue.length > 0 || rhsFlow.whenTrue.length > 0) {
        this.setExprFlow(node.id, {
          whenTrue: [...lhsFlow.whenTrue, ...rhsFlow.whenTrue],
          whenFalse: [],
        });
      }
    } else if (opTok.kind === TokenKind.PipePipe) {
      if (lhsFlow.whenFalse.length > 0 || rhsFlow.whenFalse.length > 0) {
        this.setExprFlow(node.id, {
          whenTrue: [],
          whenFalse: [...lhsFlow.whenFalse, ...rhsFlow.whenFalse],
        });
      }
    }
    if (isErrorType(lhs) || isErrorType(rhs)) {
      if (
        opTok.kind === TokenKind.EqEq ||
        opTok.kind === TokenKind.BangEq ||
        opTok.kind === TokenKind.Lt ||
        opTok.kind === TokenKind.LtEq ||
        opTok.kind === TokenKind.Gt ||
        opTok.kind === TokenKind.GtEq ||
        opTok.kind === TokenKind.AmpAmp ||
        opTok.kind === TokenKind.PipePipe
      ) {
        return TYPE_BOOLEAN;
      }
      return TYPE_ERROR;
    }

    switch (opTok.kind) {
      case TokenKind.Plus:
        if (isStringType(lhs) || isStringType(rhs)) {
          if (isVoidType(lhs) || isVoidType(rhs)) {
            this.diagnostics.push(
              diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "einen Wert", "void", node.id),
            );
            return TYPE_ERROR;
          }
          return TYPE_STRING;
        }
        if ((!isNumericType(lhs) && !isIntegerType(lhs)) || (!isNumericType(rhs) && !isIntegerType(rhs))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahl oder String", `${typeToString(lhs)} + ${typeToString(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return binaryNumericPromotion(lhs, rhs);

      case TokenKind.Minus:
      case TokenKind.Star:
      case TokenKind.Slash:
      case TokenKind.Percent:
        if ((!isNumericType(lhs) && !isIntegerType(lhs)) || (!isNumericType(rhs) && !isIntegerType(rhs))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahlentyp", `${typeToString(lhs)} ${opTok.text} ${typeToString(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return binaryNumericPromotion(lhs, rhs);

      case TokenKind.Amp:
      case TokenKind.Pipe:
      case TokenKind.Caret:
        if (isBooleanType(lhs) && isBooleanType(rhs)) return TYPE_BOOLEAN;
        if (isIntegralType(lhs) && isIntegralType(rhs)) return binaryNumericPromotion(lhs, rhs);
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Ganzzahl oder boolean", `${typeToString(lhs)} ${opTok.text} ${typeToString(rhs)}`, node.id),
        );
        return TYPE_ERROR;

      case TokenKind.LtLt:
      case TokenKind.GtGt:
      case TokenKind.GtGtGt:
        if (!isIntegralType(lhs) || !isIntegralType(rhs)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Ganzzahltyp", `${typeToString(lhs)} ${opTok.text} ${typeToString(rhs)}`, node.id),
          );
          return TYPE_ERROR;
        }
        return unaryNumericPromotion(lhs);

      case TokenKind.Lt:
      case TokenKind.LtEq:
      case TokenKind.Gt:
      case TokenKind.GtEq:
        if ((!isNumericType(lhs) && !isIntegerType(lhs)) || (!isNumericType(rhs) && !isIntegerType(rhs))) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Zahlentyp", `${typeToString(lhs)} ${opTok.text} ${typeToString(rhs)}`, node.id),
          );
        }
        return TYPE_BOOLEAN;

      case TokenKind.EqEq:
      case TokenKind.BangEq: {
        if (isStringType(lhs) && isStringType(rhs)) {
          this.diagnostics.push(
            diagStringEqualityWarning(
              this.currentUri,
              opTok.span,
              this.currentLineIndex,
              opTok.kind === TokenKind.EqEq ? "==" : "!=",
              node.id,
            ),
          );
          return TYPE_BOOLEAN;
        }
        const compatible =
          ((isNumericType(lhs) || isIntegerType(lhs)) && (isNumericType(rhs) || isIntegerType(rhs))) ||
          (isBooleanType(lhs) && isBooleanType(rhs)) ||
          // Two objects can only be the same if one type can be cast to the other (JLS §15.21.3).
          (isReferenceType(lhs) && isReferenceType(rhs) && (lhs.kind === "null" || this.canCast(lhs, rhs)));
        if (!compatible) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, typeToString(lhs), typeToString(rhs), node.id),
          );
        }
        return TYPE_BOOLEAN;
      }

      case TokenKind.AmpAmp:
      case TokenKind.PipePipe:
        if (!isBooleanType(lhs)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, lhsNode.span, this.currentLineIndex, "boolean", typeToString(lhs), lhsNode.id),
          );
        }
        if (!isBooleanType(rhs)) {
          this.diagnostics.push(
            diagTypeMismatch(this.currentUri, rhsNode.span, this.currentLineIndex, "boolean", typeToString(rhs), rhsNode.id),
          );
        }
        return TYPE_BOOLEAN;

      default:
        return TYPE_ERROR;
    }
  }

  private checkAssignmentExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const lhsNode = children[0];
    const rhsNode = children[1];
    const opTok = node.tokens()[0];
    if (!lhsNode || !rhsNode || !opTok) return TYPE_ERROR;

    const lhsType = this.checkExpression(lhsNode, scope);
    const rhsType =
      opTok.kind === TokenKind.Assign
        ? this.checkExpressionFor(rhsNode, lhsType, scope)
        : this.checkExpression(rhsNode, scope);
    if (!this.checkMutationAllowed(lhsNode, opTok.kind === TokenKind.Assign)) return TYPE_ERROR;

    if (isErrorType(lhsType) || isErrorType(rhsType)) return lhsType;

    if (opTok.kind === TokenKind.Assign) {
      if (!isAssignable(lhsType, rhsType, (a, b) => this.isSubtype(a, b))) {
        this.diagnostics.push(
          diagTypeMismatch(
            this.currentUri,
            rhsNode.span,
            this.currentLineIndex,
            typeToString(lhsType),
            typeToString(rhsType),
            rhsNode.id,
          ),
        );
      }
      return lhsType;
    }

    // Compound assignment: `+=` on String accepts any non-void value; numeric compound accepts numeric
    if (opTok.kind === TokenKind.PlusAssign && isStringType(lhsType)) {
      if (isVoidType(rhsType)) {
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, rhsNode.span, this.currentLineIndex, "einen Wert", "void", rhsNode.id),
        );
        return TYPE_ERROR;
      }
      return TYPE_STRING;
    }
    // The text is stored in the variable, which can also be an `Object`.
    const isTextJoined = opTok.kind === TokenKind.PlusAssign && isStringType(rhsType);
    if (isTextJoined && isAssignable(settledType(lhsType), rhsType, (a, b) => this.isSubtype(a, b))) return lhsType;
    const isLogical = [TokenKind.AmpAssign, TokenKind.PipeAssign, TokenKind.CaretAssign].some((k) => k === opTok.kind);
    if (isLogical && isBooleanType(lhsType) && isBooleanType(rhsType)) return lhsType;
    const isShift = [TokenKind.LtLtAssign, TokenKind.GtGtAssign, TokenKind.GtGtGtAssign].some((k) => k === opTok.kind);
    const fits = (t: JavaType): boolean =>
      isIntegerType(t) || (isLogical || isShift ? isIntegralType(t) : isNumericType(t));
    // `Integer w; w += 1.5;` calculates a `double`, which does not become an `Integer` again (JLS §15.26.2).
    const isTooLarge = (): boolean =>
      isIntegerType(lhsType) && !isShift && !typesEqual(binaryNumericPromotion(lhsType, rhsType), TYPE_INT);
    if (!fits(lhsType) || !fits(rhsType) || isTooLarge()) {
      this.diagnostics.push(
        diagTypeMismatch(
          this.currentUri,
          node.span,
          this.currentLineIndex,
          typeToString(lhsType),
          typeToString(rhsType),
          node.id,
        ),
      );
    }
    return lhsType;
  }

  /** Reports a change of something that is not a variable; then the result is `false`. */
  private checkMutationAllowed(node: SyntaxNode, isPlainAssignment = false): boolean {
    const lhsNode = withoutParentheses(node);
    const key = makeNodeKey(this.currentUri, lhsNode.id);
    const sym = this.resolvedSymbols.get(key);
    if (lhsNode.kind !== SyntaxKind.ArrayAccessExpr && sym?.kind !== "local" && sym?.kind !== "field") {
      // An unknown name has its own message.
      if (!isErrorType(this.exprTypes.get(key) ?? TYPE_ERROR)) {
        this.diagnostics.push(diagNotAVariable(this.currentUri, node.span, this.currentLineIndex, node.id));
      }
      return false;
    }
    // A `final` field gets its value once, as `x = 1` or `this.x = 1`, never as `other.x`, `A.x` or `x++` (JLS §16).
    if (sym?.kind === "local" && sym.symbol.isFinal) {
      this.diagnostics.push(
        diagFinalMutation(this.currentUri, lhsNode.span, this.currentLineIndex, sym.symbol.name, lhsNode.id),
      );
    } else if (
      sym?.kind === "field" &&
      sym.symbol.isFinal &&
      (!isPlainAssignment ||
        this.isBehindThisCall ||
        !isOwnName(lhsNode) ||
        this.assignableFinals !== (sym.symbol.isStatic ? "static" : "instance") ||
        sym.symbol.className !== this.currentClass?.name ||
        sym.symbol.initializerNode !== null ||
        this.currentClass.enumConstants?.some((c) => c.name === sym.symbol.name) === true)
    ) {
      this.diagnostics.push(
        diagFinalMutation(this.currentUri, lhsNode.span, this.currentLineIndex, sym.symbol.name, lhsNode.id),
      );
    }
    return true;
  }

  private checkTernaryExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const cond = children[0];
    const thenExpr = children[1];
    const elseExpr = children[2];
    if (!cond || !thenExpr || !elseExpr) return TYPE_ERROR;

    const condType = this.checkExpression(cond, scope);
    if (!isBooleanType(condType) && !isErrorType(condType)) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, cond.span, this.currentLineIndex, "boolean", typeToString(condType), cond.id),
      );
    }
    const condFlow = this.getExprFlow(cond.id);
    const t1 = this.checkExpression(thenExpr, this.scopeInside(thenExpr, scope, condFlow.whenTrue));
    const t2 = this.checkExpression(elseExpr, this.scopeInside(elseExpr, scope, condFlow.whenFalse));
    if (elseExpr.kind === SyntaxKind.AssignmentExpr) {
      // Java reads `a ? b : c = 1` as `(a ? b : c) = 1`.
      this.diagnostics.push(diagNotAVariable(this.currentUri, node.span, this.currentLineIndex, node.id));
      return TYPE_ERROR;
    }
    return this.typeOfBranches(node, [{ node: thenExpr, type: t1 }, { node: elseExpr, type: t2 }]);
  }

  private canCast(target: JavaType, source: JavaType): boolean {
    return canCast(
      target,
      source,
      (a, b) => this.isSubtype(a, b),
      (c) => this.classes.get(c)?.isInterface === true,
      (c) => this.isFinalClass(c),
    );
  }

  private isFinalClass(name: string): boolean {
    const cls = this.classes.get(name);
    if (cls === undefined) return BUILTIN_CLASS_NAMES.has(name) && name !== "Object";
    return cls.isFinal || cls.isRecord === true || cls.isEnum === true;
  }

  private checkCastExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const typeNode = node.children().find((c) => isTypeNodeKind(c.kind));
    const exprNode = node.children()[node.children().length - 1];
    if (!typeNode || !exprNode || exprNode === typeNode) return TYPE_ERROR;

    const targetType = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
    const sourceType = settledType(this.checkExpression(exprNode, scope));

    if (!this.canCast(targetType, sourceType)) {
      this.diagnostics.push(
        diagTypeMismatch(
          this.currentUri,
          node.span,
          this.currentLineIndex,
          typeToString(targetType),
          typeToString(sourceType),
          node.id,
        ),
      );
    }
    return targetType;
  }

  private checkInstanceofExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const children = node.children();
    const exprNode = children[0];
    const typeNode = children.find((c) => isTypeNodeKind(c.kind));
    const exprType = exprNode ? settledType(this.checkExpression(exprNode, scope)) : TYPE_ERROR;
    if (exprNode) {
      if (!isErrorType(exprType) && !isReferenceType(exprType)) {
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, exprNode.span, this.currentLineIndex, "Referenztyp", typeToString(exprType), exprNode.id),
        );
      }
    }
    let targetType: JavaType = TYPE_ERROR;
    if (typeNode) {
      targetType = this.resolveTypeNode(typeNode, this.currentUri, this.currentLineIndex);
      if (targetType.kind === "primitive") {
        this.diagnostics.push(
          diagUnsupportedSyntax(
            this.currentUri, typeNode.span, this.currentLineIndex, `'instanceof ${targetType.name}'`,
            `Schreibe die Klasse '${wrapperNameOf(targetType.name)}' statt '${targetType.name}'.`, typeNode.id,
          ),
        );
        targetType = TYPE_ERROR;
      }
      this.setNodeType(typeNode.id, targetType);
    }
    if (exprNode && isReferenceType(exprType) && !this.canCast(targetType, exprType)) {
      this.diagnostics.push(
        diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, typeToString(targetType), typeToString(exprType), node.id),
      );
    } else if (typeNode && isReferenceType(exprType) && exprType.kind !== "null" && !isCheckable(targetType, exprType)) {
      this.diagnostics.push(
        diagUncheckableType(this.currentUri, typeNode.span, this.currentLineIndex, describeType(targetType), typeToString(targetType), typeNode.id),
      );
    }
    const typePat = findDirectChild(node, SyntaxKind.TypePattern);
    if (typePat !== null) {
      const varTok = findDirectToken(typePat, TokenKind.Identifier);
      if (varTok !== null) {
        if (scope.hasInChain(varTok.text)) {
          this.diagnostics.push(
            diagDuplicateDeclaration(
              this.currentUri,
              varTok.span,
              this.currentLineIndex,
              "Pattern-Variable",
              varTok.text,
              typePat.id,
            ),
          );
        } else {
          const sym: LocalVarSymbol = {
            name: varTok.text,
            type: targetType,
            isFinal: hasModifier(node, TokenKind.FinalKeyword),
            declNodeId: typePat.id,
            span: varTok.span,
          };
          this.setNodeType(typePat.id, targetType);
          this.setResolvedSymbol(typePat.id, { kind: "local", symbol: sym });
          this.setExprFlow(node.id, { whenTrue: [sym], whenFalse: [] });
        }
      }
    }
    return TYPE_BOOLEAN;
  }

  private getExprFlow(nodeId: number): { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] } {
    return this.exprFlow.get(makeNodeKey(this.currentUri, nodeId)) ?? { whenTrue: [], whenFalse: [] };
  }

  private setExprFlow(
    nodeId: number,
    flow: { readonly whenTrue: readonly LocalVarSymbol[]; readonly whenFalse: readonly LocalVarSymbol[] },
  ): void {
    this.exprFlow.set(makeNodeKey(this.currentUri, nodeId), flow);
  }

  /** Scope for `node`, which only runs if the condition in front of it has matched `bindings`. */
  private scopeInside(node: SyntaxNode, parent: LexicalScope, bindings: readonly LocalVarSymbol[]): LexicalScope {
    const child = new LexicalScope(parent);
    if (bindings.length > 0) this.patternVarsIn.set(makeNodeKey(this.currentUri, node.id), bindings);
    for (const sym of bindings) {
      child.vars.set(sym.name, sym);
    }
    return child;
  }

  /** Pattern variables of a condition that are also in scope behind `stmt` (JLS §6.3.2). */
  private addBindingsBehind(stmt: SyntaxNode, scope: LexicalScope, bindings: readonly LocalVarSymbol[]): void {
    if (bindings.length === 0) return;
    for (let around = stmt.parent; around?.kind === SyntaxKind.LabeledStmt; around = around.parent) {
      // `a: if (!(o instanceof String s)) break a;` also ends without an `s`.
      if (this.jumpsTo(stmt, "break", findDirectToken(around, TokenKind.Identifier)?.text ?? "", true)) return;
    }
    this.patternVarsBehind.set(makeNodeKey(this.currentUri, stmt.id), bindings);
    for (const sym of bindings) {
      scope.vars.set(sym.name, sym);
      scope.patternNames.add(sym.name);
    }
  }

  /** Behind a loop without `break`, its condition is `false`. */
  private addBindingsBehindLoop(loop: SyntaxNode, body: SyntaxNode | null | undefined, cond: SyntaxNode | null | undefined, scope: LexicalScope): void {
    if (cond && body && !this.jumpsTo(body, "break", null)) this.addBindingsBehind(loop, scope, this.getExprFlow(cond.id).whenFalse);
  }

  private checkSwitchExpr(node: SyntaxNode, scope: LexicalScope): JavaType {
    const switchBlock = findDirectChild(node, SyntaxKind.SwitchBlock);
    const selectorType = this.checkSwitchSelector(node, switchBlock, scope);
    if (!switchBlock) return TYPE_ERROR;

    const results: SwitchResult[] = [];
    this.switchResults.push(results);
    this.jumpTargets.push({ kind: "switchExpression" });
    const switchScope = new LexicalScope(scope);
    const rules = switchBlock.children().filter((c) => c.kind === SyntaxKind.SwitchRule);
    for (const rule of rules) {
      this.checkSwitchRule(rule, selectorType, switchScope, results);
      const stmts = rule.children().filter((c) => c.kind !== SyntaxKind.SwitchLabel);
      const isArrow = findDirectToken(rule, TokenKind.Arrow) !== null;
      const givesValue = isArrow
        ? stmts.every((c) => !this.isStatementKind(c.kind) || this.alwaysReturns(c))
        : rule !== rules.at(-1) || stmts.some((c) => this.alwaysReturns(c));
      if (!givesValue) {
        this.diagnostics.push(
          diagIncompleteSwitch(this.currentUri, rule.span, this.currentLineIndex, "missingYield", rule.id),
        );
      }
    }
    this.jumpTargets.pop();
    this.switchResults.pop();
    this.checkSwitchStructure(switchBlock);

    if (!isErrorType(selectorType) && !this.isExhaustive(rules, selectorType)) {
      this.diagnostics.push(
        diagIncompleteSwitch(this.currentUri, node.span, this.currentLineIndex, "missingDefault", node.id),
      );
    }
    return this.typeOfBranches(node, results);
  }

  private typeOfBranches(node: SyntaxNode, results: readonly SwitchResult[]): JavaType {
    const isSwitch = node.kind === SyntaxKind.SwitchExpr;
    const type = this.commonResultType(results, !isSwitch || !isArgument(node));
    // `c ? 1 : n` is a number by itself, no matter where it goes (JLS §15.25).
    if (!isSwitch && type.kind === "primitive") return type;
    this.branchesOf.set(makeNodeKey(this.currentUri, node.id), results);
    const isInteger = !isSwitch && isIntegerType(type);
    const hasChoices = type.kind === "primitive" || type.kind === "class" || type.kind === "array";
    if (!hasChoices || typesEqual(type, TYPE_CHAR) || isInteger) return type;
    const choices = results.flatMap(({ type: t }) => choicesOf(t) ?? [t]);
    return choices.every((t) => typesEqual(t, type)) ? type : { ...type, choices };
  }

  private isExhaustive(rules: readonly SyntaxNode[], selectorType: JavaType): boolean {
    const labels = rules.map((rule) => findDirectChild(rule, SyntaxKind.SwitchLabel));
    if (labels.some((label) => label !== null && findDirectToken(label, TokenKind.DefaultKeyword) !== null)) {
      return true;
    }
    const enumCls = selectorType.kind === "class" ? this.classes.get(selectorType.name) : undefined;
    const cases = labels.flatMap((label) => label?.children() ?? []);
    return enumCls?.enumConstants?.every(({ name }) => cases.some((c) => this.isEnumConstant(c, enumCls, name))) ?? false;
  }

  /** Type of a `switch` or `?:` that gives one of these values (JLS §15.25, §15.28.1). `canBeChar`: `65` may mean 'A'. */
  private commonResultType(results: readonly SwitchResult[], canBeChar = true): JavaType {
    for (const { node, type } of results) this.requireValue(node, type);
    const typed = results.filter(({ type }) => !isErrorType(type) && !isVoidType(type));
    const types = typed.map((r) => settledType(r.type)).filter((t) => t.kind !== "null");
    const first = types[0];
    if (typed.length < results.length) return TYPE_ERROR;
    if (first === undefined) return typed.length > 0 ? TYPE_NULL : TYPE_ERROR;

    const hasNull = types.length < typed.length;
    const isNumber = (t: JavaType): boolean => isNumericType(t) || isIntegerType(t);
    // Other classes can still differ in their type arguments.
    const isSimple = first.kind === "primitive" || isIntegerType(first);
    if (isSimple && !hasNull && types.every((t) => typesEqual(t, first))) return first;
    if (!hasNull && types.every(isNumber)) {
      const isChar = (t: JavaType): boolean => t.kind === "primitive" && t.name === "char";
      const others = typed.filter((r) => !isChar(r.type));
      if (canBeChar && others.length < typed.length && others.every(({ node }) => this.isFittingConstant(node, TYPE_CHAR))) return TYPE_CHAR;
      return types.reduce<JavaType>(binaryNumericPromotion, first);
    }

    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    const wrapped = types.map((t) => (t.kind === "primitive" && t.name === "int" ? TYPE_INTEGER : t));
    for (const { node, type } of typed) {
      if (type.kind === "primitive" && type.name !== "int") {
        this.diagnostics.push(
          diagTypeMismatch(this.currentUri, node.span, this.currentLineIndex, "Object", typeToString(type), node.id),
        );
        return TYPE_ERROR;
      }
    }
    return this.commonReferenceType(wrapped);
  }

  /** The one of `types` that all others fit, or else the nearest class or interface they share (JLS §4.10.4). */
  private commonReferenceType(types: readonly JavaType[], nesting = 0): JavaType {
    const elements = types.flatMap((t) => (t.kind === "array" && t.element.kind !== "primitive" ? [t.element] : []));
    if (elements.length === types.length) return makeArrayType(this.commonReferenceType(elements, nesting));

    const isSub = (a: string, b: string): boolean => this.isSubtype(a, b);
    const fits = (target: JavaType, type: JavaType): boolean => {
      if (!isAssignableStrict(target, type, isSub)) return false;
      if (allTypesOf(target).some((t) => t !== target && !fits(t, type))) return false;
      if (target.kind !== "class") return true;
      if (target.typeParam !== undefined) return type.kind === "class" && target.typeParam === type.typeParam;
      const args = this.typeArgsAs(type, target.name);
      // `Box` and `Box<String>` fit each other, but not in a type argument (JLS §4.5.1, §5.1.9).
      if (args === undefined) return nesting === 0 || target.typeArgs === undefined;
      return target.typeArgs === undefined || allIdentical(target.typeArgs, args);
    };
    const widest = types.find((target) => types.every((t) => fits(target, t)));
    if (widest !== undefined) return widest;

    const shared = this.superTypesOf(types[0]!).filter((n) => types.every((t) => isAssignableStrict(makeClassType(n), t, isSub)));
    const nearest = shared.filter((n) => !shared.some((other) => other !== n && this.isSubtype(other, n)));
    const [common, ...alsoIs] = nearest.map((n) => this.asShared(types, n, nesting));
    return common === undefined ? TYPE_OBJECT : withInterfaces(common, alsoIs);
  }

  /** The class or interface `name` for a value that has one of `types`, which all belong to it. */
  private asShared(types: readonly JavaType[], name: string, nesting: number): JavaType {
    const argLists = types.map((t) => this.typeArgsAs(t, name));
    const typeParams = this.classes.get(name)?.typeParams ?? [];
    if (argLists.some((list) => list?.length !== typeParams.length)) return makeClassType(name);
    return makeClassType(
      name,
      typeParams.map((tp, i) => {
        const args = argLists.map((list) => list![i]!);
        if (args.every((arg) => typesIdentical(arg, args[0]!))) return args[0]!;
        const common = nesting < 2 ? this.commonReferenceType(args.map(settledType), nesting + 1) : TYPE_OBJECT;
        const isBoundNearer = common.kind === "class" && tp.boundName !== common.name && this.isSubtype(tp.boundName, common.name);
        return { ...(isBoundNearer ? makeClassType(tp.boundName) : common), isUnknown: true } as JavaType;
      }),
    );
  }

  /** The classes and interfaces of the type with their superclasses, nearest first, then the interfaces of all of them. */
  private superTypesOf(type: JavaType): readonly string[] {
    const classNames: string[] = [];
    const interfaceNames: string[] = [];
    const visit = (name: string, target: string[]): void => {
      const cls = this.classes.get(name);
      if (cls === undefined || target.includes(name)) return;
      target.push(name);
      for (const iface of cls.interfaceNames) visit(iface, interfaceNames);
      const superName = this.superClassOf(name);
      if (superName !== null) visit(superName, target);
    };
    for (const name of classNamesOf(type)) visit(name, classNames);
    return [...new Set([...classNames, ...interfaceNames])];
  }

  // -------------------------------------------------------------------------
  // Definite Return CFG Analysis
  // -------------------------------------------------------------------------

  /**
   * Whether a `break` or `continue` inside `node` belongs to the statement around `node`, either
   * because it names `label` or because it has no label and is not in a nested loop or `switch`.
   */
  private jumpsTo(node: SyntaxNode, keyword: "break" | "continue", label: string | null, onlyLabeled = false): boolean {
    if (node.kind === (keyword === "break" ? SyntaxKind.BreakStmt : SyntaxKind.ContinueStmt)) {
      const labelTok = findDirectToken(node, TokenKind.Identifier);
      return labelTok === null ? !onlyLabeled : labelTok.text === label;
    }
    const isNested = isLoopKind(node.kind) || (keyword === "break" && node.kind === SyntaxKind.SwitchStmt);
    // A `finally` block that never ends normally replaces all jumps out of its `try` (JLS §14.22).
    const last = node.kind === SyntaxKind.TryStmt ? findDirectChild(node, SyntaxKind.FinallyClause) : null;
    const replacesJumps = last && this.alwaysReturns(findDirectChild(last, SyntaxKind.Block)!);
    const parts = replacesJumps ? [last] : node.children();
    return parts.some((c) => this.jumpsTo(c, keyword, label, onlyLabeled || isNested));
  }

  /** Whether the condition of a loop is missing or a constant `true`, so that only a jump leaves the loop (JLS §14.22). */
  private isEndlessLoop(loop: SyntaxNode): boolean {
    let condition: SyntaxNode | undefined;
    if (loop.kind === SyntaxKind.ForStmt) {
      const elements = loop.allElements().filter((e) => e instanceof SyntaxNode || e.kind === TokenKind.Semicolon);
      const next = elements[elements.findIndex((e) => !(e instanceof SyntaxNode)) + 1];
      if (!(next instanceof SyntaxNode)) return true;
      condition = next;
    } else {
      condition = loop.children()[loop.kind === SyntaxKind.DoWhileStmt ? 1 : 0];
    }
    return condition !== undefined && this.constants.valueOf(this.currentUri, condition)?.value === true;
  }

  /** Execution never goes on behind `stmt`. `label` is the name in front of it. */
  private alwaysReturns(stmt: SyntaxNode, label: string | null = null): boolean {
    switch (stmt.kind) {
      case SyntaxKind.LabeledStmt: {
        const inner = stmt.children()[0];
        const name = findDirectToken(stmt, TokenKind.Identifier)?.text ?? null;
        return inner !== undefined && !this.jumpsTo(inner, "break", name, true) && this.alwaysReturns(inner, name);
      }

      case SyntaxKind.ReturnStmt:
      case SyntaxKind.ThrowStmt:
      case SyntaxKind.YieldStmt:
      case SyntaxKind.BreakStmt:
      case SyntaxKind.ContinueStmt:
        return true;

      case SyntaxKind.SynchronizedStmt:
      case SyntaxKind.Block:
        for (const child of stmt.children()) {
          if (this.alwaysReturns(child)) return true;
        }
        return false;

      case SyntaxKind.IfStmt: {
        const children = stmt.children();
        if (children.length < 3) return false;
        return this.alwaysReturns(children[1]!) && this.alwaysReturns(children[2]!);
      }

      case SyntaxKind.DoWhileStmt: {
        const body = stmt.children()[0];
        if (!body || this.jumpsTo(body, "break", label)) return false;
        return this.isEndlessLoop(stmt) || (!this.jumpsTo(body, "continue", label) && this.alwaysReturns(body));
      }

      case SyntaxKind.ForStmt:
      case SyntaxKind.WhileStmt: {
        const body = stmt.children().at(-1);
        return body !== undefined && this.isEndlessLoop(stmt) && !this.jumpsTo(body, "break", label);
      }

      case SyntaxKind.SwitchStmt: {
        const block = findDirectChild(stmt, SyntaxKind.SwitchBlock);
        if (!block) return false;
        let hasDefault = false;
        const rules = block.children().filter((c) => c.kind === SyntaxKind.SwitchRule);
        if (rules.length === 0) return false;

        const ruleReturns = new Array<boolean>(rules.length).fill(false);
        for (let i = rules.length - 1; i >= 0; i--) {
          const rule = rules[i]!;
          const caseLabel = findDirectChild(rule, SyntaxKind.SwitchLabel);
          if (caseLabel && findDirectToken(caseLabel, TokenKind.DefaultKeyword) !== null) {
            hasDefault = true;
          }
          const isArrow = findDirectToken(rule, TokenKind.Arrow) !== null;
          const stmts = rule.children().filter((c) => c.kind !== SyntaxKind.SwitchLabel);
          const leavesSwitch = stmts.some((s) => this.jumpsTo(s, "break", label));
          const selfReturns = !leavesSwitch && stmts.some((s) => this.alwaysReturns(s));
          if (selfReturns) {
            ruleReturns[i] = true;
          } else if (
            !isArrow &&
            i + 1 < rules.length &&
            ruleReturns[i + 1] &&
            !leavesSwitch
          ) {
            // Classic switch fallthrough (`case 1: case 2: return 10;`)
            ruleReturns[i] = true;
          }
        }
        return hasDefault && ruleReturns.every(Boolean);
      }

      case SyntaxKind.TryStmt: {
        const fin = findDirectChild(stmt, SyntaxKind.FinallyClause);
        if (fin) {
          const finBlock = findDirectChild(fin, SyntaxKind.Block);
          if (finBlock && this.alwaysReturns(finBlock)) return true;
        }
        const tryBlock = findDirectChild(stmt, SyntaxKind.Block);
        if (!tryBlock || !this.alwaysReturns(tryBlock)) return false;
        const catches = stmt.children().filter((c) => c.kind === SyntaxKind.CatchClause);
        return catches.every((c) => {
          const cb = findDirectChild(c, SyntaxKind.Block);
          return cb ? this.alwaysReturns(cb) : false;
        });
      }

      default:
        return false;
    }
  }
}

/**
 * Run the 2-phase Clean-Room Java 21 Semantic Analyzer across one or more source files.
 */
export function analyzeProgram(
  files: readonly SourceFileInput[],
  options: AnalyzeOptions = {},
): SemanticModel {
  const analyzer = new SemanticAnalyzer(files, options);
  return analyzer.analyze();
}
